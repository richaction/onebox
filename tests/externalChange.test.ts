import { readFileSync } from 'node:fs'
import { dailyNews, research } from '../src/ui/researchNavigation'
import { copiedMedia, rememberMedia } from '../src/core/mediaClipboard'
import { videoParagraph } from '../src/core/video'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { PhysicalPosition } from '@tauri-apps/api/dpi'
import { desktopDir } from '@tauri-apps/api/path'
import type { DragDropEvent } from '@tauri-apps/api/webview'
import type { Editor } from '@tiptap/core'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { ChangedOnDisk, desktopAttachments, desktopDocuments, desktopWorkspace, type WorkspaceWatchEvent } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'
import { documentUpdates } from '../src/io/documentUpdates'

vi.mock('@tauri-apps/plugin-dialog', { spy: true })
vi.mock('@tauri-apps/api/path', { spy: true })
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
}))
let requestClose: (event: { preventDefault(): void }) => Promise<void>
const minimize = vi.fn(async () => {})
const isFullscreen = vi.fn(async () => true)
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
  onCloseRequested: async (handler: typeof requestClose) => { requestClose = handler; return () => {} },
  minimize, isFullscreen,
}) }))
let dragEvent: ((event: { payload: DragDropEvent }) => void) | undefined
vi.mock('@tauri-apps/api/webview', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/webview')>(),
  getCurrentWebview: () => ({
    onDragDropEvent: async (listener: typeof dragEvent) => {
      dragEvent = listener
      return () => { dragEvent = undefined }
    },
  }),
}))
vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))

const root = '/notes'
const doc = { name: 'doc.md', path: root + '/doc.md', markdown: true, directory: false }

// A fake disk: a version is simply the file's text.
function setup(initial: string, gallery?: 'portrait') {
  vi.spyOn(desktopWorkspace, 'droppedDirectories').mockResolvedValue([])
  const disk = { text: initial, files: [doc] }
  const watchers: ((event: WorkspaceWatchEvent) => void)[] = []
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [doc] })
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async () => disk.files)
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockImplementation(async (_paths, onEvent) => {
    watchers.push(onEvent)
    return async () => {}
  })
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async () => ({
    id: 1, total: 1, readonly: false, version: disk.text, gallery,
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
// Research is hidden for now. Its tests keep it working until it is decided on.
beforeEach(() => { research.enabled = true; dailyNews.enabled = true })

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

it('delays gallery paste feedback, updates the batch count and clears it on failure', async () => {
  setup('第一版', 'portrait')
  const element = mount()
  const editor = await openDocument(element)
  const grid = await vi.waitFor(() => {
    const grid = element.querySelector('.gallery-grid[data-sortable]')
    expect(grid).toBeTruthy()
    return grid!
  })
  const status = () => element.querySelector('.attachment-status')?.textContent
  const first = new File(['large'], 'large.png', { type: 'image/png' })
  Object.defineProperty(first, 'size', { value: 9 * 1024 * 1024 })
  const second = new File(['small'], 'small.jpg', { type: 'image/jpeg' })
  let finish!: () => void
  let fail!: () => void
  vi.spyOn(desktopAttachments, 'importFile')
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ href: 'assets/first.png', name: first.name, image: true })
    }))
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('写入失败')) }))
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { files: [first, second] } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    afterUiEvent(() => grid.dispatchEvent(event))
    expect(event.defaultPrevented).toBe(true)
    await vi.advanceTimersByTimeAsync(299)
    expect(status()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(status()).toContain('无损压缩图片 · 1/2')
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(status()).toBe('正在处理图片 · 2/2')
    fail()
    await vi.advanceTimersByTimeAsync(0)
    expect(status()).toBeUndefined()
    expect(editor.isEditable).toBe(true)
    expect(element.textContent).toContain('写入失败')
  } finally {
    vi.useRealTimers()
  }
})

it('pastes copied videos from their original files, skips a broken one and puts a cut video back as it was', async () => {
  setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  const paste = (...names: string[]) => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: names.map(name => new File(['x'], name)), items: [], types: ['Files'], getData: () => '' } })
    afterUiEvent(() => editor.view.dom.dispatchEvent(event))
  }
  const local = vi.spyOn(desktopAttachments, 'localVideo').mockImplementation(async (_document, file) => {
    if (file.endsWith('bad.mp4')) throw new Error('视频文件不可用')
    return { href: 'assets/' + file.split('/').at(-1), name: 'clip', poster: null }
  })
  const imported = vi.spyOn(desktopAttachments, 'importFile')
  const paths = vi.spyOn(desktopAttachments, 'clipboardPaths').mockResolvedValue(['/m/a.mp4', '/m/bad.mp4', '/m/b.mov'])
  paste('a.mp4', 'bad.mp4', 'b.mov')
  await vi.waitFor(() => expect(element.textContent).toContain('已添加 2 个，失败 1 个：bad.mp4'))
  expect(local.mock.calls.map(call => call[1])).toEqual(['/m/a.mp4', '/m/bad.mp4', '/m/b.mov'])
  expect(imported).not.toHaveBeenCalled()
  const videos = () => { const hrefs: string[] = []; editor.state.doc.descendants(node => { for (const mark of node.marks) if (/^onebox-/.test(mark.attrs.title)) hrefs.push(mark.attrs.href + ' ' + mark.attrs.title) }); return hrefs }
  await vi.waitFor(() => expect(videos()).toEqual(['assets/a.mp4 onebox-video', 'assets/b.mov onebox-video']))

  // A video cut here returns with its settings, as long as nothing else was copied since.
  local.mockClear()
  paths.mockResolvedValue(['/vault/assets/cut.mp4'])
  const stamp = vi.spyOn(desktopAttachments, 'clipboardStamp').mockResolvedValue(7)
  rememberMedia({ kind: 'video', document: doc.path, href: 'assets/cut.mp4', stamp: 7,
    node: videoParagraph({ href: 'assets/cut.mp4', name: '标题', caption: true, animated: true, widthPercent: 60 }) })
  paste('cut.mp4')
  await vi.waitFor(() => expect(videos()).toContain('assets/cut.mp4 onebox-animation caption width=60'))
  expect(local).not.toHaveBeenCalled()
  // Another folder needs its own copy of the file, with the same settings.
  rememberMedia({ ...copiedMedia()!, document: '/elsewhere/note.md' })
  local.mockResolvedValue({ href: 'assets/copy.mp4', name: 'cut', poster: null })
  paste('cut.mp4')
  await vi.waitFor(() => expect(videos()).toContain('assets/copy.mp4 onebox-animation caption width=60'))
  expect(local.mock.calls[0][1]).toBe('/elsewhere/assets/cut.mp4')
  stamp.mockResolvedValue(8)
  paste('cut.mp4')
  await vi.waitFor(() => expect(local).toHaveBeenLastCalledWith(doc.path, '/vault/assets/cut.mp4', expect.anything(), expect.anything()))
  rememberMedia()
})

it('reloads the open document when it changes on disk without local edits', async () => {
  const { editExternally, write } = setup('第一版')
  const element = mount()
  await openDocument(element)
  editExternally('外部修改')
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('外部修改'))
  expect(element.querySelector('.external-change')).toBeNull()
  expect(write).not.toHaveBeenCalled()
})

it('does not overwrite a loaded file when the editor becomes an empty placeholder on close', async () => {
  const { disk, write } = setup('第一版')
  const editor = await openDocument(mount())
  // Like a remount, replacing view state bypasses the edit transaction listener.
  const state = editor.state
  editor.view.updateState(state.apply(state.tr.delete(0, state.doc.content.size)))
  expect(editor.getText()).toBe('')
  const preventDefault = vi.fn()
  await requestClose({ preventDefault })
  expect(preventDefault).toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(disk.text).toBe('第一版')
})

it('still saves an intentional deletion of all text when closing', async () => {
  const { disk, write } = setup('第一版')
  const editor = await openDocument(mount())
  afterUiEvent(() => editor.commands.clearContent())
  const preventDefault = vi.fn()
  await requestClose({ preventDefault })
  expect(preventDefault).not.toHaveBeenCalled()
  expect(write).toHaveBeenCalledTimes(1)
  expect(disk.text).toBe('')
})

