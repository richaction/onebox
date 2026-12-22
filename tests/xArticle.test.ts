import { TextSelection } from '@tiptap/pm/state'
import { undo } from '@tiptap/pm/history'
import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { parseMarkdown, serializeMarkdown, serializeMarkdownForFile } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { xArticleContent, type XArticle, type XSpan } from '../src/core/xArticle'
import { desktopAttachments } from '../src/io/tauri'
import { mediaInsertion } from '../src/ui/mediaInsertion'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog').forEach(d => d.remove()) })

const plain = (text: string, extra: Partial<XSpan> = {}): XSpan =>
  ({ text, bold: false, italic: false, strike: false, code: false, link: null, ...extra })

const sample: XArticle = {
  title: '专注力指南',
  author: 'writer',
  url: 'https://x.com/writer/status/42',
  published: '2026-01-18',
  cover: 'assets/cover.jpg',
  skipped: 0,
  blocks: [
    { type: 'paragraph', spans: [plain('开头 '), plain('加粗', { bold: true }), plain(' 与 '), plain('链接', { link: 'https://example.com/' })] },
    { type: 'heading', level: 2, spans: [plain('第一节')] },
    { type: 'listItem', ordered: false, depth: 0, spans: [plain('甲')] },
    { type: 'listItem', ordered: false, depth: 1, spans: [plain('甲一')] },
    { type: 'listItem', ordered: false, depth: 0, spans: [plain('乙')] },
    { type: 'listItem', ordered: true, depth: 0, spans: [plain('一')] },
    { type: 'quote', spans: [plain('引用', { italic: true })] },
    { type: 'image', src: 'assets/a.png', caption: '图注' },
    { type: 'divider' },
    { type: 'code', text: 'let a = 1\nlet b = 2' },
    { type: 'markdown', text: '```rust\nfn main() {}\n```' },
    { type: 'math', text: 'E=mc^2' },
    { type: 'embed', url: 'https://x.com/i/status/7' },
    { type: 'paragraph', spans: [plain('行一\n行二'), plain('code', { code: true, bold: true })] },
  ],
}

function setup(markdown: string) {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: mount, scrollRoot: mount, markdown, onUpdate() {} })
  const { editor } = handle
  const controller = mediaInsertion('article', editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'checkImageBudget').mockResolvedValue(undefined)
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
  return { editor, controller, tray }
}

it('converts every article block into schema-valid content that saves as Markdown', () => {
  const content = xArticleContent(sample, schema, true)
  const doc = schema.nodeFromJSON({ type: 'doc', content })
  doc.check()
  const markdown = serializeMarkdownForFile(doc)
  expect(markdown).toBe([
    '# 专注力指南',
    '',
    '[@writer](https://x.com/writer/status/42) · 2026-01-18',
    '',
    '![专注力指南](assets/cover.jpg)',
    '',
    '开头 **加粗** 与 [链接](https://example.com/)',
    '',
    '### 第一节',
    '',
    '* 甲',
    '',
    '  * 甲一',
    '',
    '* 乙',
    '',
    '1. 一',
    '',
    '> *引用*',
    '',
    '![图注](assets/a.png)',
    '',
    '---',
    '',
    '```',
    'let a = 1',
    'let b = 2',
    '```',
    '',
    '```rust',
    'fn main() {}',
    '```',
    '',
    '$$',
    'E=mc^2',
    '$$',
    '',
    '<https://x.com/i/status/7>',
    '',
    '行一\\',
    '行二`code`',
  ].join('\n'))
  // Saved Markdown reopens to the same document.
  expect(serializeMarkdown(parseMarkdown(markdown, schema))).toBe(serializeMarkdown(doc))
})

it('inserts the downloaded article at the anchor as one undo step', async () => {
  const { editor, controller, tray } = setup('前文\n\n后文')
  const before = serializeMarkdown(editor.state.doc)
  // Caret at the end of 「前文」.
  const anchor = editor.state.doc.firstChild!.nodeSize - 1
  let resolve!: (article: XArticle) => void
  const download = vi.spyOn(desktopAttachments, 'downloadXArticle').mockImplementation((_doc, _text, _id, progress) => {
    progress({ bytes: 0, step: [2, 4] })
    return new Promise(done => { resolve = done })
  })
  expect(controller.begin({ from: anchor, to: anchor }, 'https://x.com/writer/status/42')).toBe(true)
  const picker = document.querySelector<HTMLDialogElement>('dialog.article-picker[open]')!
  expect(picker.querySelector('.ob-file-tile')).toBeNull()
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(download).toHaveBeenCalledWith('/vault/doc.md', 'https://x.com/writer/status/42', expect.any(String), expect.any(Function), expect.anything())
  expect(picker.textContent).toContain('正在下载配图 2/4')
  // Edits made while downloading do not move the insertion point.
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, '！')
  const edited = serializeMarkdown(editor.state.doc)
  expect(edited).not.toBe(before)
  resolve({ ...sample, skipped: 2 })
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('专注力指南'))
  const markdown = serializeMarkdown(editor.state.doc)
  expect(markdown.startsWith('前文\n\n## 专注力指南\n\n[@writer]')).toBe(true)
  expect(markdown).toContain('#### 第一节')
  expect(markdown.trimEnd().endsWith('后文！')).toBe(true)
  expect(tray.textContent).toContain('有 2 处内容未能识别')
  undo(editor.state, editor.view.dispatch)
  expect(serializeMarkdown(editor.state.doc)).toBe(edited)
})

it('only accepts X links and offers the original link on failure', async () => {
  const { editor, controller } = setup('')
  const download = vi.spyOn(desktopAttachments, 'downloadXArticle').mockRejectedValue('这条帖子不是 X 文章')
  expect(controller.begin({ from: 1, to: 1 })).toBe(true)
  const picker = document.querySelector<HTMLDialogElement>('dialog.article-picker[open]')!
  const input = picker.querySelector('input')!
  input.value = 'https://example.com/post'
  input.dispatchEvent(new Event('input'))
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(download).not.toHaveBeenCalled()
  expect(picker.textContent).toContain('x.com 或 twitter.com')
  input.value = 'https://x.com/a/status/9'
  input.dispatchEvent(new Event('input'))
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  await vi.waitFor(() => expect(picker.textContent).toContain('这条帖子不是 X 文章'))
  const fallback = [...picker.querySelectorAll('button')].find(b => b.textContent === '插入原始链接')!
  fallback.click()
  expect(serializeMarkdown(editor.state.doc).trim()).toBe('<https://x.com/a/status/9>')
})

it('keeps the source line and paragraphs without adding an empty heading to long posts', () => {
  const blocks = xArticleContent({ ...sample, title: '', cover: null, blocks: [
    { type: 'paragraph', spans: [plain('First')] }, { type: 'paragraph', spans: [plain('Second')] },
  ] }, schema, true)
  expect(blocks.map(b => b.type)).toEqual(['paragraph', 'paragraph', 'paragraph'])
  expect(serializeMarkdownForFile(schema.nodeFromJSON({ type: 'doc', content: blocks })))
    .toBe('[@writer](https://x.com/writer/status/42) · 2026-01-18\n\nFirst\n\nSecond')
})
