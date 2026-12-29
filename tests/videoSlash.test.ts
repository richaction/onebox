import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import EditorShell from '../src/ui/EditorShell'
import { afterUiEvent } from './uiEvents'
import { slashTrigger } from '../src/core/blockCommands'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { serializeMarkdown } from '../src/core/markdown'
import { desktopAttachments } from '../src/io/tauri'
import { mediaInsertion } from '../src/ui/mediaInsertion'

const pick = vi.hoisted(() => ({ file: '/movies/clip.mkv' as string | string[] | null }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => pick.file, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks() })

function openVideoPicker() {
  const mount = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '正文', onUpdate() {} })
  const controller = mediaInsertion('video', handle.editor, () => '/vault/doc.md', document.createElement('div'))
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove() }
  controller.begin('end', 'https://x.com/example/status/42/video/1')
  return document.querySelector<HTMLDialogElement>('dialog.video-picker[open]')!
}

it('retries a transient video cover failure once and allows a preview-only retry', async () => {
  const cover = vi.spyOn(desktopAttachments, 'videoCover').mockRejectedValue('服务器返回 HTTP 502')
  const download = vi.spyOn(desktopAttachments, 'downloadVideo')
  const picker = openVideoPicker()
  expect(picker.querySelector('.ob-dialog-description')).toBeNull()
  const hint = picker.querySelector('.ob-field-hint')!
  expect(hint.textContent).toBe('')
  await vi.waitFor(() => expect(hint.textContent).toContain('封面解析失败 · HTTP 502'), { timeout: 2000 })
  expect(cover).toHaveBeenCalledTimes(2)
  expect(picker.querySelector('.image-picker-preview')!.childElementCount).toBe(0)
  expect(picker.querySelector<HTMLButtonElement>('.media-link-original')!.hidden).toBe(false)
  cover.mockResolvedValue(null)
  hint.querySelector('button')!.click()
  await vi.waitFor(() => expect(hint.textContent).toContain('该视频没有可用封面'))
  expect(cover).toHaveBeenCalledTimes(3)
  expect(download).not.toHaveBeenCalled()
})

it('distinguishes a cover download denial from a display failure and clears stale errors', async () => {
  const cover = vi.spyOn(desktopAttachments, 'videoCover').mockResolvedValue('https://pbs.twimg.com/cover.jpg')
  vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  vi.spyOn(desktopAttachments, 'stagedUrl').mockReturnValue('asset://cover.jpg')
  vi.spyOn(desktopAttachments, 'stageImages')
    .mockImplementationOnce(async (_url, _id, _all, emit) => {
      emit({ type: 'failed', index: 0, error: '服务器返回 HTTP 403' })
      return 1
    }).mockImplementationOnce(async (_url, _id, _all, emit) => {
      emit({ type: 'item', index: 0, path: '/tmp/cover.jpg', bytes: 100 })
      return 1
    })
  const picker = openVideoPicker()
  const hint = picker.querySelector('.ob-field-hint')!
  await vi.waitFor(() => expect(hint.textContent).toContain('封面下载失败 · HTTP 403'))
  expect(cover).toHaveBeenCalledTimes(1)
  hint.querySelector('button')!.click()
  await vi.waitFor(() => expect(picker.querySelector('.image-picker-preview img')).toBeTruthy())
  picker.querySelector('.image-picker-preview img')!.dispatchEvent(new Event('error'))
  expect(hint.textContent).toContain('封面显示失败')
  const input = picker.querySelector('input')!
  input.value = 'https://example.org/clip.mp4'
  input.dispatchEvent(new Event('input'))
  expect(hint.textContent).toBe('')
})

it.each([
  ['an empty line', '前文\n\n/视频', '前文\n\n[样片](assets/file.mp4 "onebox-video")'],
  ['the end of a sentence', '前文 /视频', '前文\n\n[样片](assets/file.mp4 "onebox-video")'],
])('replaces the slash command with the video on %s', async (_case, markdown, expected) => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: mount, scrollRoot: mount, markdown, onUpdate() {} })
  const { editor } = handle
  const controller = mediaInsertion('video', editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  let resolve!: (asset: { href: string; name: string }) => void
  const download = vi.spyOn(desktopAttachments, 'downloadVideo').mockImplementation(() => new Promise(done => { resolve = done }))
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)

  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
  const trigger = slashTrigger(editor.state)!
  expect(trigger).toBeTruthy()
  expect(controller.begin(trigger, 'https://example.org/video.mp4')).toBe(true)
  const picker = document.querySelector<HTMLDialogElement>('dialog.video-picker[open]')!
  expect(picker.querySelector('input')!.value).toBe('https://example.org/video.mp4')
  expect(download).not.toHaveBeenCalled()
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(picker.querySelector('.preview-spinner')).toBeTruthy()
  resolve({ href: 'assets/file.mp4', name: '样片' })
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('onebox-video'))
  expect(serializeMarkdown(editor.state.doc).trim()).toBe(expected)
})

