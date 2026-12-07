// Prepare the same print engine for development and packaged desktop builds.
import { install, Browser, detectBrowserPlatform } from '@puppeteer/browsers'
import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

const buildId = '158.0.8127.91'
const platform = detectBrowserPlatform()
if (!platform) throw new Error('Unsupported Chromium export platform')
const dest = resolve('src-tauri/pdf-engine')
const version = platform + '-' + buildId
const exe = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
try {
  if (await readFile(join(dest, 'version'), 'utf8') === version) {
    await access(join(dest, exe))
    process.exit(0)
  }
} catch { /* First build or incomplete installation. */ }
const installed = await install({
  browser: Browser.CHROMEHEADLESSSHELL, platform, buildId,
  cacheDir: process.env.ONEBOX_BROWSER_CACHE || join(homedir(), '.cache', 'onebox-browsers'),
})
if (basename(installed.executablePath) !== exe) throw new Error('Unexpected PDF engine executable')
await mkdir(dest, { recursive: true })
await cp(dirname(installed.executablePath), dest, { recursive: true })
await writeFile(join(dest, 'version'), version)