it('saves large documents on a pause or after 15 seconds of typing, including edits during a write', async () => {
  const { disk, write } = setup('第一版')
  const editor = await openDocument(mount())
  const append = (text: string) => editor.view.dispatch(editor.state.tr.insertText(text, editor.state.doc.content.size - 1))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('Worker', undefined)
  try {
    append('a')
    await vi.advanceTimersByTimeAsync(799)
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(write).toHaveBeenCalledTimes(1)

    append('x'.repeat(100_000))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(write).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(write).toHaveBeenCalledTimes(2)

    let finishWrite!: () => void
    const writeToDisk = write.getMockImplementation()!
    write.mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finishWrite = resolve })
      return writeToDisk(...args)
    })
    for (let i = 0; i < 15; i++) {
      append('b')
      expect(write).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(write).toHaveBeenCalledTimes(3)
    append('c')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(write).toHaveBeenCalledTimes(3)
    finishWrite()
    await vi.advanceTimersByTimeAsync(0)
    expect(write).toHaveBeenCalledTimes(4)
    expect(disk.text.endsWith('b'.repeat(15) + 'c')).toBe(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(write).toHaveBeenCalledTimes(4)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('flushes a pending large document before opening the next file', async () => {
  const { write } = setup('第一版')
  const next = { ...doc, name: 'next.md', path: root + '/next.md' }
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, entries: [doc, next] })
  const element = mount()
  const editor = await openDocument(element)
  vi.mocked(desktopDocuments.open).mockImplementationOnce(async (path) => {
    expect(path).toBe(next.path)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toBe(doc.path)
    expect(write.mock.calls[0][1].trim().endsWith('x'.repeat(100_000))).toBe(true)
    return { id: 2, total: 1, readonly: false, version: 'next',
      blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '下一篇' }] }] }
  })
  vi.stubGlobal('Worker', undefined)
  try {
    editor.view.dispatch(editor.state.tr.insertText('x'.repeat(100_000), editor.state.doc.content.size - 1))
    expect(write).not.toHaveBeenCalled()
    afterUiEvent(() => element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${next.path}"] .workspace-row-button`)!.click())
    await vi.waitFor(() => expect(editor.state.doc.textContent === '下一篇').toBe(true))
  } finally {
    vi.unstubAllGlobals()
  }
})

it('clears the native image selection when opening another file and leaves editing unfocused', async () => {
  const { disk } = setup('v1')
  const next = { ...doc, path: root + '/next.md', name: 'next.md' }
  disk.files.push(next)
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, entries: disk.files })
  const element = mount()
  vi.mocked(desktopDocuments.open).mockImplementation(async (path) => ({
    id: 1, total: 1, readonly: false, version: 'v1',
    blocks: path === doc.path
      ? [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'cover.png' } }] }]
      : [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '一级标题' }] }],
  }))
  const row = (path: string) => element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${path}"] .workspace-row-button`)!
  await vi.waitFor(() => expect(row(doc.path)).toBeTruthy())
  afterUiEvent(() => row(doc.path).click())
  const image = await vi.waitFor(() => {
    const image = element.querySelector('.editor-image img')
    expect(image).toBeTruthy()
    return image!
  })
  const view = (image.closest('.ProseMirror') as HTMLElement & { editor: Editor }).editor.view
  afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))

  const openNext = vi.mocked(desktopDocuments.open).getMockImplementation()!
  vi.mocked(desktopDocuments.open).mockImplementationOnce((path) => {
    const native = document.getSelection()!
    const range = document.createRange()
    range.selectNode(image)
    native.removeAllRanges()
    native.addRange(range)
    return openNext(path)
  })
  afterUiEvent(() => row(next.path).click())
  await vi.waitFor(() => expect(view.dom.querySelector('h1')?.textContent).toBe('一级标题'))
  expect(view.dom.contains(document.getSelection()?.anchorNode ?? null)).toBe(false)
  expect(view.hasFocus()).toBe(false)
  expect(view.state.selection.$from.parent.type.name).toBe('heading')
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

it('renames a referenced root folder on disk after confirming, keeping its open document', async () => {
  const { write } = setup('第一版')
  const cloud = '/cloud/Vault'
  const renamed = '/cloud/笔记库'
  const note = { ...doc, path: cloud + '/doc.md' }
  const dialog = await import('@tauri-apps/plugin-dialog')
  vi.mocked(dialog.open).mockResolvedValueOnce(cloud)
  vi.spyOn(desktopWorkspace, 'updateFolder').mockImplementation(async () => ({ root, entries: [doc], folders: [cloud] }))
  vi.mocked(desktopWorkspace.entries).mockImplementation(async (owner, path) => {
    if (path === cloud && owner === cloud) return [note]
    if (path === renamed && owner === renamed) return [{ ...note, path: renamed + '/doc.md' }]
    return [doc]
  })
  const renameRoot = vi.spyOn(desktopWorkspace, 'renameRoot').mockImplementation(async (_, __, ___, active) => ({
    workspace: { root, entries: [doc], folders: [renamed] }, destination: renamed,
    activeDocument: active?.replace(cloud, renamed) ?? null,
  }))
  const element = mount()
  const click = (button: HTMLButtonElement) => afterUiEvent(() => button.click())
  const row = (path: string) => element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${path}"] > .workspace-row-button`)
  const choose = (label: string) => click(Array.from(element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(button => button.textContent === label)!)
  await vi.waitFor(() => expect(row(doc.path)).toBeTruthy())
  click(element.querySelector<HTMLButtonElement>('.workspace-title button')!)
  await vi.waitFor(() => expect(row(cloud)).toBeTruthy())
  click(row(cloud)!)
  await vi.waitFor(() => expect(row(note.path)).toBeTruthy())
  click(row(note.path)!)
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('第一版'))
  const editor = (element.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor
  afterUiEvent(() => editor.commands.insertContent('修改'))

  // Remembered sidebar state keyed by the old path moves with the folder.
  localStorage.setItem(`onebox:workspace-root-collapsed:${cloud}`, '1')
  click(element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${cloud}"] > .workspace-row-action`)!)
  choose('重命名…')
  const confirm = element.querySelector<HTMLDialogElement>('dialog.workspace-root-rename-dialog')!
  expect(confirm.textContent).toContain(cloud)
  const field = confirm.querySelector<HTMLInputElement>('input')!
  const submit = confirm.querySelector<HTMLButtonElement>('button[type="submit"]')!
  expect(field.value).toBe('Vault')
  expect(submit.disabled).toBe(true)
  afterUiEvent(() => { field.value = ' 笔记库 '; field.dispatchEvent(new InputEvent('input', { bubbles: true })) })
  click(submit)
  await vi.waitFor(() => expect(element.querySelector('dialog.workspace-root-rename-dialog')).toBeNull())
  // Unsaved edits were written first, then the folder renamed with the open document's path.
  expect(write).toHaveBeenCalledWith(note.path, expect.stringContaining('修改'), expect.any(String))
  expect(renameRoot).toHaveBeenCalledWith(root, cloud, '笔记库', note.path)
  await vi.waitFor(() => expect(row(renamed)).toBeTruthy())
  expect(row(cloud)).toBeNull()
  expect(element.querySelector('.ProseMirror')?.textContent).toContain('修改')
  expect(localStorage.getItem(`onebox:workspace-root-collapsed:${renamed}`)).toBe('1')
  expect(localStorage.getItem(`onebox:workspace-root-collapsed:${cloud}`)).toBeNull()
  localStorage.removeItem(`onebox:workspace-root-collapsed:${renamed}`)
})

it('adds an external folder, edits its original document and removes only the reference', async () => {
  const { write } = setup('第一版')
  const cloud = '/cloud/notes'
  const note = { ...doc, path: cloud + '/doc.md' }
  const desktop = 'D:\\OneDrive\\桌面'
  vi.mocked(desktopDir).mockResolvedValueOnce(desktop)
  const dialog = await import('@tauri-apps/plugin-dialog')
  vi.mocked(dialog.open).mockResolvedValueOnce(cloud)
  const update = vi.spyOn(desktopWorkspace, 'updateFolder').mockImplementation(async (_, folder, remove) =>
    ({ root, entries: [doc], folders: remove ? [] : [folder] }))
  vi.mocked(desktopWorkspace.entries).mockImplementation(async (owner, path) => {
    if (path === cloud && owner === cloud) return [note]
    return [doc]
  })
  const element = mount()
  const click = (button: HTMLButtonElement) => afterUiEvent(() => button.click())
  const row = (path: string) => element.querySelector<HTMLButtonElement>(
    `[data-workspace-entry="${path}"] > .workspace-row-button`)
  const choose = (label: string) => click(Array.from(element.querySelectorAll<HTMLButtonElement>(
    '[role="menuitem"]')).find(button => button.textContent === label)!)
  await vi.waitFor(() => expect(row(doc.path)).toBeTruthy())
  const add = element.querySelector<HTMLButtonElement>('.workspace-title button')!
  expect(add.textContent).toBe('添加文件夹或拖入')
  click(add)
  expect(element.querySelector('[role="menu"]')).toBeNull()
  await vi.waitFor(() => expect(row(cloud)).toBeTruthy())
  expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: desktop }))
  expect(update).toHaveBeenCalledWith(root, cloud, false)
  click(row(cloud)!)
  await vi.waitFor(() => expect(row(note.path)).toBeTruthy())
  click(row(note.path)!)
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('第一版'))
  const editor = (element.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor
  afterUiEvent(() => editor.commands.insertContent('修改'))
  click(element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${cloud}"] > .workspace-row-action`)!)
  expect(element.querySelector('[role="menu"]')?.textContent).not.toContain('删除…')
  choose('从工作区移除')
  await vi.waitFor(() => expect(row(cloud)).toBeNull())
  expect(update).toHaveBeenCalledWith(root, cloud, true)
  expect(write).toHaveBeenCalledWith(note.path, expect.stringContaining('修改'), expect.any(String))
  expect(element.querySelector('.editor-empty')?.textContent).toBe('没有打开的文件')
  expect(element.querySelector('.ProseMirror')?.textContent).toBe('')
  expect(row(doc.path)).toBeTruthy()
  const research = element.querySelector<HTMLButtonElement>('.window-bar .source-search-toggle')!
  expect(research).toBeTruthy()
  click(research)
  expect(research.getAttribute('aria-expanded')).toBe('true')
  await vi.waitFor(() => {
    expect(element.querySelector('.source-field input')).toBeTruthy()
    expect(document.activeElement).toBe(element.querySelector('.source-field input'))
  })
  click(research)
  expect(research.getAttribute('aria-expanded')).toBe('false')
  expect(element.querySelector('.editor-current-content-covered')).toBeNull()
  expect(element.querySelector('.editor-empty')?.textContent).toBe('没有打开的文件')
})