it.each([
  ['/视频', 'video'],
  ['/图片', 'image'],
])('removes the typed %s command as soon as it is chosen', async (command, kind) => {
  const host = document.body.appendChild(document.createElement('div'))
  let mounted!: EditorHandle
  const onInsertAttachment = vi.fn()
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '前文 ', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onInsertAttachment,
    resolveVideo: async (href: string) => href, imageContext: () => '/vault/doc.md',
  }), host)
  cleanup = () => {
    dispose()
    host.remove()
    document.querySelectorAll('dialog.video-picker').forEach((dialog) => dialog.remove())
  }
  const { view } = mounted.editor
  view.focus()
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
  afterUiEvent(() => view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)).insertText(' ')))
  const end = view.state.selection.from
  afterUiEvent(() => view.someProp('handleTextInput', (input) => input(view, end, end, '/', () => view.state.tr.insertText('/'))))
  afterUiEvent(() => view.dispatch(view.state.tr.insertText(command.slice(1))))
  expect(view.state.doc.textContent.endsWith(command)).toBe(true)
  expect(document.querySelector('.block-menu-section')?.textContent).toBe('筛选结果')
  afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))

  expect(mounted.toMarkdown().trim()).toBe('前文')
  expect(document.querySelector('dialog.' + kind + '-picker')).not.toBeNull()
})

it('orders inserts and opens nested commands on mouse hover', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onInsertAttachment: vi.fn(),
    resolveVideo: async (href: string) => href, imageContext: () => '/vault/doc.md',
  }), host)
  cleanup = () => { dispose(); host.remove() }
  const { view } = mounted.editor
  view.focus()
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
  afterUiEvent(() => view.someProp('handleTextInput', (input) => input(view, 1, 1, '/', () => view.state.tr.insertText('/'))))
  const rows = (selector: string) => [...document.querySelectorAll<HTMLButtonElement>(selector)]
  const labels = (buttons: HTMLButtonElement[]) => buttons.map(row => row.querySelector('.block-menu-icon + span')?.textContent)
  const hover = (row: HTMLElement, pointerType = 'mouse') => afterUiEvent(() =>
    row.dispatchEvent(new PointerEvent('pointerenter', { pointerType })))
  // The everyday inserts lead the menu as one entry with a submenu, without a section heading.
  const groups = rows('[role="group"]').map(group => group.getAttribute('aria-label'))
  expect(groups[0]).toBe('插入')
  const insert = rows('[role="group"][aria-label="插入"] [role="option"]')
  expect(labels(insert)).toEqual(['插入'])
  expect(document.querySelector('[role="group"][aria-label="插入"] .block-menu-section')).toBeNull()
  hover(insert[0])
  expect(insert[0].getAttribute('aria-expanded')).toBe('true')
  expect(labels(rows('[role="listbox"][aria-label="插入"] [role="option"]'))).toEqual(['图片', '视频', '表格', '超链', '文章'])
  const blocks = rows('[role="group"][aria-label="转换区块"] [role="option"]')
  expect(labels(blocks)).toEqual(['正文', '一级标题', '二级标题', '三级标题', '四级标题', '列表', '引用', '代码块', '分割线'])
  const others = rows('[role="group"][aria-label="图表、公式与附件"] [role="option"]')
  expect(labels(others)).toEqual(['Mermaid 图', 'ECharts 图表', '公式', '附件'])
  const list = blocks[5]
  hover(list, 'touch')
  expect(list.getAttribute('aria-expanded')).toBe('false')
  hover(list)
  expect(list.getAttribute('aria-expanded')).toBe('true')
  afterUiEvent(() => list.click())
  expect(list.getAttribute('aria-expanded')).toBe('true')
  const chart = rows('[aria-haspopup="listbox"]').find(row => row.textContent?.includes('ECharts'))!
  hover(chart)
  expect(chart.getAttribute('aria-expanded')).toBe('true')
  hover(blocks[0])
  await vi.waitFor(() => expect(chart.getAttribute('aria-expanded')).toBe('false'))
  // Menu aim: rows span x 0–220 and the submenu opens to the right at x 226–446.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('block-menu-submenu') ? new DOMRect(226, 0, 220, 300) : new DOMRect()
  })
  const popup = document.querySelector<HTMLElement>('.block-menu-popup')!
  // Browsers fire the boundary event for a new row before the move at the same point.
  const at = (x: number, y: number, row?: HTMLElement) => afterUiEvent(() => {
    row?.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse', clientX: x, clientY: y }))
    popup.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', clientX: x, clientY: y, bubbles: true }))
  })
  at(120, 100, list)
  expect(list.getAttribute('aria-expanded')).toBe('true')
  // Moving straight down to the next row switches at once, without a delay.
  at(120, 140, blocks[6])
  expect(list.getAttribute('aria-expanded')).toBe('false')
  expect(blocks[6].getAttribute('aria-selected')).toBe('true')
  at(120, 100, list)
  expect(list.getAttribute('aria-expanded')).toBe('true')
  const lists = rows('[role="listbox"][aria-label="列表"] [role="option"]')
  expect(labels(lists)).toEqual(['无序列表', '有序列表', '任务列表'])
  // Crossing a neighbouring row diagonally toward the submenu keeps it open.
  at(160, 120, blocks[3])
  expect(list.getAttribute('aria-expanded')).toBe('true')
  afterUiEvent(() => blocks[3].dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })))
  hover(lists[1])
  expect(lists[1].getAttribute('aria-selected')).toBe('true')
  afterUiEvent(() => lists[1].click())
  expect(mounted.editor.isActive('orderedList')).toBe(true)
})

