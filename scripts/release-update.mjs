// Makes the files that Onebox updates itself from: an archive of each app, signed with the key of Onebox, and latest.json.
// The apps come from the usual release, signed with the Developer ID, notarized, and with the ticket stapled to them.
//
//   bun scripts/release-update.mjs --arm64 <Onebox.app> --x86_64 <Onebox.app> --notes <zh.md> --notes-en <en.md> --out <folder>
//
// The key is read from ~/.tauri/onebox-update.key, its password from the keychain item "Onebox update signing".
// Nothing is uploaded. The command for that is printed at the end.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const root = resolve(import.meta.dirname, '..')
const { values } = parseArgs({ options: { arm64: { type: 'string' }, x86_64: { type: 'string' }, notes: { type: 'string' }, 'notes-en': { type: 'string' },
  out: { type: 'string' }, base: { type: 'string' }, key: { type: 'string' }, 'password-env': { type: 'string' }, 'unsigned-test': { type: 'boolean' } } })
const fail = message => { console.error(message); process.exit(1) }
const run = (command, args, env) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
for (const name of ['arm64', 'x86_64', 'notes', 'notes-en', 'out']) if (!values[name]) fail(`--${name} is missing`)

const { version } = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
const base = values.base ?? `https://github.com/richaction/onebox/releases/download/v${version}`
const key = values.key ?? join(homedir(), '.tauri/onebox-update.key')
if (!existsSync(key)) fail(`The key is not here: ${key}. Copy it from the computer that has it. A new one would lock out every Onebox that is installed.`)
const password = values['password-env'] ? process.env[values['password-env']] : run('security', ['find-generic-password', '-a', 'onebox', '-s', 'Onebox update signing', '-w']).trim()
const out = resolve(values.out)
mkdirSync(out, { recursive: true })

const platforms = {}
for (const [arch, name] of [['arm64', 'darwin-aarch64'], ['x86_64', 'darwin-x86_64']]) {
  const app = resolve(values[arch])
  const plist = field => run('plutil', ['-extract', field, 'raw', '-o', '-', join(app, 'Contents/Info.plist')]).trim()
  if (plist('CFBundleShortVersionString') !== version) fail(`${app} is version ${plist('CFBundleShortVersionString')}, not ${version}`)
  if (plist('CFBundleIdentifier') !== 'com.onebox.editor') fail(`${app} is not Onebox`)
  if (!values['unsigned-test']) {
    const archs = run('lipo', ['-archs', join(app, 'Contents/MacOS', plist('CFBundleExecutable'))]).trim()
    if (archs !== arch) fail(`${app} is for ${archs}, not ${arch}`)
    // An update that macOS refuses to open would leave its readers without Onebox.
    for (const [command, args] of [['codesign', ['--verify', '--deep', '--strict', app]], ['xcrun', ['stapler', 'validate', app]], ['spctl', ['--assess', '--type', 'execute', app]]]) {
      try { run(command, args) } catch (error) { fail(`${command} does not accept ${app}:\n${error.stderr}`) }
    }
  }
  const file = `Onebox-${version}-macOS-${arch}.app.tar.gz`
  const archive = join(out, file)
  run('tar', ['--no-xattrs', '--no-mac-metadata', '-czf', archive, '-C', resolve(app, '..'), app.split('/').at(-1)], { COPYFILE_DISABLE: '1' })
  run('bunx', ['tauri', 'signer', 'sign', '-f', key, '--app-version', version, archive], { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password })
  platforms[name] = { url: `${base}/${file}`, signature: readFileSync(archive + '.sig', 'utf8').trim() }
  console.log(`${file} ${(readFileSync(archive).length / 1e6).toFixed(1)} MB`)
}

const text = name => readFileSync(values[name], 'utf8').trim()
writeFileSync(join(out, 'latest.json'), JSON.stringify({ version, notes: text('notes'), notes_en: text('notes-en'), pub_date: new Date().toISOString(), platforms }, null, 2) + '\n')
console.log(`
Every release needs latest.json: Onebox asks for the one of the newest release.
Keep the release a draft until all files are there, then publish it.

  gh release upload v${version} ${out}/latest.json ${out}/*.app.tar.gz`)
