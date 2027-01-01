import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { openSettings } from '../src/ui/settings'
import { checkPluginsDaily, ensurePlugin } from '../src/ui/subtitlePlugins'
import { watchSubtitles } from '../src/io/videoSubtitles'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn(), Channel: class {} }))
afterEach(() => {
  localStorage.removeItem('onebox.plugins.lastCheckDay')
  vi.resetAllMocks()
  document.body.replaceChildren()
})

function button(text: string) {
  const el = Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)
  if (!el) throw new Error('Missing button ' + text)
  return el
}

function setup(installed = false) {
  const catalog = {
    supported: true,
    qwen: {
      ready: installed, version: installed ? 'legacy' : null, latest: '1.0.0',
      revision: 'a8379a2e2f9e313c9292cdf1af4055ab56d50d55', latestRevision: 'a8379a2e2f9e313c9292cdf1af4055ab56d50d55',
      mlxAudio: '0.6.11', latestMlxAudio: '0.6.11', canInstall: true,
    },
  }
  const actions: string[] = []
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return catalog
    if (name === 'manage_subtitle_plugin') {
      const { engine, remove } = args as { engine: 'qwen'; remove: boolean }
      actions.push(engine + (remove ? '-remove' : '-install'))
      Object.assign(catalog[engine], { ready: !remove, version: remove ? null : '1.0.0' })
    }
    if (name === 'transcribe_video') {
      actions.push('recognize')
      return JSON.stringify({ words: [{ text: 'Hello', start: 1, end: 2 }] })
    }
    return null
  })
  return { catalog, actions }
}

it('keeps search translation available without speech models or subtitle updates', async () => {
  const catalog = {
    supported: true, qwen: null, whisper: null,
    hymt: { ready: false, version: null, latest: '1.0', canInstall: true },
  }
  const calls = vi.mocked(invoke).mockImplementation(async () => catalog)
  const done = openSettings()
  try {
    await vi.waitFor(() => expect(document.querySelector('.plugin-card')?.textContent).toContain('HY-MT'))
    expect(document.querySelectorAll('.plugin-card')).toHaveLength(1)
    expect(document.body.textContent).not.toMatch(/字幕|Qwen|Whisper/)
    expect(document.querySelector('.plugin-header button')).toBeNull()
    await checkPluginsDaily()
    expect(calls.mock.calls.some(([command]) => command === 'check_subtitle_updates')).toBe(false)
  } finally {
    document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
    await done
  }
})

it('prompts on first use, waits for confirmation, then resumes the selected engine', async () => {
  const { actions } = setup()
  const listener = vi.fn()
  const sub = watchSubtitles({ document: 'video.md', href: 'clip.mp4' }, listener)
  await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({}))
  const done = sub.start('qwen')
  const install = await vi.waitFor(() => button('安装并继续'))
  expect(document.body.textContent).toContain('Qwen3-ASR')
  expect(actions).toEqual([])
  install.click()
  await done
  expect(actions).toEqual(['qwen-install', 'recognize'])
  expect(document.querySelector('dialog')).toBeNull()
  sub.destroy()
})

it('accepts the original CLI plugin without downloading and skips unsupported hardware', async () => {
  const { actions, catalog } = setup(true)
  const { signal } = new AbortController()
  expect(await ensurePlugin('qwen', signal)).toBe(true)
  catalog.supported = false
  await expect(ensurePlugin('qwen', signal)).rejects.toThrow(/Apple Silicon/)
  expect(actions).toEqual([])
  expect(document.querySelector('dialog')).toBeNull()
})

it('cancels before any download and allows a subsequent retry', async () => {
  const { actions } = setup()
  for (const cancel of [true, false]) {
    const ready = ensurePlugin('qwen', new AbortController().signal)
    const next = await vi.waitFor(() => button(cancel ? '取消' : '安装并继续'))
    expect(actions).toEqual([])
    next.click()
    expect(await ready).toBe(!cancel)
  }
})