it.each([true, false])('updates an image preview according to its root membership on removal (%s)', async removeImageRoot => {
  setup('第一版')
  vi.spyOn(desktopWorkspace, 'fileApplications').mockResolvedValue({})
  const other = '/notes-archive'
  const image = { name: 'cover.png', path: root + '/cover.png', directory: false, markdown: false }
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, entries: [doc, image], folders: [other] })
  vi.mocked(desktopWorkspace.entries).mockImplementation(async owner => owner === root ? [doc, image] : [])
  const remove = removeImageRoot ? root : other
  const update = vi.spyOn(desktopWorkspace, 'updateFolder').mockResolvedValue(
    removeImageRoot ? { root: other, entries: [] } : { root, entries: [doc, image] })
  const element = mount()
  const click = (selector: string) => afterUiEvent(() => element.querySelector<HTMLButtonElement>(selector)!.click())
  await openDocument(element)
  click(`[data-workspace-entry="${image.path}"] > .workspace-row-button`)
  await vi.waitFor(() => expect(element.querySelector('.file-preview')?.textContent).toContain(image.name))
  click(`[data-workspace-entry="${remove}"] > .workspace-row-action`)
  const item = [...element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '从工作区移除')!
  afterUiEvent(() => item.click())
  await vi.waitFor(() => expect(element.querySelector(`[data-workspace-entry="${remove}"]`)).toBeNull())
  expect(update).toHaveBeenCalledWith(root, remove, true)
  if (removeImageRoot) {
    expect(element.querySelector('.file-preview')).toBeNull()
    expect(element.querySelector('.statusbar')?.textContent).not.toContain(image.name)
    expect(element.querySelector('.editor-empty')?.textContent).toBe('没有打开的文件')
  } else {
    expect(element.querySelector('.file-preview')?.textContent).toContain(image.name)
    expect(element.querySelector('.ProseMirror')?.textContent).toBe('第一版')
  }
})

it('keeps the last root and the edited document open if saving before removal fails', async () => {
  const { write } = setup('第一版')
  write.mockRejectedValueOnce(new Error('write failed'))
  const update = vi.spyOn(desktopWorkspace, 'updateFolder').mockResolvedValue(null)
  const element = mount()
  const editor = await openDocument(element)
  afterUiEvent(() => editor.commands.insertContent('修改'))
  const remove = () => {
    afterUiEvent(() => element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${root}"] > .workspace-row-action`)!.click())
    const item = [...element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '从工作区移除')!
    afterUiEvent(() => item.click())
  }
  remove()
  await vi.waitFor(() => expect(element.querySelector('.statusbar')?.textContent).toContain('保存失败'))
  expect(update).not.toHaveBeenCalled()
  expect(element.querySelector('.ProseMirror')?.textContent).toContain('修改')
  remove()
  await vi.waitFor(() => expect(element.querySelector('.workspace-start')).toBeTruthy())
  expect(element.querySelector('.editor-empty')?.textContent).toBe('没有打开的文件')
})

it('creates in the chosen peer root and requires a destination for loose file drops', async () => {
  setup('第一版')
  const other = '/cloud/articles'
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, entries: [doc], folders: [other] })
  vi.mocked(desktopWorkspace.entries).mockImplementation(async owner => owner === other ? [] : [doc])
  const created = { directory: true, markdown: false, name: 'drafts', path: other + '/drafts' }
  const create = vi.spyOn(desktopWorkspace, 'create').mockResolvedValue(created)
  const imported = vi.spyOn(desktopWorkspace, 'importFiles')
  const element = mount()
  const row = await vi.waitFor(() => {
    const button = element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${other}"] > .workspace-row-action`)
    expect(button).toBeTruthy()
    return button!
  })
  afterUiEvent(() => row.click())
  const action = [...element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '新建文件夹…')!
  afterUiEvent(() => action.click())
  const field = element.querySelector<HTMLInputElement>('input[aria-label="文件夹名称"]')!
  field.value = created.name
  afterUiEvent(() => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await vi.waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith(other, other, created.name, true))
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(element.querySelector('.workspace-title'))
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position: new PhysicalPosition(10, 40), paths: ['/Downloads/example.md'] } }))
  await vi.waitFor(() => expect(element.textContent).toContain('请将文件拖到目标根目录或文件夹'))
  expect(imported).not.toHaveBeenCalled()
})

it.each(['tauri.conf.json', 'tauri.macos.conf.json'])('enables native folder drops in the main window of %s', config => {
  const { app } = JSON.parse(readFileSync('src-tauri/' + config, 'utf8'))
  expect(app.windows.find((window: { label: string }) => window.label === 'main')).toMatchObject({ dragDropEnabled: true })
})

it('opens dropped directories as peer roots below existing roots without importing their files', async () => {
  setup('第一版')
  const workspace = { root, entries: [doc] }
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue(workspace)
  const paths = ['/projects/first', '/articles/second']
  vi.mocked(desktopWorkspace.droppedDirectories).mockResolvedValue(paths)
  const opened = vi.spyOn(desktopWorkspace, 'selectRoot').mockImplementation(async dir =>
    ({ ...workspace, folders: paths.slice(0, paths.indexOf(dir) + 1) }))
  const copied = vi.spyOn(desktopWorkspace, 'importFiles')
  const element = mount()
  await vi.waitFor(() => expect(element.querySelector('.workspace-root-toggle')).toBeTruthy())
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => element.querySelector('#workspace-sidebar'))
  const position = new PhysicalPosition(10, 70)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'enter', position, paths } }))
  await vi.waitFor(() => expect(element.querySelector('.workspace-linked-roots + .workspace-root-drop.is-active')).toBeTruthy())
  expect(element.querySelector('.workspace-row.workspace-drop-target')).toBeNull()
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position: new PhysicalPosition(10, 70), paths } }))
  await vi.waitFor(() => expect([...element.querySelectorAll('.workspace-linked-roots > li > .workspace-row')]
    .map(row => row.getAttribute('data-workspace-entry'))).toEqual([root, ...paths]))
  expect(opened.mock.calls.map(([path]) => path)).toEqual(paths)
  expect(copied).not.toHaveBeenCalled()
})

it('highlights the child folder and imports there when dragging off the root drop zone', async () => {
  setup('第一版')
  const child = { path: root + '/photos', name: 'photos', directory: true, markdown: false }
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, entries: [child] })
  vi.mocked(desktopWorkspace.entries).mockImplementation(async (_, folder) => folder === root ? [child] : [])
  const paths = ['/Downloads/album']
  vi.mocked(desktopWorkspace.droppedDirectories).mockResolvedValue(paths)
  const copied = vi.spyOn(desktopWorkspace, 'importFiles').mockResolvedValue({ paths: [child.path + '/album'], failed: 0 })
  const opened = vi.spyOn(desktopWorkspace, 'selectRoot')
  const element = mount()
  const row = await vi.waitFor(() => {
    const row = element.querySelector<HTMLElement>(`[data-workspace-entry="${child.path}"]`)
    expect(row).toBeTruthy()
    return row!
  })
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(element.querySelector('#workspace-sidebar'))
  const position = new PhysicalPosition(10, 70)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'enter', position, paths } }))
  await vi.waitFor(() => expect(element.querySelector('.workspace-root-drop.is-active')).toBeTruthy())
  hit.mockReturnValue(row)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'over', position } }))
  expect(element.querySelector('.workspace-root-drop.is-active')).toBeNull()
  expect(row.classList.contains('workspace-drop-target')).toBe(true)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position, paths } }))
  await vi.waitFor(() => expect(copied).toHaveBeenCalledExactlyOnceWith(root, child.path, paths))
  expect(opened).not.toHaveBeenCalled()
  expect(element.querySelector('.workspace-root-drop')).toBeNull()
})

