import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { openSettings } from '../src/ui/settings'
import { ensurePlugin } from '../src/ui/subtitlePlugins'
import { watchSubtitles } from '../src/io/videoSubtitles'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }))
afterEach(() => {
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
    qwen: { ready: installed, version: installed ? 'legacy' : null, latest: '1.0.0' },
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
  await vi.waitFor(() => expect(document.body.textContent).toContain('v1.0.0'))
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