it('updates a legacy install and requires explicit confirmation before removal', async () => {
  const { actions } = setup(true)
  const done = openSettings()
  const update = await vi.waitFor(() => button('更新'))
  update.click()
  document.querySelector<HTMLButtonElement>('.plugin-action .ob-button-primary')!.click()
  await vi.waitFor(() => button('重新安装'))
  expect(document.body.textContent).not.toContain('v1.0.0')
  expect(document.body.textContent).toContain('Qwen3-ASR-1.7B')
  expect(document.body.textContent).toContain('a8379a2')
  expect(document.body.textContent).toContain('MLX Audio 0.6.11')
  button('卸载').click()
  button('取消').click()
  expect(actions).toEqual(['qwen-install'])
  button('卸载').click()
  button('确认卸载').click()
  await vi.waitFor(() => expect(document.querySelectorAll('.plugin-row button')).toHaveLength(1))
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
  expect(actions).toEqual(['qwen-install', 'qwen-remove'])
})

it('cancels the running installation and never starts recognition', async () => {
  const { catalog } = setup()
  let stop: (error: string) => void
  let job: string | undefined
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return catalog
    if (name === 'manage_subtitle_plugin') {
      const request = args as { id: string; updates: { onmessage: (value: object) => void } }
      job = request.id
      queueMicrotask(() => request.updates.onmessage({ stage: '安装识别引擎', step: 4, steps: 6 }))
      return new Promise((_, reject) => { stop = reject })
    }
    if (name === 'cancel_media_import') {
      expect(args).toEqual({ id: job })
      stop('已取消安装')
    }
    return null
  })
  const ready = ensurePlugin('qwen', new AbortController().signal)
  const next = await vi.waitFor(() => button('安装并继续'))
  next.click()
  expect(job).toMatch(/^subtitle:plugin:/)
  await vi.waitFor(() => expect(document.querySelector('.plugin-prompt .plugin-status')?.textContent).toContain('4 / 6'))
  expect(document.querySelector('.plugin-prompt progress')).not.toBeNull()
  button('取消').click()
  expect(await ready).toBe(false)
  expect(document.querySelector('dialog')).toBeNull()
})

it('keeps the plugin page separate from appearance and the existing ChatGPT account', async () => {
  const { catalog } = setup(true)
  vi.mocked(invoke).mockImplementation(async name => name === 'ai_account'
    ? { email: 'reader@example.com', plan: 'Plus' } : catalog)
  const done = openSettings()
  await vi.waitFor(() => button('更新'))
  expect(button('插件').getAttribute('aria-selected')).toBe('true')
  expect(invoke).not.toHaveBeenCalledWith('ai_account')
  button('常规').click()
  const theme = document.querySelector<HTMLSelectElement>('select[aria-label="外观"]')!
  theme.value = 'dark'
  theme.dispatchEvent(new Event('change'))
  expect(localStorage.getItem('onebox.theme')).toBe('dark')
  expect(document.documentElement.dataset.theme).toBe('dark')
  theme.value = ''
  theme.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBeUndefined()
  button('常规').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await vi.waitFor(() => expect(document.querySelector('#settings-account-panel')?.textContent).toContain('reader@example.com'))
  expect(button('账户').getAttribute('aria-selected')).toBe('true')
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
})

it('switches from an indeterminate step to real model bytes, even across settings remounts', async () => {
  const { catalog } = setup()
  let finish!: () => void
  let channel!: { onmessage: (value: object) => void }
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return catalog
    if (name === 'manage_subtitle_plugin') {
      channel = (args as { updates: typeof channel }).updates
      return new Promise<void>(resolve => { finish = resolve })
    }
    throw Error(name)
  })
  const done = openSettings()
  const install = await vi.waitFor(() => button('安装'))
  install.click()
  document.querySelector<HTMLButtonElement>('.plugin-action .ob-button-primary')!.click()
  channel.onmessage({ stage: '安装识别引擎', step: 4, steps: 6, bytes: 0, total: 0 })
  expect(document.querySelector('progress')?.hasAttribute('value')).toBe(false)
  expect(document.querySelector('.plugin-status')?.textContent).toContain('4 / 6')
  button('常规').click()
  channel.onmessage({ stage: '下载并校验模型', step: 6, steps: 6, bytes: 1000, total: 4000 })
  button('插件').click()
  expect(document.querySelector('.plugin-status')?.textContent).toContain('25%')
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
  channel.onmessage({ stage: '下载并校验模型', step: 6, steps: 6, bytes: 2000, total: 4000 })
  const reopened = openSettings()
  await vi.waitFor(() => expect(document.querySelector('.plugin-status')?.textContent).toContain('50%'))
  expect(document.querySelector('progress')?.value).toBe(2000)
  channel.onmessage({ stage: '下载并校验模型', step: 6, steps: 6, bytes: 4000, total: 4000 })
  expect(document.querySelector('.plugin-status')?.textContent).toContain('正在校验模型')
  Object.assign(catalog.qwen, { ready: true, version: '1.0.0' })
  finish()
  await vi.waitFor(() => expect(document.querySelector('progress')).toBeNull())
  expect(document.querySelector('.plugin-badge')?.textContent).toBe('已安装')
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await reopened
})

