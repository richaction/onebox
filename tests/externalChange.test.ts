import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import type { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { ChangedOnDisk, desktopDocuments, desktopWorkspace, type WorkspaceWatchEvent } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))
vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))

const root = '/notes'
const doc = { name: 'doc.md', path: root + '/doc.md', markdown: true, directory: false }

// A fake disk: a version is simply the file's text.
function setup(initial: string) {
  const disk = { text: initial, files: [doc] }
  const watchers: ((event: WorkspaceWatchEvent) => void)[] = []
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [doc] })
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async () => disk.files)
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockImplementation(async (_paths, onEvent) => {
    watchers.push(onEvent)
    return async () => {}
  })
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async () => ({
    id: 1, total: 1, readonly: false, version: disk.text,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: disk.text }] }],
  }))
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopDocuments, 'version').mockImplementation(async () => disk.text)
  const write = vi.spyOn(desktopDocuments, 'write').mockImplementation(async (_path, content, expected) => {
    if (expected !== undefined && expected !== disk.text) throw new ChangedOnDisk()
    disk.text = content.trim()
    return disk.text
  })
  const editExternally = (text: string, paths = [doc.path]) => {
    disk.text = text
    for (const watcher of watchers) watcher({ paths, type: { modify: { kind: 'data' } } })
  }
  return { disk, write, editExternally }
}

async function openDocument(host: HTMLElement) {
  const row = await vi.waitFor(() => {
    const row = host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${doc.path}"] .workspace-row-button`)
    expect(row).toBeTruthy()
    return row!
  })
  afterUiEvent(() => row.click())
  await vi.waitFor(() => expect(host.querySelector('.ProseMirror')?.textContent).toBe('第一版'))
  return (host.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor
}

const host = () => document.body.appendChild(document.createElement('div'))
let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.restoreAllMocks()
})

function mount() {
  const element = host()
  const dispose = render(() => createComponent(App, {}), element)
  cleanup = () => { dispose(); element.remove() }
  return element
}

it('reloads the open document when it changes on disk without local edits', async () => {
  const { editExternally, write } = setup('第一版')
  const element = mount()
  await openDocument(element)
  editExternally('外部修改')
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('外部修改'))
  expect(element.querySelector('.external-change')).toBeNull()
  expect(write).not.toHaveBeenCalled()
})

it('keeps unsaved edits and asks before overwriting an external change', async () => {
  const { disk, editExternally, write } = setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  afterUiEvent(() => editor.chain().focus('end').insertContent('，本地编辑').run())
  editExternally('外部修改')
  const notice = await vi.waitFor(() => {
    const notice = element.querySelector('.external-change')
    expect(notice).toBeTruthy()
    return notice!
  })
  // The pending autosave must not replace the external version.
  await new Promise((resolve) => setTimeout(resolve, 1000))
  expect(disk.text).toBe('外部修改')
  expect(write.mock.calls.every(([, , expected]) => expected !== undefined)).toBe(true)

  afterUiEvent(() => notice.querySelector<HTMLButtonElement>('.external-change-primary')!.click())
  await vi.waitFor(() => expect(disk.text).toBe('第一版，本地编辑'))
  await vi.waitFor(() => expect(element.querySelector('.external-change')).toBeNull())
})

it('discards local edits when the external version is chosen', async () => {
  const { disk, editExternally } = setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  afterUiEvent(() => editor.chain().focus('end').insertContent('，本地编辑').run())
  editExternally('外部修改')
  const load = await vi.waitFor(() => {
    const button = element.querySelector<HTMLButtonElement>('.external-change-actions > button:not(.external-change-primary)')
    expect(button).toBeTruthy()
    return button!
  })
  afterUiEvent(() => load.click())
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('外部修改'))
  expect(element.querySelector('.external-change')).toBeNull()
  expect(disk.text).toBe('外部修改')
})

it('refreshes a folder in the tree when a file is added outside Onebox', async () => {
  const { disk, editExternally } = setup('第一版')
  const element = mount()
  await openDocument(element)
  const added = { ...doc, name: 'new.md', path: root + '/new.md' }
  disk.files = [doc, added]
  editExternally(disk.text, [added.path])
  await vi.waitFor(() => expect(element.querySelector(`[data-workspace-entry="${added.path}"]`)).toBeTruthy())
})