it('chooses a destination when files are dropped into an empty workspace and then accepts further drops', async () => {
  setup('第一版')
  const desktop = '/Users/writer/Desktop'
  vi.mocked(desktopDir).mockResolvedValueOnce(desktop)
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue(null)
  const dialog = await import('@tauri-apps/plugin-dialog')
  vi.mocked(dialog.open).mockResolvedValueOnce(root)
  vi.spyOn(desktopWorkspace, 'selectRoot').mockResolvedValue({ root, entries: [doc] })
  const importFiles = vi.spyOn(desktopWorkspace, 'importFiles').mockResolvedValue({ paths: [doc.path], failed: 0 })
  const element = mount()
  await vi.waitFor(() => expect(element.querySelector<HTMLButtonElement>('.workspace-add-folder')?.disabled).toBe(false))
  expect(element.querySelector('.workspace-start')?.textContent?.trim()).toBe('')
  expect(element.querySelectorAll('.workspace-start button')).toHaveLength(0)
  expect(element.querySelectorAll('.workspace-title button')).toHaveLength(1)
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => element.querySelector('#workspace-sidebar'))
  const position = new PhysicalPosition(15, 60)
  const gallery = element.appendChild(document.createElement('div'))
  gallery.dataset.galleryPress = ''
  const internal = ['/Downloads/photo.jpg']
  afterUiEvent(() => dragEvent?.({ payload: { type: 'enter', position, paths: internal } }))
  afterUiEvent(() => dragEvent?.({ payload: { type: 'over', position } }))
  expect(element.querySelector('.workspace-drop-target')).toBeNull()
  gallery.remove()
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position, paths: internal } }))
  expect(desktopWorkspace.droppedDirectories).not.toHaveBeenCalled()
  afterUiEvent(() => dragEvent?.({ payload: { type: 'enter', position, paths: [] } }))
  afterUiEvent(() => dragEvent?.({ payload: { type: 'over', position } }))
  expect(element.querySelector('.workspace-drop-target')).toBeNull()
  afterUiEvent(() => dragEvent?.({ payload: { type: 'enter', position, paths: ['/Downloads/doc.md', doc.path] } }))
  afterUiEvent(() => dragEvent?.({ payload: { type: 'over', position } }))
  expect(element.querySelector('.workspace-title')?.classList.contains('workspace-drop-target')).toBe(true)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position, paths: ['/Downloads/doc.md', doc.path] } }))
  await vi.waitFor(() => expect(element.querySelector('.statusbar')?.textContent).toContain('已导入 1 项'))
  expect(importFiles).toHaveBeenNthCalledWith(1, root, root, ['/Downloads/doc.md'])
  expect(element.querySelector('.workspace-title')?.classList.contains('workspace-drop-target')).toBe(false)
  afterUiEvent(() => dragEvent?.({ payload: { type: 'drop', position, paths: ['/Downloads/next.pdf'] } }))
  await vi.waitFor(() => expect(importFiles).toHaveBeenNthCalledWith(2, root, root, ['/Downloads/next.pdf']))
  expect(dialog.open).toHaveBeenCalledTimes(1)
  expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: desktop }))
})

it('previews the current Markdown in the WeChat sidebar and applies a theme across edits', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
    new Response(readFileSync('public' + new URL(String(input), 'http://localhost').pathname, 'utf8')))
  localStorage.setItem('onebox.wechat.theme', 'bauhaus')
  setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  afterUiEvent(() => editor.commands.setHeading({ level: 2 }))
  const button = (name: string) => [...element.querySelectorAll('button')].find(b => b.textContent === name)!
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.markdown-export-trigger')!.click())
  const separator = element.querySelector('.markdown-export-menu > [role="separator"]')
  expect(separator?.previousElementSibling).toBe(button('PDF'))
  expect(separator?.nextElementSibling).toBe(button('公众号'))
  localStorage.setItem('onebox:wechat-width', '576')
  vi.spyOn(element.querySelector('.editor-document-main')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 600))
  afterUiEvent(() => button('公众号').click())
  const paper = () => element.querySelector('.wechat-page')?.shadowRoot?.firstElementChild
  await vi.waitFor(() => expect(paper()?.textContent).toContain('第一版'))
  const app = element.querySelector<HTMLElement>('.app')!
  const documentPane = element.querySelector<HTMLElement>('.editor-document')!
  expect(documentPane.style.getPropertyValue('--wechat-width')).toBe('400px')
  expect(documentPane.style.getPropertyValue('--wechat-main')).toBe('720px')
  expect(documentPane.querySelector('.wechat-drawer .wechat-panel')).toBeTruthy()
  expect(app.classList.contains('side-pinned')).toBe(false)
  expect(element.querySelector('.wechat-panel .panel-divider')).toBeNull()
  localStorage.removeItem('onebox:wechat-width')
  const original = paper()!.innerHTML
  const trigger = element.querySelector<HTMLButtonElement>('.theme-picker-trigger')!
  expect(trigger.textContent).toBe('摸鱼绿')
  afterUiEvent(() => trigger.click())
  const options = [...element.querySelectorAll<HTMLButtonElement>('.theme-picker-menu [role="option"]')]
  expect(options.map(option => option.textContent)).toEqual(['摸鱼绿', '少数派', '石墨极简风', '留白禅意风', '摸鱼票据风', '橄榄手记'])
  afterUiEvent(() => options[1].click())
  expect(trigger.textContent).toBe('少数派')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await vi.waitFor(() => { expect(paper()?.textContent).toContain('第一版'); expect(paper()!.innerHTML).not.toBe(original) })
  const words = () => Number(element.querySelector('.document-word-count')?.textContent?.replace(/\D/gu, ''))
  const before = words()
  afterUiEvent(() => editor.commands.insertContent('新内容'))
  await vi.waitFor(() => expect(paper()?.textContent).toContain('新内容'))
  // The word count reads the editor's count directly, in step with the text.
  expect(words()).toBe(before + 3)
  // Focus left on the page itself (as after a menu closes in WebKit): ⌘Z still undoes the document.
  ;(document.activeElement as HTMLElement | null)?.blur()
  expect(document.activeElement).toBe(document.body)
  const mod = /Mac|iP(hone|[oa]d)/u.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
  afterUiEvent(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true, ...mod })))
  expect(editor.getText()).not.toContain('新内容')
  afterUiEvent(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', shiftKey: true, bubbles: true, cancelable: true, ...mod })))
  expect(editor.getText()).toContain('新内容')
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.wechat-close')!.click())
  await vi.waitFor(() => expect(element.querySelector('.wechat-panel')).toBeNull())
  expect(documentPane.style.getPropertyValue('--wechat-main')).toBe('')
  await vi.waitFor(() => expect(app.classList.contains('side-pinned')).toBe(false))
  localStorage.removeItem('onebox.wechat.theme')
})

function sidebarAction(element: HTMLElement, label: string) {
  return [...element.querySelectorAll<HTMLButtonElement>('.workspace-context-menu [role="menuitem"]')]
    .find(item => item.textContent === label)
}

function noteAction(element: HTMLElement, label: string) {
  afterUiEvent(() => element.querySelector(`[data-workspace-entry="${doc.path}"] .workspace-row-button`)!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  afterUiEvent(() => sidebarAction(element, label)!.click())
}

it('updates the selected note from its context menu and previews and restores a saved version', async () => {
  const { disk } = setup('第一版')
  const element = mount()
  await openDocument(element)
  vi.spyOn(documentUpdates, 'read').mockResolvedValue({ text: '第一版', version: '第一版' })
  vi.spyOn(documentUpdates, 'check').mockResolvedValue({ count: 1, section: '## 新内容', missed: false })
  const write = vi.spyOn(documentUpdates, 'write').mockImplementation(async (_path, expected, change) => {
    expect(expected).toBe(disk.text)
    disk.text = change.action === 'update' ? '更新和第一版' : '第一版'
    return disk.text
  })
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('更新和第一版'))
  expect(write).toHaveBeenCalledWith(doc.path, '第一版', { action: 'update', section: '## 新内容' })
  vi.spyOn(documentUpdates, 'history').mockResolvedValue({ version: disk.text, rows: [{ id: 1, created: Date.now(), restoring: false }] })
  vi.spyOn(documentUpdates, 'preview').mockResolvedValue('第一版')
  noteAction(element, '更新历史')
  await vi.waitFor(() => expect(element.querySelector('.update-history pre')?.textContent).toBe('第一版'))
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.update-history footer button:last-child')!.click())
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('第一版'))
  expect(write).toHaveBeenLastCalledWith(doc.path, '更新和第一版', { action: 'restore', id: 1 })
})

it('allows cancelling a background note check without writing a late result', async () => {
  setup('第一版')
  const element = mount()
  await openDocument(element)
  vi.spyOn(documentUpdates, 'read').mockResolvedValue({ text: '第一版', version: '第一版' })
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof documentUpdates.check>>>()
  const check = vi.spyOn(documentUpdates, 'check').mockReturnValue(delayed.promise)
  const write = vi.spyOn(documentUpdates, 'write')
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
  noteAction(element, '取消 AI 检查更新')
  expect(check.mock.calls[0][2].aborted).toBe(true)
  delayed.resolve({ count: 1, section: '## 新内容', missed: false })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(write).not.toHaveBeenCalled()
})