it('checks installed plugins once per local day without starting an update', async () => {
  const { catalog, actions } = setup()
  await checkPluginsDaily()
  expect(invoke).not.toHaveBeenCalledWith('check_subtitle_updates')
  Object.assign(catalog.qwen, { ready: true, version: '1.0.0' })
  await Promise.all([checkPluginsDaily(), checkPluginsDaily()])
  await checkPluginsDaily()
  const checks = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === 'check_subtitle_updates')
  expect(checks()).toHaveLength(1)
  localStorage.setItem('onebox.plugins.lastCheckDay', 'yesterday')
  await checkPluginsDaily()
  expect(checks()).toHaveLength(2)
  expect(actions).toEqual([])
})

it('shows signed release details and submits only the version explicitly confirmed', async () => {
  const { catalog } = setup(true)
  catalog.qwen.version = '1.0.0'
  let finish!: () => void
  const managed = vi.fn()
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return catalog
    if (name === 'check_subtitle_updates') {
      await new Promise<void>(resolve => { finish = resolve })
      Object.assign(catalog.qwen, { latest: '1.10.0', latestMlxAudio: '0.6.12', latestRevision: 'b8379a2e2f9e313c9292cdf1af4055ab56d50d55', runtimeMb: 200, notes: '修复时间轴对齐' })
    }
    if (name === 'manage_subtitle_plugin') {
      managed(args)
      catalog.qwen.version = '1.10.0'
    }
  })
  const done = openSettings()
  await vi.waitFor(() => expect(button('检查更新').hidden).toBe(false))
  button('检查更新').click()
  expect(button('正在检查…').disabled).toBe(true)
  finish()
  await vi.waitFor(() => button('更新'))
  expect(document.querySelector('.plugin-details')?.textContent).toContain('0.6.11 → 0.6.12')
  expect(document.querySelector('.plugin-details')?.textContent).toContain('a8379a2 → b8379a2')
  expect(document.body.textContent).not.toContain('1.10.0')
  expect(document.querySelector('.plugin-release')?.textContent).toContain('200 MB')
  expect(document.querySelector('.plugin-release')?.textContent).toContain('修复时间轴对齐')
  button('更新').click()
  expect(managed).not.toHaveBeenCalled()
  expect(button('检查更新').disabled).toBe(true)
  document.querySelector<HTMLButtonElement>('.plugin-action .ob-button-primary')!.click()
  await vi.waitFor(() => button('重新安装'))
  expect(managed).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: '1.10.0' }))
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
})

it('distinguishes an unreachable feed from a successful up-to-date check and allows retry', async () => {
  const { catalog } = setup(true)
  catalog.qwen.version = '1.0.0'
  let offline = true
  vi.mocked(invoke).mockImplementation(async name => {
    if (name === 'subtitle_plugins') return catalog
    if (offline) throw '无法连接插件更新源'
  })
  const done = openSettings()
  await vi.waitFor(() => button('重新安装'))
  button('检查更新').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('无法连接插件更新源'))
  expect(document.body.textContent).not.toContain('已是最新兼容版本')
  expect(document.querySelector('.plugin-badge')?.textContent).toBe('已安装')
  offline = false
  button('检查更新').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('已是最新兼容版本'))
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
})