it('replaces the slash command with a local video picked from the dialog', async () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: mount, scrollRoot: mount, markdown: '前文\n\n/视频', onUpdate() {} })
  const { editor } = handle
  const controller = mediaInsertion('video', editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const local = vi.spyOn(desktopAttachments, 'localVideo').mockResolvedValue({ href: 'assets/clip.mp4', name: 'clip.mkv' })

  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
  expect(controller.begin(slashTrigger(editor.state)!)).toBe(true)
  const button = document.querySelector<HTMLButtonElement>('dialog.video-picker button[aria-label="选择本地文件…"]')!
  button.click()
  const picker = document.querySelector<HTMLDialogElement>('dialog.video-picker[open]')!
  await vi.waitFor(() => expect(picker.querySelector('strong')?.textContent).toBe('clip.mkv'))
  expect(local).not.toHaveBeenCalled()
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(local).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('onebox-video'))
  expect(serializeMarkdown(editor.state.doc).trim()).toBe('前文\n\n[clip.mkv](assets/clip.mp4 "onebox-video")')
  expect(editor.view.hasFocus()).toBe(true)
  expect(editor.state.selection).toBeInstanceOf(NodeSelection)
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  expect(editor.state.selection.$from.parent.content.size).toBe(0)
  expect(editor.state.doc.lastChild).toBe(editor.state.selection.$from.parent)
})

it('hands several picked files over together, at the place where the dialog was opened', async () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '前文\n\n后文', onUpdate() {} })
  const insertFiles = vi.fn()
  const controller = mediaInsertion('video', handle.editor, () => '/vault/doc.md', document.createElement('div'), insertFiles)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); pick.file = '/movies/clip.mkv' }
  const choose = async (files: string | string[], label: string) => {
    pick.file = files
    const picker = document.querySelector<HTMLDialogElement>('dialog.video-picker[open]')!
    picker.querySelector<HTMLButtonElement>('button[aria-label="选择本地文件…"]')!.click()
    await vi.waitFor(() => expect(picker.querySelector('.ob-file-tile strong')?.textContent).toBe(label))
    return picker
  }
  controller.begin({ from: 3, to: 3 })
  await choose(['/m/a.mp4', '/m/b.mkv', '/m/c.mov'], '已选择 3 个文件')
  // Picking one afterwards goes back to a single import.
  await choose('/m/a.mp4', 'a.mp4')
  const picker = await choose(['/m/a.mp4', '/m/b.mkv'], '已选择 2 个文件')
  const confirm = picker.querySelector<HTMLButtonElement>('.ob-button-primary')!
  expect(confirm.textContent).toBe('插入 2 个文件')
  confirm.click()
  expect(insertFiles).toHaveBeenCalledExactlyOnceWith(['/m/a.mp4', '/m/b.mkv'], { from: 3, to: 3 })
  expect(document.querySelector('dialog.video-picker[open]')).toBeNull()
  controller.begin('end')
  ;(await choose(['/m/a.mp4', '/m/b.mkv'], '已选择 2 个文件')).querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(insertFiles).toHaveBeenLastCalledWith(['/m/a.mp4', '/m/b.mkv'], 'end')
})

