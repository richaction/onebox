import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { ensurePlugin, openPluginSettings } from '../src/ui/subtitlePlugins'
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
  const done = openPluginSettings()
  const update = await vi.waitFor(() => button('更新'))
  update.click()
  button('更新').click()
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
      job = (args as { id: string }).id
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
  button('取消').click()
  expect(await ready).toBe(false)
  expect(document.querySelector('dialog')).toBeNull()
})