it('shows a check for updates in the AI sidebar from the prompt to the result, and stops it there', async () => {
  const { disk } = setup('第一版')
  const element = mount()
  await vi.waitFor(() => expect(element.querySelector(`[data-workspace-entry="${doc.path}"]`)).toBeTruthy())
  vi.spyOn(documentUpdates, 'read').mockImplementation(async () => ({ text: disk.text, version: disk.text }))
  vi.spyOn(documentUpdates, 'write').mockImplementation(async () => disk.text = '更新和第一版')
  let answer = Promise.withResolvers<Awaited<ReturnType<typeof documentUpdates.check>>>()
  const check = vi.spyOn(documentUpdates, 'check').mockImplementation(() => answer.promise)
  const sidebar = () => element.querySelector<HTMLElement>('#onebox-ai-sidebar')!
  const messages = () => [...sidebar().querySelectorAll<HTMLElement>('.ai-message')]
  // The note is not open yet. It opens with the sidebar.
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1), 3000)
  expect(element.querySelector('.ProseMirror')?.textContent).toBe('第一版')
  await vi.waitFor(() => expect(sidebar().hasAttribute('inert')).toBe(false), 2000)
  expect(messages()[0].textContent).toContain('最近有没有新进展')
  expect(messages()[1].querySelector('.ai-process-heading')!.textContent).toContain('正在思考')
  const step = check.mock.calls[0][3]!
  afterUiEvent(() => step({ id: 's', kind: 'search', text: 'Mygo release', done: false }))
  await vi.waitFor(() => expect(messages()[1].querySelector('.ai-process-heading')!.textContent).toContain('正在搜索'))
  afterUiEvent(() => { step({ id: 's', kind: 'search', text: 'Mygo release', done: true }); step({ id: 'p', kind: 'page', text: 'https://example.org/notes', done: false }) })
  await vi.waitFor(() => expect([...messages()[1].querySelectorAll('.ai-process li')].map(item => item.textContent)).toEqual([expect.stringContaining('Mygo release'), expect.stringContaining('example.org/notes')]))
  // The same button as for an answer stops it.
  afterUiEvent(() => sidebar().querySelector<HTMLButtonElement>('.ai-send-stop')!.click())
  await vi.waitFor(() => expect(messages()[1].textContent).toContain('已停止'))
  expect(check.mock.calls[0][2].aborted).toBe(true)
  answer = Promise.withResolvers()
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2), 2000)
  answer.reject(new Error('broken'))
  await vi.waitFor(() => expect(messages().at(-1)!.textContent).toContain('检查更新失败'))
  answer = Promise.withResolvers()
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3), 2000)
  answer.resolve({ count: 2, section: '## 新内容', missed: false })
  await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.textContent).toBe('更新和第一版'))
  await vi.waitFor(() => expect(messages().at(-1)!.textContent).toContain('已在文首添加 2 条更新'))
  expect(messages()).toHaveLength(6)
  expect(sidebar().querySelector('.ai-send-stop')).toBeNull()
  // It is begun and taken back from the menu of the note.
  expect([...sidebar().querySelectorAll('.ai-message button')].map(button => button.textContent)).not.toContain('重试')
})

it('rejects a delayed update after manual edits and keeps the edited note', async () => {
  const { disk } = setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  vi.spyOn(documentUpdates, 'read').mockResolvedValue({ text: '第一版', version: '第一版' })
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof documentUpdates.check>>>()
  const check = vi.spyOn(documentUpdates, 'check').mockReturnValue(delayed.promise)
  const write = vi.spyOn(documentUpdates, 'write')
  noteAction(element, 'AI 检查更新')
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
  // The note cannot be typed into meanwhile, but something else can still change it.
  await vi.waitFor(() => expect(element.querySelector('.editor-ai-busy')?.textContent).toContain('正在检查更新'))
  afterUiEvent(() => editor.commands.insertContent('打字'))
  expect(editor.getText()).not.toContain('打字')
  afterUiEvent(() => editor.view.dispatch(editor.state.tr.insertText('我的补充').setMeta('addToHistory', false)))
  delayed.resolve({ count: 1, section: '## 新内容', missed: false })
  await vi.waitFor(() => expect(element.querySelector('.statusbar')?.textContent).toContain('文档已变动'))
  expect(write).not.toHaveBeenCalled()
  expect(disk.text).toContain('我的补充')
})

it('adds the first and subsequent folders from empty sidebar space', async () => {
  setup('第一版')
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue(null)
  const dialog = await import('@tauri-apps/plugin-dialog')
  vi.mocked(dialog.open).mockResolvedValueOnce(root).mockResolvedValueOnce('/studio')
  const select = vi.spyOn(desktopWorkspace, 'selectRoot').mockResolvedValue({ root, entries: [doc] })
  const update = vi.spyOn(desktopWorkspace, 'updateFolder').mockResolvedValue({ root, entries: [doc], folders: ['/studio'] })
  const element = mount()
  for (const selector of ['.workspace-start', '.workspace-tree']) {
    await vi.waitFor(() => {
      expect(element.querySelector(selector)).toBeTruthy()
      expect(element.querySelector<HTMLButtonElement>('.workspace-add-folder')?.disabled).toBe(false)
    })
    expect(element.querySelectorAll('.workspace-title button')).toHaveLength(1)
    afterUiEvent(() => element.querySelector(selector)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    expect(element.querySelectorAll('.workspace-context-menu [role="menuitem"]')).toHaveLength(1)
    afterUiEvent(() => sidebarAction(element, '添加文件夹…')!.click())
  }
  await vi.waitFor(() => expect(element.querySelector('[data-workspace-entry="/studio"]')).toBeTruthy())
  expect(select).toHaveBeenCalledExactlyOnceWith(root)
  expect(update).toHaveBeenCalledExactlyOnceWith(root, '/studio', false)
})

function openRootCheck(element: HTMLElement) {
  afterUiEvent(() => element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${root}"] > .workspace-row-action`)!.click())
  afterUiEvent(() => sidebarAction(element, '附件检查…')!.click())
}

it('checks assets manually after saving and only trashes selected unused files', async () => {
  const { write } = setup('第一版')
  const other = '/notes-extra'
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, folders: [other], entries: [doc] })
  const source = { document: doc.path, href: 'assets/shared.pdf' }
  const unused = root + '/assets/free.pdf'
  const initial = {
    roots: [root, other], documents: 1, issues: [], assets: {
      [unused]: { version: 'free', size: 4096, sources: [] },
      [other + '/assets/other.pdf']: { version: 'other', size: 2048, sources: [] },
      [root + '/assets/shared.pdf']: { version: 'shared', size: 10, sources: [source] },
      [root + '/assets/gone.pdf']: { version: null, size: 0, sources: [{ ...source, href: 'assets/gone.pdf' }] },
    },
  }
  const scan = vi.spyOn(desktopWorkspace, 'checkAssets').mockResolvedValueOnce(initial)
    .mockResolvedValue({ ...initial, assets: {} })
  const trash = vi.spyOn(desktopWorkspace, 'trashUnused').mockResolvedValue({ removed: [unused], error: null })
  const element = mount()
  const editor = await openDocument(element)
  const click = (selector: string) => afterUiEvent(() => element.querySelector<HTMLElement>(selector)!.click())
  editor.view.dispatch(editor.state.tr.insertText('新内容', 1))
  expect(scan).not.toHaveBeenCalled()
  openRootCheck(element)
  // Broken links come first.
  await vi.waitFor(() => expect(element.querySelector('.asset-check-row')?.textContent).toContain('gone.pdf'))
  expect(write).toHaveBeenCalledBefore(scan)
  expect(scan).toHaveBeenCalledTimes(1)
  click('.asset-check-filters button:first-child')
  expect(element.querySelectorAll('.asset-check-row')).toHaveLength(3)
  expect(element.querySelectorAll('.asset-check-row input')).toHaveLength(1)
  click('.asset-check footer input')
  expect(trash).not.toHaveBeenCalled()
  click('.asset-check footer .workspace-trash-confirm')
  await vi.waitFor(() => expect(element.querySelector('.asset-check-notice')?.textContent).toContain('1 个附件'))
  expect(trash).toHaveBeenCalledExactlyOnceWith([root, other], [{ path: unused, version: 'free' }])
  expect(scan).toHaveBeenCalledTimes(2)
  expect(element.querySelector('.asset-check-row')).toBeNull()
})