it('confirms a single-photo X post and keeps the insertion point for another photo', async () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '', onUpdate() {} })
  const { editor } = handle
  const controller = mediaInsertion('image', editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'xPostPhotos').mockResolvedValue({ total: 1, selected: null, initialIndex: 0 })
  const download = vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([
    { name: 'first.jpg', href: 'assets/a.jpg', image: true },
  ])
  expect(controller.begin(editor.state.selection)).toBe(true)
  const clipboardData = new DataTransfer()
  const url = 'https://x.com/example/status/123456'
  clipboardData.setData('text/plain', url)
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  const input = picker.querySelector('input')!
  expect(picker.querySelector('[autofocus]')).toBe(picker.querySelector('.ob-dialog-header'))
  expect(document.activeElement).not.toBe(input)
  const confirm = picker.querySelector<HTMLButtonElement>('.ob-button-primary')!
  const paste = new ClipboardEvent('paste', { clipboardData, cancelable: true })
  input.dispatchEvent(paste)
  expect(paste.defaultPrevented).toBe(false)
  // Emulate the browser's native paste and subsequent input event.
  vi.useFakeTimers()
  input.value = url
  input.dispatchEvent(new Event('input'))
  expect(download).not.toHaveBeenCalled()
  try {
    expect(confirm.disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(confirm.disabled).toBe(false)
    confirm.click()
    expect(picker.querySelector('.preview-spinner')).toBeTruthy()
    expect(download).toHaveBeenCalledExactlyOnceWith('/vault/doc.md', url, expect.any(String), expect.any(Function), { hrefs: [], inlineBytes: 0 })
    await vi.advanceTimersByTimeAsync(399)
    expect(picker.open).toBe(true)
    expect(handle.toMarkdown()).not.toContain('assets/')
    await vi.advanceTimersByTimeAsync(1)
    expect(picker.open).toBe(false)
    expect(handle.toMarkdown().trim()).toBe('![first.jpg](assets/a.jpg)')
    expect(editor.view.hasFocus()).toBe(true)
    const selected = editor.state.selection
    expect(selected).toBeInstanceOf(NodeSelection)
    expect((selected as NodeSelection).node.attrs.src).toBe('assets/a.jpg')
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(editor.state.selection.$from.parent.content.size).toBe(0)
    expect(controller.begin(editor.state.selection, url)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    download.mockResolvedValueOnce([{ name: 'another.png', href: 'assets/another.png', image: true }])
    document.querySelector<HTMLButtonElement>('dialog[open] .ob-button-primary')!.click()
    await vi.advanceTimersByTimeAsync(400)
    expect(handle.toMarkdown().trim()).toBe('![first.jpg](assets/a.jpg)\n\n![another.png](assets/another.png)')

  } finally { vi.useRealTimers() }
})

it.each(['image', 'video'] as const)('prefills a pasted %s link and cancels during feedback', async (kind) => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: 'hello', onUpdate() {} })
  const controller = mediaInsertion(kind, handle.editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(handle.editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const download = kind === 'image'
    ? vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([{ name: 'a.png', href: 'assets/a.png', image: true }])
    : vi.spyOn(desktopAttachments, 'downloadVideo').mockResolvedValue({ name: 'a.mp4', href: 'assets/a.mp4' })
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  const url = kind === 'image' ? 'https://example.org/a.png' : 'https://example.org/a.mp4'
  controller.begin({ from: 1, to: 1 }, url)
  const picker = document.querySelector<HTMLDialogElement>(`dialog.${kind}-picker[open]`)!
  expect(picker.querySelector('input')!.value).toBe(url)
  expect(download).not.toHaveBeenCalled()
  vi.useFakeTimers()
  try {
    picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
    await vi.advanceTimersByTimeAsync(50)
    picker.querySelector<HTMLButtonElement>('.ob-dialog-footer button')!.click()
    expect(picker.open).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(handle.toMarkdown().trim()).toBe('hello')
  } finally { vi.useRealTimers() }
})