it('manages Whisper separately and keeps Qwen available after uninstall', async () => {
  const { catalog, actions } = setup(true)
  const whisper = { ready: false, version: null, latest: '1.9.6', canInstall: true }
  Object.assign(catalog, { whisper })
  const done = openSettings()
  const cards = () => document.querySelectorAll('.plugin-card')
  await vi.waitFor(() => expect(cards()).toHaveLength(2))
  expect(cards()[0].textContent).toContain('Whisper Small')
  button('安装').click()
  expect(cards()[0].textContent).toContain('192 MB')
  expect(cards()[1].querySelector('button')?.disabled).toBe(true)
  cards()[0].querySelector<HTMLButtonElement>('.plugin-action .ob-button-primary')!.click()
  await vi.waitFor(() => expect(cards()[0].textContent).toContain('卸载'))
  cards()[0].querySelector('button')!.click()
  button('确认卸载').click()
  await vi.waitFor(() => expect(cards()[0].textContent).toContain('未安装'))
  expect(actions).toEqual(['whisper-install', 'whisper-remove'])
  expect(catalog.qwen.ready).toBe(true)
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
  await done
})

it('resumes Whisper after confirmation and stores its timed SRT as an editable Onebox track', async () => {
  const { catalog } = setup()
  const whisper = { ready: false, version: null, latest: '1.9.6', canInstall: true }
  Object.assign(catalog, { whisper })
  let saved
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return catalog
    if (name === 'manage_subtitle_plugin') {
      expect(args).toMatchObject({ engine: 'whisper', targetVersion: '1.9.6', remove: false })
      whisper.ready = true
    }
    if (name === 'transcribe_video') {
      expect(args).toMatchObject({ engine: 'whisper' })
      return '1\n00:00:01,000 --> 00:00:02,140\n 你好，世界。\n\n'
    }
    if (name === 'video_subtitles' && args && 'content' in args) saved = JSON.parse(String(args.content))
    return null
  })
  const listener = vi.fn()
  const sub = watchSubtitles({ document: 'whisper.md', href: 'clip.mp4' }, listener)
  try {
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({}))
    const done = sub.start('whisper')
    const install = await vi.waitFor(() => button('安装并继续'))
    expect(document.body.textContent).toContain('Whisper Small')
    install.click()
    await done
    expect(saved).toEqual({ oneboxSubtitles: 1, language: 'zh', cues: [{ start: 1, end: 2.14, zh: '你好，世界。', en: '' }] })
  } finally { sub.destroy() }
})

it('offers Whisper by default and reuses an installed Qwen for bilingual recognition', async () => {
  const { catalog } = setup()
  const whisper = { ready: false }
  Object.assign(catalog, { whisper })
  const { bilingualEngine } = await import('../src/ui/subtitlePlugins')
  expect(await bilingualEngine()).toBe('whisper')
  catalog.qwen.ready = true
  expect(await bilingualEngine()).toBe('qwen')
  whisper.ready = true
  expect(await bilingualEngine()).toBe('whisper')
})

it('signs in from settings without an open file and recovers when sign-in is interrupted', async () => {
  const { ai } = await import('../src/io/ai')
  const { catalog } = setup()
  let notify!: Parameters<typeof ai.events>[0]
  const off = vi.fn()
  const events = vi.spyOn(ai, 'events').mockImplementation(async fn => { notify = fn; return off })
  const login = vi.spyOn(ai, 'login').mockResolvedValue('login')
  const cancel = vi.spyOn(ai, 'cancelLogin').mockResolvedValue(undefined)
  const account = vi.spyOn(ai, 'account').mockResolvedValue(null)
  vi.mocked(invoke).mockResolvedValue(catalog)
  const done = openSettings()
  try {
    button('账户').click()
    await vi.waitFor(() => expect(button('使用 ChatGPT 登录').disabled).toBe(false))
    button('使用 ChatGPT 登录').click()
    await vi.waitFor(() => expect(button('取消登录')).toBeTruthy())
    notify({ method: 'disconnected' })
    await vi.waitFor(() => expect(button('使用 ChatGPT 登录').disabled).toBe(false))
    expect(cancel).toHaveBeenCalledWith('login')
    button('使用 ChatGPT 登录').click()
    await vi.waitFor(() => expect(button('取消登录')).toBeTruthy())
    account.mockResolvedValue({ email: 'test@example.org', plan: 'Plus' })
    notify({ method: 'account/login/completed', params: { loginId: 'login', success: true } })
    await vi.waitFor(() => expect(button('退出登录')).toBeTruthy())
    expect(document.querySelector('#settings-account-panel')?.textContent).toContain('test@example.org')
  } finally {
    document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click()
    await done
    for (const mock of [account, events, login, cancel]) mock.mockRestore()
  }
  expect(off).toHaveBeenCalledOnce()
})