it('offers the check on every folder and scopes nested assets to the selected linked root', async () => {
  setup('第一版')
  const folder = { path: root + '/assets', directory: true, name: 'assets', markdown: false }
  const linked = '/notes-extra'
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, folders: [linked], entries: [doc, folder] })
  const unused = { version: '1', size: 10, sources: [] }
  vi.spyOn(desktopWorkspace, 'checkAssets').mockResolvedValue({
    roots: [root, linked], documents: 1, issues: ['目录不可用：/notes-extra/offline'], assets: {
      [folder.path + '/a.pdf']: unused,
      [linked + '/assets/b.pdf']: unused,
      [linked + '/other/assets/c.pdf']: unused,
    },
  })
  const element = mount()
  const selector = '[data-workspace-entry="/notes/assets"]'
  await vi.waitFor(() => expect(element.querySelector(selector)).toBeTruthy())
  const rightClick = (path: string) => afterUiEvent(() => element.querySelector(`[data-workspace-entry="${path}"]`)!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
  rightClick(folder.path)
  expect(sidebarAction(element, '新建文件…')).toBeTruthy()
  expect(sidebarAction(element, '附件检查…')).toBeTruthy()
  rightClick(linked)
  afterUiEvent(() => sidebarAction(element, '附件检查…')!.click())
  await vi.waitFor(() => expect(element.querySelectorAll('.asset-check-row')).toHaveLength(2))
  expect(element.querySelector('.asset-check header span')?.textContent).toBe('notes-extra')
  const list = element.querySelector('.asset-check-list')!.textContent
  expect(list).toContain('b.pdf')
  expect(list).toContain('c.pdf')
  expect(list).not.toContain('a.pdf')
  expect(element.querySelector('.asset-check-summary')?.textContent).toContain('扫描不完整')
  expect(element.querySelectorAll('.asset-check input:enabled')).toHaveLength(0)
  expect(element.querySelector('.asset-check .workspace-trash-confirm:disabled')).toBeTruthy()
})

it('relinks a missing asset in its source document while preserving the page fragment', async () => {
  const { write } = setup('第一版')
  const dialog = await import('@tauri-apps/plugin-dialog')
  const { desktopAttachments } = await import('../src/io/tauri')
  const href = 'assets/lost.pdf#page=3'
  vi.mocked(desktopDocuments.open).mockResolvedValue({
    id: 2, total: 1, readonly: false, version: '第一版',
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '报告', marks: [{ type: 'link', attrs: { href } }] }] }],
  })
  const scan = vi.spyOn(desktopWorkspace, 'checkAssets').mockResolvedValue({
    roots: [root], documents: 1, issues: [], assets: {
      [root + '/assets/lost.pdf']: { version: null, size: 0, sources: [{ document: doc.path, href }] },
    },
  })
  vi.mocked(dialog.open).mockResolvedValue('/local/report.pdf')
  vi.spyOn(desktopAttachments, 'import').mockResolvedValue({ name: 'report.pdf', href: 'assets/new.pdf', image: false })
  const element = mount()
  await vi.waitFor(() => expect(element.querySelector('.workspace-root-toggle')).toBeTruthy())
  const click = (selector: string) => afterUiEvent(() => element.querySelector<HTMLElement>(selector)!.click())
  openRootCheck(element)
  await vi.waitFor(() => expect(element.querySelector('.asset-check-row details')?.textContent).toContain('重新关联'))
  expect(element.querySelector('.asset-check-filters [aria-pressed=true]')?.textContent).toContain('失效引用')
  click('.asset-check-row details button + button')
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith(doc.path, expect.stringContaining('assets/new.pdf#page=3'), '第一版'))
  expect(scan).toHaveBeenCalledTimes(2)
})

it('hides every way into Research while it is switched off', async () => {
  research.enabled = false
  setup('第一版')
  const element = mount()
  await openDocument(element)
  expect(element.querySelector('.daily-news-toggle')).toBeTruthy()
  expect(element.querySelector('.source-search-toggle')).toBeNull()
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.daily-news-toggle')!.click())
  await vi.waitFor(() => expect(element.querySelector('.daily-news')).toBeTruthy())
  expect(element.querySelector('.source-research, .daily-explore')).toBeNull()
})

it('neither shows nor fetches the daily news while it is switched off, and keeps the subscriptions', async () => {
  dailyNews.enabled = false
  const { newsFeed } = await import('../src/io/dailyNews')
  const load = vi.spyOn(newsFeed, 'load')
  setup('第一版')
  const element = mount()
  await openDocument(element)
  expect([...element.querySelectorAll('.daily-news-toggle')].map(button => button.textContent)).toEqual(['订阅'])
  expect(load).not.toHaveBeenCalled()
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.reader-toggle')!.click())
  await vi.waitFor(() => expect(element.querySelector('.reader')).toBeTruthy())
})

it('enables Research after Chinese input and searches only the selected platforms', async () => {
  const { siteSearch } = await import('../src/io/siteSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const engine = await import('../src/io/research')
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mac OS X')
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [], more: false })
  vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const official = vi.spyOn(engine, 'searchOfficial').mockResolvedValue(undefined)
  const check = vi.spyOn(siteSearch, 'check').mockResolvedValue(undefined)
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'poll').mockResolvedValueOnce('{"status":"connected"}').mockResolvedValue('{"status":"empty"}')
  setup('第一版')
  const element = mount()
  await openDocument(element)
  const click = (button: HTMLButtonElement) => afterUiEvent(() => button.click())
  try {
    click(element.querySelector<HTMLButtonElement>('.source-search-toggle')!)
    const input = element.querySelector<HTMLInputElement>('.source-field input')!
    const submit = element.querySelector<HTMLButtonElement>('.source-field button')!
    const [x, zhihu] = element.querySelectorAll<HTMLButtonElement>('.source-tabs button')
    expect(document.activeElement).toBe(input)
    expect(submit.disabled).toBe(true)
    const keyword = '上海清退网约车'
    input.value = keyword
    afterUiEvent(() => input.dispatchEvent(new InputEvent('input', { bubbles: true, data: keyword })))
    expect(submit.disabled).toBe(false)
    click(zhihu)
    expect(zhihu.getAttribute('aria-pressed')).toBe('false')
    click(x)
    expect(x.getAttribute('aria-pressed')).toBe('false')
    expect(submit.disabled).toBe(true)
    click(zhihu)
    expect(zhihu.getAttribute('aria-pressed')).toBe('true')
    click(submit)
    await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith('zhihu', keyword, undefined))
    expect(check).toHaveBeenCalledExactlyOnceWith('zhihu')
    expect(official).not.toHaveBeenCalled()
    expect(sourceStore.load).toHaveBeenCalledWith({ query: keyword, sites: ['zhihu'] }, 0)
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('keeps research alive while editing, announces completion and opens the exact result', async () => {
  const { ai } = await import('../src/io/ai')
  const engine = await import('../src/io/research')
  const { newsArchive, newsKey } = await import('../src/io/newsArchive')
  const { newsSlot } = await import('../src/core/dailyNews')
  const fetched = Date.now()
  const slot = newsSlot(fetched)
  localStorage.removeItem(newsKey + '.read')
  vi.spyOn(newsArchive, 'open').mockResolvedValue({ slots: [slot], recent: [{
    slot, fetched, missing: [], candidates: { x: 1 }, stories: [{
      heat: 3, update: false, digest: null,
      listings: [{ feed: 'x', title: 'Daily topic', summary: 'Brief', rank: 1, url: 'https://x.com/alice/status/456' }],
    }],
  }] })
  const account = 'background@test'
  vi.spyOn(ai, 'account').mockResolvedValue({ email: account, plan: 'test' })
  vi.spyOn(ai, 'events').mockResolvedValue(() => {})
  const pending = Promise.withResolvers<void>()
  const run = vi.spyOn(engine, 'searchOfficial').mockImplementation(async (_, __, publish) => {
    await pending.promise
    publish({ url: 'https://example.org/product', text: 'Original result', title: 'Rattle' })
  })
  const analyze = vi.spyOn(engine, 'research')
  const { sourceStore } = await import('../src/io/sourceStore')
  const load = vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [], more: false })
  vi.spyOn(sourceStore, 'save').mockImplementation(async (_, items) => {
    load.mockResolvedValue({ items, more: false })
  })
  setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  const click = (selector: string) => afterUiEvent(() => element.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    await vi.waitFor(() => expect(element.querySelector('.window-bar .daily-news-toggle .news-unread')).toBeTruthy())
    click('.source-search-toggle')
    expect(element.querySelector('.daily-news-toggle .news-unread')).toBeTruthy()
    expect(element.querySelector('.source-search-toggle .news-unread')).toBeNull()
    const input = element.querySelector<HTMLInputElement>('.source-field input')!
    input.value = 'Rattle'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(element.querySelector('.research-new')).toBeNull()
    click('.sources-heading button')
    expect(element.querySelector('.source-research[hidden]')).not.toBeNull()
    expect(element.querySelector('.research-dot')?.getAttribute('data-state')).toBe('running')
    click('.source-search-toggle')
    expect(element.querySelector('.source-field input')).toBe(input)
    expect(input.value).toBe('')
    expect(element.querySelector('.source-notice')).toBeNull()
    expect(element.querySelector('.source-repeat')?.textContent).toBe('Rattle')
    click('.source-repeat')
    expect(input.value).toBe('Rattle')
    expect(load).toHaveBeenCalledOnce()
    click('.sources-heading button')
    click('.source-search-toggle')
    expect(input.value).toBe('')
    click('.sources-heading button')
    const dialog = await import('@tauri-apps/plugin-dialog')
    vi.mocked(dialog.message).mockResolvedValueOnce('最小化并继续研究')
    const preventDefault = vi.fn()
    await requestClose({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(minimize).toHaveBeenCalledOnce()
    editor.view.focus()
    editor.commands.insertContent('后台编辑')
    expect(run.mock.calls[0][1].aborted).toBe(false)
    pending.resolve()
    await vi.waitFor(() => expect(element.querySelector('.research-notice')?.textContent).toContain('搜索完成'))
    expect(document.activeElement).toBe(editor.view.dom)
    expect(editor.getText()).toContain('后台编辑')
    expect(element.querySelector('.source-search-toggle .research-dot')?.getAttribute('data-state')).toBe('ready')
    expect(element.querySelector('.source-search-toggle .research-dot svg path')).not.toBeNull()
    click('.daily-news-toggle')
    expect(element.querySelector('.daily-news-toggle .news-unread')).toBeNull()
    expect(element.querySelector('.daily-news .daily-story')?.textContent).toContain('Daily topic')
    expect(element.querySelector('.source-search-toggle .research-dot')?.getAttribute('data-state')).toBe('ready')
    click('.daily-news-toggle')
    click('.research-notice button')
    expect(element.querySelector('.source-prose')?.textContent).toContain('Original result')
    expect(analyze).not.toHaveBeenCalled()
    expect(element.querySelector('.research-notice')).toBeNull()
    expect(element.querySelector('.source-search-toggle .research-dot')).toBeNull()
    click('.sources-heading button')
    click('.source-search-toggle')
    expect(input.value).toBe('')
    expect(element.querySelector('.source-results')).toBeNull()
    expect(load).toHaveBeenCalledOnce()
    click('.source-repeat')
    await vi.waitFor(() => expect(element.querySelector('.source-prose')?.textContent).toContain('Original result'))
    const prose = element.querySelector('.source-prose')
    expect(element.querySelector('.source-field input')).toBe(input)
    expect(run).toHaveBeenCalledOnce()
    click('.source-field button')
    click('.sources-heading button')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(element.querySelector('.research-dot')?.getAttribute('data-state')).toBe('ready'))
    expect(element.querySelector('.research-notice')).toBeNull()
    expect(element.querySelector('.source-prose')).toBe(prose)
  } finally {
    localStorage.removeItem('onebox.sourceSearch.recent')
    localStorage.removeItem(newsKey + '.read')
  }
})

