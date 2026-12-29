import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import type { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { quickNotes } from '../src/io/quickNotes'
import { desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

const native = vi.hoisted(() => ({ call: vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => null) }))
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: native.call,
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
afterEach(() => { cleanup(); cleanup = () => {}; vi.restoreAllMocks(); native.call.mockImplementation(async () => null); localStorage.removeItem('onebox:quick-notes') })

const paragraph = (text: string) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] })

async function open() {
  const root = '/notes/Inbox'
  const plan = { name: 'plan.md', path: root + '/plan.md', markdown: true, directory: false }
  const disk = new Map([[plan.path, '计划']])
  native.call.mockImplementation(async (command, args) => {
    if (command === 'create_inbox_note') {
      for (let copy = 1; ; copy++) {
        const path = `${root}/${args!.date}/${args!.name}${copy > 1 ? ' ' + copy : ''}.md`
        if (!disk.has(path)) { disk.set(path, String(args!.content)); return path }
      }
    }
    if (command === 'discard_empty_note') return !disk.get(String(args!.path))!.trim() && disk.delete(String(args!.path))
    return null
  })
  vi.spyOn(desktopWorkspace, 'droppedDirectories').mockResolvedValue([])
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [plan] })
  vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue([plan])
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockResolvedValue(async () => {})
  const rename = vi.spyOn(desktopWorkspace, 'rename')
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async path => {
    const blocks = disk.get(path)!.split('\n\n').map(paragraph)
    return { id: 1, total: blocks.length, readonly: false, version: disk.get(path)!, blocks }
  })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopDocuments, 'version').mockImplementation(async path => disk.get(path) ?? null as never)
  vi.spyOn(desktopDocuments, 'write').mockImplementation(async (path, content) => { disk.set(path, content.trim()); return content.trim() })
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const row = () => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${plan.path}"] .workspace-row-button`)
  await vi.waitFor(() => expect(row()).toBeTruthy())
  const page = () => host.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }
  const editable = (text: string) => vi.waitFor(() => {
    expect(page().textContent).toBe(text)
    expect(page().getAttribute('contenteditable')).toBe('true')
  })
  const names = () => [...disk.keys()].map(path => path.slice(root.length + 1)).filter(name => name !== 'plan.md')
  return { names, rename,
    newNote: async () => {
      afterUiEvent(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true })))
      await editable('')
    },
    write: (text: string) => afterUiEvent(() => page().editor.commands.insertContent(text)),
    leave: async () => { afterUiEvent(() => row()!.click()); await editable('计划') } }
}

it('names a new note after the time, and leaves the name to the reader', async () => {
  const { names, rename, newNote, write, leave } = await open()
  await newNote()
  expect(names()).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\d\/新笔记_\d\d_\d\d\.md$/)])
  // Nothing is written yet, so the same note is used.
  await newNote()
  expect(names()).toHaveLength(1)
  const [first] = names()
  write('周五和设计对一下导出')
  await leave()
  await vi.waitFor(() => expect(quickNotes.waiting(null)).toEqual([]))
  expect(names()).toEqual([first])
  // Another one stays empty and goes away.
  await newNote()
  expect(names()).toHaveLength(2)
  await leave()
  await vi.waitFor(() => expect(names()).toEqual([first]))
  expect(rename).not.toHaveBeenCalled()
})

it('leaves a note alone that the reader named or moved', () => {
  localStorage.setItem('onebox:quick-notes', JSON.stringify(['/n/Inbox/a.md', '/n/Inbox/b.md']))
  quickNotes.relocate('/n/Inbox', '/n/Later')
  expect(quickNotes.waiting('/n/Later/a.md')).toEqual(['/n/Later/b.md'])
  quickNotes.forget('/n/Later/a.md')
  expect(quickNotes.waiting(null)).toEqual(['/n/Later/b.md'])
  localStorage.setItem('onebox:quick-notes', '{')
  expect(quickNotes.waiting(null)).toEqual([])
})
