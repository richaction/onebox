import type { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'
import { aiAnswerHtml, decodeAiAnswer, partialAiAnswer } from '../src/core/aiAnswer'
import {
  applyAiRevision, captureAiInsertion, captureAiReference, clearAiSource, jumpToAiReference, previewInlineAiRevision, undoAiRevision,
} from '../src/core/aiDocument'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { ListRowsSelection } from '../src/core/listSelection'

let handle: EditorHandle | undefined
let root: HTMLDivElement | undefined

function mount(text: string) {
  root = document.createElement('div')
  document.body.append(root)
  const element = document.createElement('div')
  root.append(element)
  handle = createEditor({ element, scrollRoot: root, markdown: text, onUpdate() {} })
  return handle.editor
}

function select(editor: Editor, text: string) {
  let start = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes(text)) start = pos + node.text!.indexOf(text)
  })
  expect(start).toBeGreaterThan(0)
  editor.commands.setTextSelection({ from: start, to: start + text.length })
  return start
}

afterEach(() => {
  handle?.destroy()
  root?.remove()
  handle = undefined
})

describe('AI changes in Markdown', () => {
  it('quotes the range captured when the menu opened after the live selection collapses', () => {
    const editor = mount('Keep the quoted passage.')
    const from = select(editor, 'quoted passage')
    const to = editor.state.selection.to
    editor.commands.setTextSelection(1)
    const ref = captureAiReference(editor, 'selection', 'Draft.md', { from, to })!
    expect(ref.text).toBe('quoted passage')
    expect(editor.state.selection.empty).toBe(true)
  })

  it('tracks a reference through nearby edits and undoes only its own replacement', () => {
    const editor = mount('Keep this passage. Another sentence.')
    select(editor, 'this passage')
    const ref = captureAiReference(editor, 'selection', 'Draft.md')!
    const insertion = captureAiInsertion(editor)
    expect(ref.text).toBe('this passage')
    editor.view.dispatch(editor.state.tr.insertText('Please ', 1))

    const undo = applyAiRevision(editor, { markdown: '**this paragraph**', reference: 1 }, 'replace', ref, insertion)!
    expect(handle!.toMarkdown()).toBe('Please Keep **this paragraph**. Another sentence.')
    editor.view.dispatch(editor.state.tr.insertText('Later ', 1))
    expect(undoAiRevision(editor, undo)).toBe(true)
    expect(handle!.toMarkdown()).toBe('Later Please Keep this passage. Another sentence.')
    expect(jumpToAiReference(editor, ref)).toBe(true)
    expect(applyAiRevision(editor, { markdown: 'the original passage', reference: 1 }, 'replace', ref, insertion)).toBeDefined()
    expect(handle!.toMarkdown()).toBe('Later Please Keep the original passage. Another sentence.')
  })

  it('replaces selected list rows without losing the containing list or neighboring tasks', () => {
    const editor = mount('- [ ] first\n- [x] second\n- [ ] third')
    const { doc, tr } = editor.state
    const items: number[] = []
    doc.descendants((node, pos) => {
      if (node.type.name === 'listItem') items.push(pos)
    })
    editor.view.dispatch(tr.setSelection(ListRowsSelection.between(doc.resolve(items[0]), doc.resolve(items[1]))!))
    const reference = captureAiReference(editor, 'selection', 'Draft.md')!
    expect(reference.text).toMatch(/^[*-] \[x\] second$/m)
    expect(applyAiRevision(editor, { markdown: 'plain prose', reference: 1 }, 'replace', reference, 0)).toBeUndefined()
    expect(applyAiRevision(editor, { markdown: '- [ ] one\n- [x] two', reference: 1 }, 'replace', reference, 0)).toBeDefined()
    const markdown = handle!.toMarkdown()
    expect(markdown).toMatch(/^[*-] \[ \] one$/m)
    expect(markdown).toMatch(/^[*-] \[x\] two$/m)
    expect(markdown).toMatch(/^[*-] \[ \] third$/m)
  })

  it('previews formatting and paragraph breaks in the selected passage before saving', () => {
    const original = '**中文**和 `code`，原文。\n\n下段。'
    const editor = mount(original)
    editor.commands.setTextSelection({ from: 1, to: editor.state.doc.firstChild!.nodeSize - 1 })
    const captured = captureAiReference(editor, 'selection', 'Draft.md')!
    const reference = { ...captured, anchor: captured.anchor! }
    const revision = { markdown: '**中文**和 `code`，新内容。\n\n**补充说明**。', reference: 1 }

    expect(previewInlineAiRevision(editor, reference, revision)).toBe(true)
    expect(editor.view.dom.querySelector('strong')?.textContent).toBe('中文')
    expect(editor.view.dom.querySelector('.editor-ai-removed')?.textContent).toBe('原文')
    expect(editor.view.dom.querySelector('.editor-ai-added strong')?.textContent).toBe('补充说明')
    expect(editor.view.dom.querySelectorAll('.editor-ai-added br')).toHaveLength(2)
    expect(handle!.toMarkdown()).toBe(original)
    clearAiSource(editor, reference.anchor)
    expect(editor.view.dom.querySelector('.editor-ai-added, .editor-ai-removed')).toBeNull()

    const nextReference = captureAiReference(editor, 'selection', 'Draft.md')!
    expect(applyAiRevision(editor, revision, 'replace', nextReference, 0)).toBeDefined()
    expect(handle!.toMarkdown()).toBe(revision.markdown + '\n\n下段。')
    expect(editor.commands.undo()).toBe(true)
    expect(handle!.toMarkdown()).toBe(original)
  })

  it('adds a below-placed inline suggestion after the selection and keeps the selected link', () => {
    const original = 'https://nsh.dev/\n\n下段。'
    const editor = mount(original)
    editor.commands.setTextSelection({ from: 1, to: editor.state.doc.firstChild!.nodeSize - 1 })
    const captured = captureAiReference(editor, 'selection', 'Draft.md')!
    const reference = { ...captured, anchor: captured.anchor! }
    const revision = { markdown: 'Native Shell 是一个 Rust 跨平台 UI 框架。', reference: 1, placement: 'below' as const }

    expect(previewInlineAiRevision(editor, reference, revision)).toBe(true)
    expect(handle!.toMarkdown()).toBe(original)
    clearAiSource(editor, reference.anchor)

    const nextReference = captureAiReference(editor, 'selection', 'Draft.md')!
    expect(applyAiRevision(editor, revision, revision.placement, nextReference, 0)).toBeDefined()
    expect(handle!.toMarkdown()).toBe('https://nsh.dev/\n\nNative Shell 是一个 Rust 跨平台 UI 框架。\n\n下段。')
  })

  it('reads the placement of a suggestion, defaulting to a rewrite', () => {
    const decode = (placement?: string) => decodeAiAnswer(JSON.stringify({ answer: 'ok', revision: { markdown: 'x', reference: 1, placement } })).revision
    expect(decode('below')).toEqual({ markdown: 'x', reference: 1, placement: 'below' })
    expect(decode('replace')).toEqual({ markdown: 'x', reference: 1 })
    expect(decode()).toEqual({ markdown: 'x', reference: 1 })
  })

  it('preserves a manually edited passage and does not undo a proposal after another edit inside it', () => {
    const editor = mount('Keep the target sentence.')
    const position = select(editor, 'target')
    const ref = captureAiReference(editor, 'selection', 'Draft.md')!
    const insertion = captureAiInsertion(editor)
    editor.view.dispatch(editor.state.tr.insertText('X', position + 2))
    expect(jumpToAiReference(editor, ref)).toBe(false)
    expect(applyAiRevision(editor, { markdown: 'updated', reference: 1 }, 'replace', ref, insertion)).toBeUndefined()
    expect(handle!.toMarkdown()).toBe('Keep the taXrget sentence.')

    const undo = applyAiRevision(editor, { markdown: '## A new section\n\nMore text', reference: null }, 'below', undefined, insertion)!
    expect(handle!.toMarkdown()).toContain('## A new section')
    const changed = select(editor, 'new section')
    editor.view.dispatch(editor.state.tr.insertText('manual ', changed + 4))
    expect(undoAiRevision(editor, undo)).toBe(false)
    expect(handle!.toMarkdown()).toContain('manual ')
  })

  it('inserts below a cited viewport-group block and supports normal editor undo', () => {
    const editor = mount('')
    handle!.loadBlocks(['One', 'Two'].map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })), true)
    select(editor, 'One')
    const ref = captureAiReference(editor, 'block', 'Draft.md')!
    const insertion = captureAiInsertion(editor)
    expect(applyAiRevision(editor, { markdown: 'New paragraph', reference: 1 }, 'below', ref, insertion)).toBeDefined()
    expect(handle!.toMarkdown()).toBe('One\n\nNew paragraph\n\nTwo')
    expect(editor.commands.undo()).toBe(true)
    expect(handle!.toMarkdown()).toBe('One\n\nTwo')
  })
})