it('clips from the toolbar or selection menu into the Inbox note without losing manual edits', async () => {
  const engine = await import('../src/io/research')
  const notes = await import('../src/core/sourceNotes')
  const { sourceStore } = await import('../src/io/sourceStore')
  const note = '/Inbox/2026-12-21_Rattle.md'
  const prepare = vi.spyOn(notes, 'prepareSourceNote').mockResolvedValue(note)
  const images = vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([{ name: 'figure', href: 'assets/figure.jpg', image: true }])
  const videos = vi.spyOn(desktopAttachments, 'downloadVideo').mockResolvedValue({ name: 'clip', href: 'assets/clip.mp4', poster: 'assets/poster.jpg' })
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [], more: false })
  vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  vi.spyOn(engine, 'searchOfficial').mockImplementation(async (_, __, publish) => {
    publish({ title: 'Original', text: 'Before this passage then another after', url: 'https://example.org/original', media: [
      { kind: 'image', url: 'https://example.org/figure.jpg' },
      { kind: 'video', url: 'https://example.org/clip.mp4' },
      { kind: 'image', url: 'https://example.org/other.jpg' },
    ] })
  })
  const { write, disk } = setup('第一版')
  vi.mocked(desktopWorkspace.restoreRoot).mockResolvedValue({ root, folders: ['/Inbox'], entries: [doc] })
  const element = mount()
  const editor = await openDocument(element)
  const click = (selector: string) => afterUiEvent(() => element.querySelector<HTMLElement>(selector)!.click())
  try {
    click('.source-search-toggle')
    expect(element.querySelector('.research-divider')).toBeNull()
    const input = element.querySelector<HTMLInputElement>('.source-field input')!
    input.value = 'Rattle'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    click('.source-field button')
    await vi.waitFor(() => expect(element.querySelector('.source-prose p')).toBeTruthy())
    expect(prepare).not.toHaveBeenCalled()
    const toolbar = '.source-commands .source-insert'
    const menu = '.source-context-menu'
    const contextMenu = () => afterUiEvent(() => element.querySelector('.source-prose p')!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 215, clientY: 110 })))
    expect(element.querySelector(toolbar)?.textContent).toBe('插入 MD')
    expect(element.querySelector('.source-commands .source-mark')).toBeNull()
    expect(contextMenu()).toBe(true)
    expect(element.querySelector(menu)).toBeNull()
    const clip = async (text: string, rightClick: boolean) => {
      const node = element.querySelector('.source-prose p')!.firstChild!
      const pos = node.textContent!.indexOf(text)
      const range = document.createRange()
      range.setStart(node, pos)
      range.setEnd(node, pos + text.length)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      afterUiEvent(() => element.querySelector('.source-prose')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
      expect(element.querySelector('.source-clip, .source-context-menu')).toBeNull()
      if (rightClick) {
        const highlights = new Map<string, { range: Range }>()
        vi.stubGlobal('CSS', { highlights })
        vi.stubGlobal('Highlight', class { constructor(public range: Range) {} })
        try {
          const press = (button: number, ctrlKey = false) => afterUiEvent(() => element.querySelector('.source-prose p')!.dispatchEvent(
            new PointerEvent('pointerdown', { button, ctrlKey, bubbles: true, cancelable: true, clientX: 215, clientY: 110 })))
          expect(press(0)).toBe(true)
          expect(press(2)).toBe(false)
          // WebKit can select just the word under the pointer on right-click.
          const word = range.cloneRange()
          word.setEnd(node, pos + 4)
          selection.removeAllRanges()
          selection.addRange(word)
          expect(contextMenu()).toBe(false)
          expect(element.querySelector('[data-clip-highlight] .source-prose')).toBeTruthy()
          expect(highlights.get('onebox-source-clip')?.range.toString()).toBe(text)
          afterUiEvent(() => element.querySelector(menu + ' button')!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
          expect(selection.toString()).toBe(text)
          expect(highlights.has('onebox-source-clip')).toBe(false)
          expect(element.querySelector('[data-clip-highlight]')).toBeNull()
          expect(press(0, true)).toBe(false)
          expect([...element.querySelectorAll(menu + ' [role=menuitem]')].map(node => node.textContent)).toEqual(['插入 MD'])
          selection.removeAllRanges()
          click(menu + ' [role=menuitem]')
          expect(element.querySelector(menu)).toBeNull()
          expect(highlights.has('onebox-source-clip')).toBe(false)
          expect(element.querySelector('[data-clip-highlight]')).toBeNull()
        } finally { vi.unstubAllGlobals() }
      } else {
        click(toolbar)
      }
      await vi.waitFor(() => expect(disk.text).toContain(text))
    }
    expect(images).not.toHaveBeenCalled()
    expect(videos).not.toHaveBeenCalled()
    images.mockRejectedValueOnce(new Error('HTTP 403'))
    await clip('this passage', true)
    expect(element.querySelector('.source-save-status')?.textContent).toContain('部分附件下载失败')
    expect(images.mock.calls[0].slice(0, 2)).toEqual([note, 'https://example.org/figure.jpg'])
    expect(videos.mock.calls[0].slice(0, 2)).toEqual([note, 'https://example.org/clip.mp4'])
    for (const path of ['assets/clip.mp4', 'assets/poster.jpg', 'assets/figure.jpg']) expect(disk.text).toContain(path)
    expect(disk.text).not.toContain('https://example.org/clip.mp4')
    expect(prepare).toHaveBeenCalledWith('Rattle', '/Inbox')
    expect(element.querySelector('.editor-search-split .source-results')).toBeTruthy()
    expect(element.querySelector('.editor-current-content')?.hasAttribute('inert')).toBe(false)
    const split = element.querySelector<HTMLElement>('.editor-search-split')!
    const pane = split.querySelector<HTMLElement>('.editor-current-content')!
    const divider = split.querySelector<HTMLElement>('.research-divider [role=separator]')!
    vi.spyOn(split, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 600))
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(650, 0, 350, 600))
    divider.setPointerCapture = () => {}
    divider.hasPointerCapture = () => false
    const pointer = (type: string, clientX: number) => afterUiEvent(() => divider.dispatchEvent(
      new PointerEvent(type, { pointerId: 1, button: 0, buttons: 1, clientX, bubbles: true, cancelable: true })))
    pointer('pointerdown', 650)
    pointer('pointermove', 550)
    expect(pane.style.getPropertyValue('--note-share')).toBe('45%')
    pointer('pointermove', 700)
    pointer('pointerup', 700)
    expect(pane.style.getPropertyValue('--note-share')).toBe('30%')
    expect(localStorage.getItem('onebox:research-note-share')).toBe('0.3')
    expect(disk.text).toContain('https://example.org/original')
    expect(disk.text).not.toContain('Before')
    editor.commands.insertContent('手写笔记')
    images.mockResolvedValue([{ name: 'retry', href: 'assets/retry.jpg', image: true }])
    await clip('another', false)
    expect(videos).toHaveBeenCalledTimes(1)
    expect(images).toHaveBeenCalledTimes(3)
    expect(images.mock.calls[2][1]).toBe('https://example.org/figure.jpg')
    expect(disk.text).toContain('assets/retry.jpg')
    expect(disk.text.split('assets/clip.mp4')).toHaveLength(2)
    expect(disk.text).toContain('手写笔记')
    expect(disk.text).toContain('this passage')
    expect(disk.text).not.toContain('after')
    click(toolbar)
    await vi.waitFor(() => expect(disk.text).toContain('Before this passage then another after'))
    expect(videos).toHaveBeenCalledTimes(1)
    expect(images).toHaveBeenCalledTimes(3)
    expect(write.mock.calls.every(call => call[0] === note)).toBe(true)
    expect(element.querySelector('.source-prose p')).toBeTruthy()
    expect(disk.text.match(/^## /gm)).toHaveLength(1)
    expect(disk.text.match(/passage/g)).toHaveLength(1)
    expect(disk.text).toContain('手写笔记')
    afterUiEvent(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true })))
    const find = pane.querySelector<HTMLInputElement>('.md-find input')!
    expect(find).toBeTruthy()
    find.value = 'passage'
    afterUiEvent(() => find.dispatchEvent(new InputEvent('input', { bubbles: true })))
    expect(pane.querySelector('.md-find span')?.textContent).toBe('1 / 1')
    afterUiEvent(() => find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(pane.querySelector('.md-find span')?.textContent).toBe('1 / 1')
    afterUiEvent(() => find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(pane.querySelector('.md-find')).toBeNull()
    expect(pane.querySelector('.md-hit')).toBeNull()
    expect(element.querySelector('.editor-search-split')).toBeTruthy()
  } finally {
    localStorage.removeItem('onebox.sourceSearch.recent')
    localStorage.removeItem('onebox:research-note-share')
  }
})

