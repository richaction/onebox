import { TextSelection } from '@tiptap/pm/state'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import EditorShell from '../src/ui/EditorShell'
import { afterUiEvent } from './uiEvents'
import { slashTrigger } from '../src/core/blockCommands'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { serializeMarkdown } from '../src/core/markdown'
import { desktopAttachments } from '../src/io/tauri'
import { videoInsertion } from '../src/ui/videoInsertion'

const pick = vi.hoisted(() => ({ file: '/movies/clip.mkv' as string | null }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => pick.file, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks() })

it.each([
  ['an empty line', '前文\n\n/视频', '前文\n\n[样片](assets/file.mp4 "onebox-video")'],
  ['the end of a sentence', '前文 /视频', '前文\n\n[样片](assets/file.mp4 "onebox-video")'],
])('replaces the slash command with the video on %s', async (_case, markdown, expected) => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: mount, scrollRoot: mount, markdown, onUpdate() {} })
  const { editor } = handle
  const controller = videoInsertion(editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  let resolve!: (asset: { href: string; name: string }) => void
  vi.spyOn(desktopAttachments, 'downloadVideo').mockImplementation(() => new Promise(done => { resolve = done }))
  vi.spyOn(desktopAttachments, 'cancelVideo').mockResolvedValue(undefined)

  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
  const trigger = slashTrigger(editor.state)!
  expect(trigger).toBeTruthy()
  expect(controller.begin(trigger, 'https://example.org/video.mp4')).toBe(true)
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
  if (kind === 'video') expect(document.querySelector('dialog.video-picker')).not.toBeNull()
  else expect(onInsertAttachment).toHaveBeenCalledExactlyOnceWith('image', { from: end, to: end })
})

it('lists the everyday inserts above diagrams, formulas and attachments', () => {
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
  const order = ['分隔线', '表格', '超链接', '插入视频', '图片', 'Mermaid 图', 'ECharts 图表', '公式', '附件']
  const items = [...document.querySelectorAll('.block-menu-popup [role="option"]')].map((item) => item.textContent ?? '')
  const positions = order.map((label) => items.findIndex((text) => text.includes(label)))
  expect(positions.every((position) => position >= 0), items.join(' | ')).toBe(true)
  expect(positions).toEqual([...positions].sort((a, b) => a - b))
})

it('replaces the slash command with a local video picked from the dialog', async () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: mount, scrollRoot: mount, markdown: '前文\n\n/视频', onUpdate() {} })
  const { editor } = handle
  const controller = videoInsertion(editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const local = vi.spyOn(desktopAttachments, 'localVideo').mockResolvedValue({ href: 'assets/clip.mp4', name: 'clip.mkv' })

  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
  expect(controller.begin(slashTrigger(editor.state)!)).toBe(true)
  const button = document.querySelector<HTMLButtonElement>('dialog.video-picker button[aria-label="选择本地文件…"]')!
  button.click()
  await vi.waitFor(() => expect(local).toHaveBeenCalled())
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('onebox-video'))
  expect(serializeMarkdown(editor.state.doc).trim()).toBe('前文\n\n[clip.mkv](assets/clip.mp4 "onebox-video")')
})
