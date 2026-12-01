#!/bin/sh
# Builds the ffmpeg and ffprobe sidecars that convert imported videos (MKV, AVI, FLV, WMV, ...) to MP4.
#
# The build is LGPL-only (no --enable-gpl, no x264/x265): decoding uses FFmpeg's own decoders and
# encoding uses macOS VideoToolbox (H.264) and AudioToolbox / native AAC. The binaries are static
# apart from system frameworks, so they can be shipped inside the app bundle.
#
# Usage: scripts/build-ffmpeg.sh            (writes src-tauri/binaries/{ffmpeg,ffprobe}-<target triple>)
set -eu

VERSION=9.0.3
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TRIPLE=$(rustc -vV | sed -n 's/^host: //p')
OUT="$ROOT/src-tauri/binaries"
WORK="${TMPDIR:-/tmp}/onebox-ffmpeg-$VERSION"

if [ "$(uname)" != Darwin ]; then
  echo "This script builds the macOS sidecar only." >&2
  exit 1
fi

mkdir -p "$WORK" "$OUT"
cd "$WORK"
if [ ! -f "ffmpeg-$VERSION.tar.xz" ]; then
  curl -fL --retry 3 -o "ffmpeg-$VERSION.tar.xz.part" "https://ffmpeg.org/releases/ffmpeg-$VERSION.tar.xz"
  mv "ffmpeg-$VERSION.tar.xz.part" "ffmpeg-$VERSION.tar.xz"
fi
rm -rf "ffmpeg-$VERSION"
tar xf "ffmpeg-$VERSION.tar.xz"
cd "ffmpeg-$VERSION"

./configure \
  --prefix="$WORK/install" \
  --cc=clang \
  --enable-static --disable-shared \
  --disable-autodetect \
  --enable-videotoolbox --enable-audiotoolbox --enable-zlib \
  --disable-network --disable-devices --disable-doc --disable-debug --disable-ffplay \
  --enable-ffmpeg --enable-ffprobe \
  --extra-cflags="-mmacosx-version-min=12.0" --extra-ldflags="-mmacosx-version-min=12.0"

make -j"$(sysctl -n hw.ncpu)"

for tool in ffmpeg ffprobe; do
  install -m 755 "$tool" "$OUT/$tool-$TRIPLE"
  strip -x "$OUT/$tool-$TRIPLE"
done

# Record exactly what was shipped: LGPL requires that recipients can rebuild it.
./ffmpeg -hide_banner -buildconf > "$OUT/ffmpeg-$TRIPLE.buildconf.txt" 2>&1 || true
"$OUT/ffmpeg-$TRIPLE" -hide_banner -version | head -3
echo "Installed to $OUT"