it('pastes a video with merged captions as a file of its own, keeping its size', async () => {
  setup('第一版')
  vi.spyOn(desktopAttachments, 'clipboardStamp').mockResolvedValue(9)
  const local = vi.spyOn(desktopAttachments, 'localVideo').mockResolvedValue({ href: 'assets/burned.mp4', name: 'x', poster: null })
  const editor = await openDocument(mount())
  // Even in the same folder, the merged file is imported rather than the original linked again.
  rememberMedia({ kind: 'video', document: doc.path, href: 'assets/a.mp4', file: '/cache/k/a-subtitled.mp4', stamp: 9,
    node: videoParagraph({ href: 'assets/a.mp4', name: '标题', widthPercent: 60 }) })
  const data = new DataTransfer()
  data.items.add(new File([''], 'a-subtitled.mp4', { type: 'video/mp4' }))
  editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(JSON.stringify(editor.getJSON())).toContain('assets/burned.mp4'))
  expect(local.mock.calls[0].slice(0, 2)).toEqual([doc.path, '/cache/k/a-subtitled.mp4'])
  expect(JSON.stringify(editor.getJSON())).toContain('width=60')
  expect(JSON.stringify(editor.getJSON())).not.toContain('assets/a.mp4')
  rememberMedia()
})

it('keeps the reading width when the AI sidebar is narrowed repeatedly', async () => {
  setup('第一版')
  const element = mount()
  await openDocument(element)
  const toggle = () => afterUiEvent(() => element.querySelector<HTMLButtonElement>('.ai-toggle')!.click())
  const pane = element.querySelector<HTMLElement>('.editor-document')!
  const main = pane.querySelector('.editor-document-main')!
  const sidebar = pane.querySelector('#onebox-ai-sidebar')!
  const original = localStorage.getItem('onebox:document-width')
  const previous = localStorage.getItem('onebox:ai-sidebar-width')
  try {
    toggle()
    await vi.waitFor(() => expect(sidebar.querySelector('.panel-divider')).toBeTruthy(), 2000)
    const divider = sidebar.querySelector<HTMLElement>('.panel-divider')!
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1100, 600))
    const body = vi.spyOn(main, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 700, 600))
    const panel = vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue(new DOMRect(700, 0, 400, 600))
    divider.setPointerCapture = () => {}
    divider.hasPointerCapture = () => false
    const pointer = (type: string, clientX: number) => afterUiEvent(() => divider.dispatchEvent(
      new PointerEvent(type, { pointerId: 1, button: 0, buttons: 1, clientX, bubbles: true, cancelable: true })))
    pointer('pointerdown', 700)
    pointer('pointermove', 760)
    pointer('pointerup', 760)
    expect(pane.style.getPropertyValue('--ai-document-limit')).toBe('700px')
    expect(localStorage.getItem('onebox:ai-sidebar-width')).toBe('340')
    body.mockReturnValue(new DOMRect(0, 0, 760, 600))
    panel.mockReturnValue(new DOMRect(760, 0, 340, 600))
    afterUiEvent(() => divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(pane.style.getPropertyValue('--ai-document-limit')).toBe('700px')
    expect(localStorage.getItem('onebox:ai-sidebar-width')).toBe('324')
    expect(localStorage.getItem('onebox:document-width')).toBe(original)
    toggle()
    await vi.waitFor(() => expect(pane.style.getPropertyValue('--ai-document-limit')).toBe(''))
  } finally {
    if (previous === null) localStorage.removeItem('onebox:ai-sidebar-width')
    else localStorage.setItem('onebox:ai-sidebar-width', previous)
  }
})

it('opens and closes the AI sidebar of an empty document even if the window never answers', async () => {
  setup('')
  vi.mocked(desktopDocuments.open).mockResolvedValue({ id: 1, total: 1, readonly: false, version: '', blocks: [{ type: 'paragraph' }] })
  isFullscreen.mockImplementation(() => new Promise(() => {}))
  try {
    const element = mount()
    const row = await vi.waitFor(() => {
      const found = element.querySelector<HTMLButtonElement>(`[data-workspace-entry="${doc.path}"] .workspace-row-button`)
      expect(found).toBeTruthy()
      return found!
    })
    afterUiEvent(() => row.click())
    await vi.waitFor(() => expect(element.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true'))
    const sidebar = () => element.querySelector('#onebox-ai-sidebar')!
    expect(sidebar().hasAttribute('inert')).toBe(true)
    afterUiEvent(() => element.querySelector('.ProseMirror p')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const send = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role=option]')].find(el => el.textContent?.includes('发送到 AI 侧栏'))!
    afterUiEvent(() => send.click())
    await vi.waitFor(() => expect(sidebar().hasAttribute('inert')).toBe(false), 2000)
    expect(sidebar().querySelector('.ai-reference')).toBeNull()
    const toggle = () => afterUiEvent(() => element.querySelector<HTMLButtonElement>('.ai-toggle')!.click())
    toggle()
    await vi.waitFor(() => expect(sidebar().hasAttribute('inert')).toBe(true), 2000)
  } finally { isFullscreen.mockImplementation(async () => true) }
})

it('opens the AI sidebar from the menu like its button, and takes only a selection along', async () => {
  setup('第一版')
  const element = mount()
  const editor = await openDocument(element)
  const send = () => {
    afterUiEvent(() => element.querySelector('.ProseMirror p')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    afterUiEvent(() => [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role=option]')].find(el => el.textContent?.includes('发送到 AI 侧栏'))!.click())
  }
  send()
  await vi.waitFor(() => expect(element.querySelector('#onebox-ai-sidebar')!.hasAttribute('inert')).toBe(false), 2000)
  expect(element.querySelector('.ai-reference')).toBeNull()
  // With the sidebar open already, a selection is quoted just the same.
  editor.commands.setTextSelection({ from: 1, to: 3 })
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
  send()
  await vi.waitFor(() => expect(element.querySelector('.ai-reference span')?.textContent).toBe('第一'))
  // Opening it once more without a selection keeps what was quoted.
  editor.commands.setTextSelection(4)
  editor.view.focus()
  send()
  expect(document.activeElement).toBe(element.querySelector('.ai-compose textarea'))
  expect(element.querySelector('.ai-reference span')?.textContent).toBe('第一')
  // The system window can be slow to respond. A send during close must reopen the sidebar.
  let release!: (value: boolean) => void
  isFullscreen.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve }))
  afterUiEvent(() => element.querySelector<HTMLButtonElement>('.ai-toggle')!.click())
  await vi.waitFor(() => expect(release).toBeDefined())
  editor.commands.setTextSelection({ from: 2, to: 4 })
  send()
  const beforeReopen = isFullscreen.mock.calls.length
  release(true)
  await vi.waitFor(() => {
    expect(isFullscreen.mock.calls.length).toBeGreaterThan(beforeReopen)
    expect(element.querySelector('#onebox-ai-sidebar')!.hasAttribute('inert')).toBe(false)
    expect(element.querySelector('.ai-reference span')?.textContent).toBe('一版')
    expect(document.activeElement).toBe(element.querySelector('.ai-compose textarea'))
  })
})