describe('AI reply rendering', () => {
  it('keeps complete characters on each side of the change highlight', () => {
    const editor = mount('状态 🟢 完成')
    select(editor, '状态 🟢 完成')
    const captured = captureAiReference(editor, 'selection', 'Draft.md')!
    expect(previewInlineAiRevision(editor, { ...captured, anchor: captured.anchor! },
      { markdown: '状态 🔵 完成', reference: 1 })).toBe(true)
    expect(editor.view.dom.querySelector('.editor-ai-removed')?.textContent).toBe('🟢')
    expect(editor.view.dom.querySelector('.editor-ai-added')?.textContent).toBe('🔵')
  })

  it('streams a structured answer and exposes only valid citations as controls', () => {
    const reply = JSON.stringify({ answer: 'See [1]\n**note** [9]', revision: { reference: 1, markdown: 'Proposed edit' } })
    expect(partialAiAnswer(reply.slice(0, 25))).toContain('See [1]')
    expect(decodeAiAnswer(reply).revision?.markdown).toBe('Proposed edit')
    const html = aiAnswerHtml(decodeAiAnswer(reply).answer + '\n\n<img src=x> ![x](https://example.com/a)', 1)
    expect(html).toContain('data-reference="0"')
    expect(html).toContain('<strong>note</strong> [9]')
    expect(html).not.toContain('<img')
  })
})

it('words the inline summary without the selection\'s reference number', async () => {
  const { inlineSummary } = await import('../src/ui/InlineAiEditor')
  expect(inlineSummary('建议在 [1] 的链接下方补充官网概要。')).toBe('建议在选区的链接下方补充官网概要。')
  expect(inlineSummary('  改写了\n\n措辞。 ')).toBe('改写了 措辞。')
})
