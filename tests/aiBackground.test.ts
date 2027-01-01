import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { ai, type AiEvent } from '../src/io/ai'
import { desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
  onCloseRequested: async () => () => {}, minimize: async () => {}, isFullscreen: async () => true,
}) }))
vi.mock('@tauri-apps/api/webview', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/webview')>(),
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}))
vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))

let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('keeps the AI at work while another document is open, and writes only into the one it was asked for', async () => {
  const root = '/notes'
  const entry = (name: string) => ({ name, path: root + '/' + name, markdown: true, directory: false })
  const files = [entry('a.md'), entry('b.md')]
  const disk: Record<string, string> = { [files[0].path]: '甲文', [files[1].path]: '乙文' }
  vi.spyOn(desktopWorkspace, 'droppedDirectories').mockResolvedValue([])
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: files })
  vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue(files)
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockResolvedValue(async () => {})
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async path => {
    const blocks = disk[path].split('\n\n').map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] }))
    return { id: 1, total: blocks.length, readonly: false, version: disk[path], blocks }
  })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopDocuments, 'version').mockImplementation(async path => disk[path])
  vi.spyOn(desktopDocuments, 'write').mockImplementation(async (path, content) => disk[path] = content.trim())
  const listeners = new Set<(event: AiEvent) => void>()
  const emit = (event: AiEvent) => afterUiEvent(() => listeners.forEach(listener => listener(event)))
  vi.spyOn(ai, 'events').mockImplementation(async listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' })
  vi.spyOn(ai, 'usage').mockResolvedValue({})
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  const stop = vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const page = () => host.querySelector('.ProseMirror')
  const open = async (index: number, text: string, editable = true) => {
    const row = await vi.waitFor(() => {
      const row = host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${files[index].path}"] .workspace-row-button`)
      expect(row).toBeTruthy()
      return row!
    })
    afterUiEvent(() => row.click())
    await vi.waitFor(() => {
      expect(page()?.textContent).toBe(text)
      expect(page()?.getAttribute('contenteditable')).toBe(String(editable))
    })
  }
  const sidebar = () => host.querySelector<HTMLElement>('#onebox-ai-sidebar')!

  await open(0, '甲文')
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-toggle')!.click())
  await vi.waitFor(() => expect(sidebar().hasAttribute('inert')).toBe(false), 2000)
  const input = sidebar().querySelector<HTMLTextAreaElement>('.ai-compose textarea')!
  input.value = '补充一段'
  afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  await vi.waitFor(() => expect(sidebar().querySelector<HTMLButtonElement>('.ai-send')!.disabled).toBe(false))
  afterUiEvent(() => sidebar().querySelector<HTMLButtonElement>('.ai-send')!.click())
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())

  await open(1, '乙文')
  expect(host.querySelectorAll('.ai-sidebar')).toHaveLength(2)
  expect(sidebar().querySelector('.ai-message')).toBeNull()
  // Coming back while it works shows the conversation, still running.
  // The list shows which note the AI is at work on.
  const working = (index: number) => host.querySelector(`[data-workspace-entry="${files[index].path}"] .workspace-entry-working`)
  expect([working(0), working(1)].map(Boolean)).toEqual([true, false])
  expect(host.querySelector('.editor-ai-busy')).toBeNull()
  await open(0, '甲文', false)
  expect(host.querySelector('.editor-ai-busy')?.textContent).toContain('AI 正在写')
  expect(host.querySelectorAll('.ai-sidebar')).toHaveLength(1)
  expect(sidebar().querySelector('.ai-process')).toBeTruthy()
  await open(1, '乙文')
  emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id: 'x', type: 'agentMessage',
    text: JSON.stringify({ answer: '补好了', revision: { blocks: null, placement: 'below', reference: null, text: '新的一段' } }) } } })
  emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
  await vi.waitFor(() => expect(host.querySelectorAll('.ai-sidebar')).toHaveLength(1))
  expect(stop).not.toHaveBeenCalled()
  expect(page()?.textContent).toBe('乙文')
  await open(0, '甲文新的一段')
  expect(host.querySelector('.editor-ai-busy, .workspace-entry-working')).toBeNull()
  expect(sidebar().textContent).toContain('已应用到文档')
  await vi.waitFor(() => expect(disk[files[0].path]).toBe('甲文\n\n新的一段'), 3000)
  expect(disk[files[1].path]).toBe('乙文')
})
