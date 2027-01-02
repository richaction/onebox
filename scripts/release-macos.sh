#!/bin/zsh
# Builds Onebox for both kinds of Mac, has it signed and notarized by Apple, and makes the disk images.
#
#   ONEBOX_TEAM_ID=<team> zsh scripts/release-macos.sh <work folder> <output folder>
#
# There is no certificate in the keychain: Xcode, signed in to the developer account, has Apple sign in the cloud.
# Every step leaves its result in the work folder and is skipped when that is there, so a run that broke off goes on.
set -euo pipefail
cd "${0:A:h:h}"
: ${ONEBOX_TEAM_ID:?set it to the ten characters of the Apple developer team}
work=${1:A} out=${2:A}
mkdir -p $work $out
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer MACOSX_DEPLOYMENT_TARGET=12.0
version=$(plutil -extract version raw -o - src-tauri/tauri.conf.json)
step() { print -P "%B== $1%b" }
quiet() { local log=$1; shift; "$@" > $log 2>&1 || { tail -25 $log | cut -c1-240; return 1 } }

# The Intel build cannot use the OpenSSL of Homebrew, which is only for Apple silicon.
ssl=openssl-3.5.10
if [[ ! -f $work/intelssl/lib/libcrypto.a ]]; then
  step "OpenSSL for Intel"
  curl -fLsS --retry 2 https://github.com/openssl/openssl/releases/download/$ssl/$ssl.tar.gz -o $work/openssl.tar.gz
  echo "809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03  $work/openssl.tar.gz" | shasum -a 256 -c -
  tar xzf $work/openssl.tar.gz -C $work
  (cd $work/$ssl
    quiet $work/openssl.log ./Configure darwin64-x86_64-cc no-shared no-tests no-docs -mmacosx-version-min=12.0 --prefix=$work/intelssl --libdir=lib
    quiet $work/openssl.log make -j6 build_libs
    mkdir -p $work/intelssl/lib
    cp -R include $work/intelssl/
    cp libssl.a libcrypto.a $work/intelssl/lib/)
fi
export X86_64_APPLE_DARWIN_OPENSSL_DIR=$work/intelssl X86_64_APPLE_DARWIN_OPENSSL_STATIC=1
target=${CARGO_TARGET_DIR:-src-tauri/target}

[[ -d $work/arm64/Onebox.app && -d $work/x86_64/Onebox.app ]] || { step "Interface"; quiet $work/interface.log bun run build }
for arch in arm64 x86_64; do
  [[ -d $work/$arch/Onebox.app ]] && continue
  step "Build $arch"
  mkdir -p $work/$arch
  args=() base=$target
  [[ $arch == x86_64 ]] && args=(--target x86_64-apple-darwin) base=$target/x86_64-apple-darwin
  quiet $work/$arch/build.log bun run tauri build --ci --no-sign --bundles app $args \
    --config '{"build":{"beforeBuildCommand":null},"bundle":{"active":true,"macOS":{"minimumSystemVersion":"12.0"}}}' -- --locked
  ditto $base/release/bundle/macos/Onebox.app $work/$arch/Onebox.app
done

for arch in arm64 x86_64; do
  archive=$work/$arch/Onebox.xcarchive
  [[ -f $work/$arch/uploaded ]] && continue
  step "Sign and send $arch to Apple"
  rm -rf $archive
  app=$archive/Products/Applications/Onebox.app
  mkdir -p ${app:h}
  ditto $work/$arch/Onebox.app $app
  # Xcode replaces these signatures by the real ones, and wants the hardened runtime to be there already.
  codesign --force -s - --options runtime --timestamp=none $app/Contents/MacOS/ffmpeg $app
  /usr/libexec/PlistBuddy -c "Add :ArchiveVersion integer 2" -c "Add :CreationDate date $(LC_ALL=C date)" -c "Add :Name string Onebox" -c "Add :SchemeName string Onebox" \
    -c "Add :ApplicationProperties:ApplicationPath string Applications/Onebox.app" -c "Add :ApplicationProperties:CFBundleIdentifier string com.onebox.editor" \
    -c "Add :ApplicationProperties:CFBundleShortVersionString string $version" -c "Add :ApplicationProperties:CFBundleVersion string $version" \
    -c "Add :ApplicationProperties:Architectures array" -c "Add :ApplicationProperties:Architectures:0 string $arch" \
    -c "Add :ApplicationProperties:SigningIdentity string -" -c "Add :ApplicationProperties:Team string $ONEBOX_TEAM_ID" $archive/Info.plist > /dev/null
  rm -f $work/$arch/upload.plist
  /usr/libexec/PlistBuddy -c "Add :method string developer-id" -c "Add :destination string upload" -c "Add :signingStyle string automatic" \
    -c "Add :teamID string $ONEBOX_TEAM_ID" -c "Add :manageAppVersionAndBuildNumber bool false" $work/$arch/upload.plist > /dev/null
  quiet $work/$arch/upload.log xcodebuild -exportArchive -archivePath $archive -exportPath $work/$arch/Upload -exportOptionsPlist $work/$arch/upload.plist -allowProvisioningUpdates
  touch $work/$arch/uploaded
done

for arch in arm64 x86_64; do
  app=$work/$arch/Verified/Onebox.app
  step "Wait for Apple, $arch"
  for try in {1..90}; do
    [[ -d $app ]] && break
    xcodebuild -exportNotarizedApp -archivePath $work/$arch/Onebox.xcarchive -exportPath $work/$arch/Verified > $work/$arch/verified.log 2>&1 && break
    sleep 20
  done
  [[ -d $app ]] || { tail -6 $work/$arch/verified.log | cut -c1-240; exit 1 }
  xcrun stapler validate $app
  codesign --verify --deep --strict $app
  spctl --assess --type execute $app
  [[ $(lipo -archs $app/Contents/MacOS/Onebox) == $arch && $(lipo -archs $app/Contents/MacOS/ffmpeg) == $arch ]]
  dmg=$out/Onebox-$version-macOS-$arch.dmg
  if [[ ! -f $dmg ]]; then
    stage=$work/$arch/installer
    rm -rf $stage && mkdir -p $stage
    ditto $app $stage/Onebox.app
    ln -s /Applications $stage/Applications
    hdiutil create -quiet -volname Onebox -srcfolder $stage -fs HFS+ -format UDZO -imagekey zlib-level=9 $dmg
  fi
  hdiutil verify -quiet $dmg
done
(cd $out && shasum -a 256 *.dmg > SHA256SUMS.txt && cat SHA256SUMS.txt)
print "\nThe apps for scripts/release-update.mjs: $work/{arm64,x86_64}/Verified/Onebox.app"