it.each([
  ['video', 'https://x.com/example/status/42/video/1?s=20'],
  ['image', 'https://x.com/example/status/42/photo/2'],
  ['article', 'https://x.com/example/status/42'],
] as const)('can keep a pasted %s URL before importing any attachment', (kind, url) => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '', onUpdate() {} })
  const controller = mediaInsertion(kind, handle.editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(handle.editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const downloads = [vi.spyOn(desktopAttachments, 'downloadVideo'), vi.spyOn(desktopAttachments, 'downloadImages'),
    vi.spyOn(desktopAttachments, 'downloadXArticle')]
  controller.begin({ from: 1, to: 1 }, url)
  const picker = document.querySelector<HTMLDialogElement>(`dialog.${kind}-picker[open]`)!
  const original = picker.querySelector<HTMLButtonElement>('.media-link-original')!
  expect(original.hidden).toBe(false)
  const input = picker.querySelector('input')!
  input.value = 'invalid'
  input.dispatchEvent(new Event('input'))
  expect(original.hidden).toBe(true)
  input.value = url + '#reference'
  input.dispatchEvent(new Event('input'))
  expect(original.hidden).toBe(false)
  original.click()
  expect(picker.open).toBe(false)
  expect(handle.toMarkdown().trim()).toBe(`<${input.value}>`)
  for (const download of downloads) expect(download).not.toHaveBeenCalled()
})

it('waits for confirmation and appends a local image after existing images', async () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const existing = '前文\n\n![已有](assets/existing.png)'
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: existing, onUpdate() {} })
  const controller = mediaInsertion('image', handle.editor, () => '/vault/doc.md', tray)
  const previous = pick.file
  cleanup = () => { pick.file = previous; controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(handle.editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const local = vi.spyOn(desktopAttachments, 'import').mockResolvedValue({ href: 'assets/a.png', name: 'a.png', image: true })
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  controller.begin({ from: 1, to: 1 })
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  vi.spyOn(desktopAttachments, 'stagedUrl').mockImplementation(path => 'asset://' + path)
  pick.file = '/images/a.png'
  picker.querySelector<HTMLButtonElement>('.ob-file-tile')!.click()
  await vi.waitFor(() => expect(picker.querySelector('strong')?.textContent).toBe('a.png'))
  expect(picker.querySelector('.image-picker-preview img')?.getAttribute('src')).toBe('asset:///images/a.png')
  expect(local).not.toHaveBeenCalled()
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(picker.querySelector('.preview-spinner')).toBeTruthy()
  await vi.waitFor(() => expect(handle.toMarkdown().trim()).toBe(existing + '\n\n![a.png](assets/a.png)'))
})

it('lets the reader choose how sharp a YouTube video is before downloading it', async () => {
  vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'stageImages').mockResolvedValue(0)
  const cover = vi.spyOn(desktopAttachments, 'videoCover').mockResolvedValue('https://i.ytimg.com/vi/WqsgEsKzm00/sddefault.jpg')
  const choices = vi.spyOn(desktopAttachments, 'videoChoices').mockResolvedValue({ wide: true, usual: 480,
    sizes: [{ side: 480, bytes: 82_662_577 }, { side: 720, bytes: 334_761_867 }] })
  const download = vi.spyOn(desktopAttachments, 'downloadVideo').mockImplementation(() => new Promise(() => {}))
  const picker = openVideoPicker()
  const input = picker.querySelector('input')!
  const type = (value: string) => { input.value = value; input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' })) }
  const sizes = picker.querySelector<HTMLElement>('.video-sizes')!
  const options = () => [...sizes.querySelectorAll('button')]
  type('https://youtu.be/WqsgEsKzm00')
  await vi.waitFor(() => expect(sizes.hidden).toBe(false))
  expect(options().map(option => [option.textContent, option.getAttribute('aria-checked')])).toEqual([['480p约 82.7 MB', 'true'], ['720p约 334.8 MB', 'false']])
  expect(choices).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(picker.querySelector('.image-picker-preview')!.classList.contains('cover-padded')).toBe(true))
  // Another link does not keep the choice of the one before.
  options()[1].click()
  type('https://example.org/clip.mp4')
  expect(sizes.hidden).toBe(true)
  type('https://youtu.be/WqsgEsKzm00')
  await vi.waitFor(() => expect(sizes.hidden).toBe(false))
  expect(options()[0].getAttribute('aria-checked')).toBe('true')
  options()[1].click()
  expect(options().map(option => option.getAttribute('aria-checked'))).toEqual(['false', 'true'])
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1))
  expect(download.mock.calls[0][1]).toBe('https://youtu.be/WqsgEsKzm00')
  expect(download.mock.calls[0][4]).toBe(720)
  expect(options().every(option => option.disabled)).toBe(true)
  expect(cover).toHaveBeenCalledWith('https://youtu.be/WqsgEsKzm00')
})
