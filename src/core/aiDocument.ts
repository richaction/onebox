import { t } from '../i18n'
import type { Editor } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { DOMSerializer, Fragment, Slice, type Node as DocumentNode } from '@tiptap/pm/model'
import { diffArrays } from 'diff'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { aiAnswerHtml } from './aiAnswer'
import { comparePassage, type CompareMark } from './aiCompare'
import { parseMarkdown, serializeMarkdown } from './markdown'

type Anchor = { from: number; to: number; original: Slice }
type AnchorEdit = { add?: [number, Anchor][]; remove?: readonly number[]; clear?: boolean }
type InlineChange = { value: DocumentNode[]; added?: boolean; removed?: boolean }
type InlineChangeRun = { offset: number; parts: readonly InlineChange[] }
type BlockAddition = { offset: number; blocks: DocumentNode[] }
type DraftPreview = { id: number; html: string;
  /** Text that is still being written. */
  live?: Fragment
  /** Nobody is writing at the moment. */
  paused?: boolean; method: AiRevisionMethod; reference?: AiReference; insertion: number }
type InlineSource = {
  owner: symbol
  anchor?: number
  changes?: { runs: InlineChangeRun[]; additions?: BlockAddition[] }
  draft?: DraftPreview
  /** Offers ✕ and ✓ below the preview. */
  decide?: (accepted: boolean) => void
  /** What a finished answer changed, drawn over the text it wrote. */
  compare?: { marks: CompareMark[]; id: number; anchor: number; drawn?: { doc: DocumentNode; set: DecorationSet } }
}
const anchors = new PluginKey<ReadonlyMap<number, Anchor>>('onebox-ai-anchors')
const inlineSource = new PluginKey<InlineSource | null>('onebox-ai-inline-source')
const keptSelection = new PluginKey<Kept>('onebox-ai-selection')
// Anchors are kept with unfinished answers, so those of an earlier session must not come again.
let nextAnchor = Date.now()

type Kept = { shown: boolean; placed: boolean }
/** Marks the selection while the focus is in the AI sidebar, where the browser stops drawing it. Of a mere caret it
 *  shows where an answer will go. `placed` tells a caret the reader put somewhere from that of a document just opened. */
export function aiSelectionPlugin() {
  let view: EditorView | undefined
  return new Plugin<Kept>({
    key: keptSelection,
    view: opened => { view = opened; return {} },
    state: {
      init: () => ({ shown: false, placed: false }),
      apply(tr, previous) {
        const shown = (tr.getMeta(keptSelection) as boolean | undefined) ?? previous.shown
        const placed = previous.placed || ((tr.selectionSet || tr.docChanged) && !!view?.hasFocus())
        return shown === previous.shown && placed === previous.placed ? previous : { shown, placed }
      },
    },
    props: {
      decorations(state) {
        const { doc, selection } = state
        const { shown, placed } = this.getState(state)!
        if (!shown || doc.attrs.gallery) return null
        if (!selection.empty) return DecorationSet.create(doc, [Decoration.inline(selection.from, selection.to, { class: 'editor-ai-selection' })])
        if (!placed) return null
        return DecorationSet.create(doc, [placeLine(afterBlock(state, selection.to), t('The answer goes here'))])
      },
    },
  })
}

/** A line that shows where text of the AI goes. `working` while it is on its way. */
function placeLine(pos: number, label: string, working = false) {
  return Decoration.widget(pos, view => {
    const line = view.dom.ownerDocument.createElement('div')
    line.className = 'editor-ai-place'
    if (working) line.dataset.working = ''
    line.contentEditable = 'false'
    line.appendChild(view.dom.ownerDocument.createElement('span')).textContent = label
    return line
    // Below the text that has been written so far, which is drawn at the same position.
  }, { side: working ? 0 : -1, ignoreSelection: true, key: working ? 'ai-place-working' : 'ai-place' })
}

/** What the AI is working on. `insertion` is left out while only the AI knows where its text goes. */
export type AiWork = { insertion?: number; locked: readonly number[] }
const work = new PluginKey<AiWork | null>('onebox-ai-work')

/** The passages nobody may change meanwhile: those being rewritten, and the empty line that the answer fills. */
function lockedRanges(state: EditorState) {
  const current = work.getState(state)
  if (!current) return []
  const ranges = current.locked.flatMap(id => resolveAnchor(state, id) ?? [])
  const place = resolveAnchor(state, current.insertion)
  const line = place && lineToFill(state, place.to, undefined)
  if (line) ranges.push({ from: place.to - line.nodeSize, to: place.to, original: state.doc.slice(place.to - line.nodeSize, place.to) })
  return ranges
}

/** Shows where the AI writes from the request to the last word, and keeps that place as it is. Everything else can be edited. */
export function aiWorkPlugin() {
  return new Plugin<AiWork | null>({
    key: work,
    state: {
      init: () => null,
      apply(tr, previous) {
        const next = tr.getMeta(work) as AiWork | null | undefined
        return next === undefined ? previous : next
      },
    },
    filterTransaction(tr, state) {
      // Changes that Onebox makes by itself cannot be undone by the reader, and are marked as such.
      if (!tr.docChanged || tr.getMeta('addToHistory') === false) return true
      return lockedRanges(state).every(({ from, to, original }) => {
        const start = tr.mapping.mapResult(from, 1)
        const end = tr.mapping.mapResult(to, -1)
        return !start.deletedAcross && !end.deletedAcross && start.pos < end.pos && tr.doc.slice(start.pos, end.pos).eq(original)
      })
    },
    props: {
      decorations(state) {
        const current = this.getState(state)
        if (!current || state.doc.attrs.gallery) return null
        const decorations = lockedRanges(state).map(({ from, to }) => {
          const whole = state.doc.resolve(from).nodeAfter
          return whole && !whole.isText && whole.nodeSize === to - from
            ? Decoration.node(from, to, { class: 'editor-ai-locked', contenteditable: 'false', ...(!whole.content.size && whole.isTextblock && { 'data-empty': '' }) })
            : Decoration.inline(from, to, { class: 'editor-ai-locked' })
        })
        const place = resolveAnchor(state, current.insertion)
        // The text being written has a line of its own.
        if (place && !inlineSource.getState(state)?.draft?.live) decorations.push(placeLine(place.to, t('The AI writes here'), true))
        return DecorationSet.create(state.doc, decorations)
      },
    },
  })
}

export function showAiWork(editor: Editor, current: AiWork | null) {
  if (editor.isDestroyed || work.getState(editor.state) === current) return
  editor.view.dispatch(editor.state.tr.setMeta(work, current).setMeta('addToHistory', false))
}

export function keepAiSelection(editor: Editor, kept: boolean) {
  if (editor.isDestroyed || keptSelection.getState(editor.state)?.shown === kept) return
  editor.view.dispatch(editor.state.tr.setMeta(keptSelection, kept).setMeta('addToHistory', false))
}

/** Whether the reader has put the caret somewhere in this document. */
export const aiCaretPlaced = (editor: Editor) => !!keptSelection.getState(editor.state)?.placed

export function aiDocumentPlugin() {
  return new Plugin({
    key: anchors,
    state: {
      init: (): ReadonlyMap<number, Anchor> => new Map(),
      apply(tr, previous) {
        const edit = tr.getMeta(anchors) as AnchorEdit | undefined
        if (!edit && (!tr.docChanged || !previous.size)) return previous
        const next = new Map<number, Anchor>()
        if (!edit?.clear) {
          for (const [id, anchor] of previous) {
            if (!tr.docChanged) { next.set(id, anchor); continue }
            const start = tr.mapping.mapResult(anchor.from, 1)
            const end = tr.mapping.mapResult(anchor.to, anchor.from === anchor.to ? 1 : -1)
            if (!start.deletedAcross && !end.deletedAcross && start.pos <= end.pos) {
              next.set(id, { ...anchor, from: start.pos, to: end.pos })
            }
          }
        }
        for (const [id, anchor] of edit?.add ?? []) next.set(id, anchor)
        for (const id of edit?.remove ?? []) next.delete(id)
        return next
      },
    },
  })
}

export function aiInlineSourcePlugin() {
  return new Plugin<InlineSource | null>({
    key: inlineSource,
    state: {
      init: () => null,
      apply(tr, previous) {
        const next = tr.getMeta(inlineSource) as InlineSource | null | undefined
        return next === undefined ? previous : next
      },
    },
    props: {
      decorations(state) {
        const source = this.getState(state)
        if (source?.compare) return compareDecorations(state, source.compare)
        if (source?.draft) return draftDecorations(state, source.draft, source.decide)
        const anchor = resolveAnchor(state, source?.anchor)
        if (!anchor || anchor.from === anchor.to || !source?.changes) return DecorationSet.empty
        const decorations: Decoration[] = []
        for (const { offset, parts } of source.changes.runs) {
          let position = anchor.from + offset
          for (const part of parts) {
            if (!part.value.length) continue
            if (part.added) {
              decorations.push(addedContent(position, part.value))
            } else {
              const end = position + part.value.reduce((size, node) => size + node.nodeSize, 0)
              if (part.removed) decorations.push(Decoration.inline(position, end, { class: 'editor-ai-removed' }))
              position = end
            }
          }
        }
        for (const { offset, blocks } of source.changes.additions ?? []) {
          decorations.push(addedContent(anchor.from + offset, blocks, true))
        }
        if (source.decide) decorations.push(decision(afterBlock(state, anchor.to), source.decide))
        return DecorationSet.create(state.doc, decorations)
      },
    },
  })
}

function addedContent(position: number, nodes: DocumentNode[], block = false) {
  return Decoration.widget(position, (view) => {
    const document = view.dom.ownerDocument
    const inserted = document.createElement(block ? 'div' : 'ins')
    inserted.className = block ? 'editor-ai-block-change' : 'editor-ai-added'
    const serializer = DOMSerializer.fromSchema(view.state.schema)
    if (block) {
      for (const node of nodes) {
        const paragraph = serializer.serializeNode(node, { document })
        const highlight = document.createElement('ins')
        highlight.className = 'editor-ai-added'
        highlight.append(...Array.from(paragraph.childNodes))
        paragraph.appendChild(highlight)
        inserted.appendChild(paragraph)
      }
    } else {
      inserted.append(serializer.serializeFragment(Fragment.fromArray(nodes), { document }))
    }
    return inserted
  }, { side: -1, ignoreSelection: true })
}

function removedContent(nodes: DocumentNode[], block: boolean) {
  return (view: EditorView) => {
    const document = view.dom.ownerDocument
    const serializer = DOMSerializer.fromSchema(view.state.schema)
    let removed: HTMLElement
    if (block) {
      const element = serializer.serializeNode(nodes[0], { document })
      // Pictures of the removed text have no address here. Their name says enough.
      removed = element instanceof HTMLElement && !element.matches('img, video, hr') ? element : document.createElement('p')
      if (removed !== element) removed.textContent = nodes[0].attrs.alt || nodes[0].attrs.name || t('Image')
      removed.classList.add('editor-diff-removed-block')
    } else {
      removed = document.createElement('del')
      removed.className = 'editor-diff-removed'
      removed.append(serializer.serializeFragment(Fragment.fromArray(nodes), { document }))
    }
    for (const media of removed.querySelectorAll('img, video, iframe')) media.replaceWith(media.getAttribute('alt') || t('Image'))
    removed.contentEditable = 'false'
    return removed
  }
}

function compareDecorations(state: EditorState, compare: NonNullable<InlineSource['compare']>) {
  if (compare.drawn?.doc === state.doc) return compare.drawn.set
  const anchor = resolveAnchor(state, compare.anchor)
  if (!anchor) return DecorationSet.empty
  const { from } = anchor
  const decorations = compare.marks.map((mark, index) => {
    if (mark.kind === 'removed') {
      return Decoration.widget(from + mark.at, removedContent(mark.nodes, mark.block),
        { side: -1, ignoreSelection: true, key: `ai-diff-${compare.id}-${index}` })
    }
    return mark.kind === 'text' ? Decoration.inline(from + mark.from, from + mark.to, { class: 'editor-diff-added' })
      : Decoration.node(from + mark.from, from + mark.to, { class: 'editor-diff-added-block' })
  })
  const set = DecorationSet.create(state.doc, decorations)
  compare.drawn = { doc: state.doc, set }
  return set
}

function revealPlace(view: EditorView, position: number) {
  const { node, offset } = view.domAtPos(Math.min(view.state.doc.content.size, position))
  const child = node.childNodes[offset] ?? node
  const element = child instanceof Element ? child : child.parentElement
  element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
}

function inlineTokens(content: Fragment) {
  const tokens: DocumentNode[] = []
  content.forEach((node) => {
    if (node.isText) for (const character of node.text!) tokens.push(node.type.schema.text(character, node.marks))
    else tokens.push(node)
  })
  return tokens
}

function diffInline(before: DocumentNode[], after: DocumentNode[]): readonly InlineChange[] {
  return diffArrays(before, after, { comparator: (a, b) => a.eq(b), timeout: 10, maxEditLength: 2048 })
    ?? [{ value: before, removed: true }, { value: after, added: true }]
}

function diffTextBlocks(original: Slice, replacement: Slice, baseOffset: number): InlineSource['changes'] {
  if (original.openStart || original.openEnd || replacement.openStart || replacement.openEnd) return
  const before: DocumentNode[] = []
  const after: DocumentNode[] = []
  original.content.forEach(node => before.push(node))
  replacement.content.forEach(node => after.push(node))
  const simple = (node: DocumentNode) => {
    if (!['paragraph', 'heading'].includes(node.type.name)) return false
    for (let index = 0; index < node.childCount; index++) {
      const child = node.child(index)
      if (!child.isText && child.type.name !== 'hardBreak') return false
    }
    return true
  }
  if (!before.every(simple) || !after.every(simple)) return
  const groups = diffArrays(before, after, { comparator: (a, b) => a.eq(b), timeout: 12, maxEditLength: 256 })
  if (!groups) return
  const runs: InlineChangeRun[] = []
  const additions: BlockAddition[] = []
  let offset = baseOffset
  let removed: DocumentNode[] = []
  let added: DocumentNode[] = []
  const flush = () => {
    for (const [index, node] of removed.entries()) {
      const next = added[index]
      const tokens = inlineTokens(node.content)
      if (next?.sameMarkup(node)) {
        runs.push({ offset: offset + 1, parts: diffInline(tokens, inlineTokens(next.content)) })
      } else {
        runs.push({ offset: offset + 1, parts: [{ value: tokens, removed: true }] })
        if (next) additions.push({ offset: offset + node.nodeSize, blocks: [next] })
      }
      offset += node.nodeSize
    }
    if (added.length > removed.length) additions.push({ offset, blocks: added.slice(removed.length) })
    removed = []
    added = []
  }
  for (const group of groups) {
    if (group.removed) removed.push(...group.value)
    else if (group.added) added.push(...group.value)
    else {
      flush()
      for (const node of group.value) offset += node.nodeSize
    }
  }
  flush()
  return { runs, additions }
}

function showInlineChanges(editor: Editor, owner: symbol, anchor: number, patch: NonNullable<ReturnType<typeof prepareRevision>>,
  decide?: (accepted: boolean) => void) {
  const { doc, tr, schema } = editor.state
  const range = resolve(editor, anchor)
  if (!range || range.original.size > 4000 || patch.slice.size > 4000) return false
  const display = (changes: NonNullable<InlineSource['changes']>) => {
    editor.view.dispatch(tr.setMeta(inlineSource, { owner, anchor, changes, decide } satisfies InlineSource)
      .setMeta('addToHistory', false))
    return true
  }
  const start = doc.resolve(range.from)
  if (!start.sameParent(doc.resolve(range.to)) || !start.parent.isTextblock) {
    const changes = diffTextBlocks(doc.slice(patch.from, patch.to), patch.slice, patch.from - range.from)
    return changes ? display(changes) : false
  }
  const before = inlineTokens(range.original.content)
  const after: DocumentNode[] = []
  if (patch.from === range.from && patch.to === range.to) {
    after.push(...inlineTokens(patch.slice.content))
  } else {
    const paragraphs: DocumentNode[] = []
    patch.slice.content.forEach((node) => paragraphs.push(node))
    if (!paragraphs.every((node) => node.type === start.parent.type) || !schema.nodes.hardBreak) return false
    paragraphs.forEach((node, index) => {
      if (index) after.push(schema.nodes.hardBreak.create(), schema.nodes.hardBreak.create())
      after.push(...inlineTokens(node.content))
    })
  }
  const hasUnsupportedNode = (node: DocumentNode) => !node.isText && node.type !== schema.nodes.hardBreak
  if (before.some(hasUnsupportedNode) || after.some(hasUnsupportedNode)) return false
  return display({ runs: [{ offset: 0, parts: diffInline(before, after) }] })
}

export type AiReference = {
  label: string
  text: string
  anchor?: number
  page?: true
  external?: true
  shortened?: true
}

/** `placement: 'below'` adds the Markdown after the referenced passage instead of rewriting it. */
export type AiRevision = { markdown: string; reference: number | null; placement?: 'replace' | 'below'
  /** The numbered blocks of the document it is about, when no passage was referenced. */
  blocks?: { from: number; to: number } }
export type AiRevisionMethod = 'replace' | 'below'
export type AiUndo = { anchor: number; original: Slice; reference?: number }
const REFERENCE_LIMIT = 24_000
const PREVIEW_LIMIT = 120_000
/** In bytes, below what one message may hold. */
const DOCUMENT_LIMIT = 90_000

function track(tr: Transaction, from: number, to: number, id = ++nextAnchor) {
  const add = (tr.getMeta(anchors) as AnchorEdit | undefined)?.add ?? []
  add.push([id, { from, to, original: tr.doc.slice(from, to) }])
  tr.setMeta(anchors, { add } satisfies AnchorEdit)
  return id
}

function resolveAnchor(state: EditorState, id: number | undefined) {
  const range = id === undefined ? undefined : anchors.getState(state)?.get(id)
  if (range && state.doc.slice(range.from, range.to).eq(range.original)) return range
}

/** Where an answer was written, also after the reader went on editing it. */
function writtenRange(state: EditorState, id: number) {
  return anchors.getState(state)?.get(id)
}

function resolve(editor: Editor, id: number | undefined) {
  return resolveAnchor(editor.state, id)
}

function referenceText(doc: DocumentNode, from: number, to: number) {
  if (to - from > REFERENCE_LIMIT) {
    return doc.textBetween(from, Math.min(to, from + REFERENCE_LIMIT), '\n', ' ').slice(0, REFERENCE_LIMIT)
  }
  const slice = doc.slice(from, to)
  if (doc.resolve(from).sameParent(doc.resolve(to)) && doc.resolve(from).parent.isTextblock) {
    const paragraph = doc.type.schema.nodes.paragraph.create(null, slice.content)
    return serializeMarkdown(doc.copy(Fragment.from(paragraph)))
  }
  const list = listSliceParent(doc, from, to, slice)
  if (list) return serializeMarkdown(doc.copy(Fragment.from(list.copy(slice.content))))
  try { return serializeMarkdown(doc.copy(slice.content)) }
  catch { return doc.textBetween(from, to, '\n', ' ') }
}

function listSliceParent(doc: DocumentNode, from: number, to: number, slice: Slice) {
  const $from = doc.resolve(from)
  const parent = $from.node($from.sharedDepth(to))
  if ((parent.type.name === 'bulletList' || parent.type.name === 'orderedList') &&
    slice.content.firstChild?.type.name === 'listItem') return parent
}

/** What is selected now, without marking it in the document. Undefined when that is nothing to read. */
export function selectedAiText(editor: Editor): AiReference | undefined {
  const { doc, selection } = editor.state
  if (selection.empty || doc.attrs.gallery) return
  const text = referenceText(doc, selection.from, selection.to)
  if (!text.trim()) return
  return {
    label: selection instanceof NodeSelection ? t('Current block') : t('Selected text'), text: text.slice(0, REFERENCE_LIMIT),
    shortened: selection.to - selection.from > REFERENCE_LIMIT || text.length > REFERENCE_LIMIT ? true : undefined,
  }
}

export function captureAiReference(editor: Editor, kind: 'selection' | 'block' | 'page', title: string,
  range?: { from: number; to: number },
): AiReference | undefined {
  const { doc, selection, tr } = editor.state
  const { $from } = selection
  let { from, to } = range ?? selection
  if (kind === 'page') {
    const text = referenceText(doc, 0, doc.content.size)
    if (!text.trim()) return
    const shortened = doc.content.size > REFERENCE_LIMIT || text.length > REFERENCE_LIMIT
    const anchor = shortened ? undefined : track(tr, 0, doc.content.size)
    if (anchor !== undefined) editor.view.dispatch(tr.setMeta('addToHistory', false))
    return { label: title, page: true, text: text.slice(0, REFERENCE_LIMIT), anchor, shortened: shortened ? true : undefined }
  }
  if (kind === 'block' && !range) {
    const level = blockDepth($from)
    if (!level) return
    from = $from.before(level)
    to = $from.after(level)
  }
  if (from < 0 || from >= to || to > doc.content.size) return
  const text = referenceText(doc, from, to)
  if (!text.trim()) return
  const anchor = track(tr, from, to)
  editor.view.dispatch(tr.setMeta('addToHistory', false))
  return {
    label: kind === 'block' ? t('Current block') : t('Selected text'), anchor,
    text: text.slice(0, REFERENCE_LIMIT),
    shortened: to - from > REFERENCE_LIMIT || text.length > REFERENCE_LIMIT ? true : undefined,
  }
}

/** The document as numbered blocks, for a request that refers to no passage in particular. */
export type AiDocument = { blocks: string[]; anchors: number[]; total: number
  /** The number of the block that the caret is in. */
  cursor?: number }

export function captureAiDocument(editor: Editor): AiDocument | undefined {
  const { doc, schema, tr } = editor.state
  const found: { node: DocumentNode; from: number }[] = []
  doc.forEach((node, from) => {
    if (node.type.name === 'viewportGroup') node.forEach((child, offset) => found.push({ node: child, from: from + 1 + offset }))
    else found.push({ node, from })
  })
  const blocks: string[] = []
  const tracked: number[] = []
  const encoder = new TextEncoder()
  let room = DOCUMENT_LIMIT
  for (const { node, from } of found) {
    const text = serializeMarkdown(schema.topNodeType.create(null, node)).trim()
    room -= encoder.encode(JSON.stringify(text)).length + 30
    if (room < 0) break
    blocks.push(text)
    tracked.push(track(tr, from, from + node.nodeSize))
  }
  if (!blocks.some(Boolean)) return
  editor.view.dispatch(tr.setMeta('addToHistory', false))
  const at = afterBlock(editor.state, editor.state.selection.to)
  const cursor = aiCaretPlaced(editor) ? found.findIndex(({ node, from }) => from + node.nodeSize === at) + 1 : 0
  return { blocks, anchors: tracked, total: found.length, ...(cursor && { cursor }) }
}

/** The passage that blocks `from` to `to` make up, as long as nobody edited it in the meantime. */
export function aiDocumentPassage(editor: Editor, document: AiDocument, from: number, to: number): AiReference | undefined {
  const ranges = document.anchors.slice(from - 1, to).map(id => resolve(editor, id))
  if (from < 1 || to < from || ranges.length !== to - from + 1) return
  const { doc, tr } = editor.state
  for (const [index, range] of ranges.entries()) {
    if (!range || (index && ranges[index - 1]!.to !== range.from)) return
  }
  const start = ranges[0]!.from
  const end = ranges.at(-1)!.to
  if (!doc.resolve(start).sameParent(doc.resolve(end))) return
  const anchor = track(tr, start, end)
  editor.view.dispatch(tr.setMeta('addToHistory', false))
  return { label: t('Current document'), text: document.blocks.slice(from - 1, to).join('\n\n'), anchor }
}

export function releaseAiDocument(editor: Editor, document: AiDocument) {
  if (editor.isDestroyed) return
  editor.view.dispatch(editor.state.tr.setMeta(anchors, { remove: document.anchors } satisfies AnchorEdit).setMeta('addToHistory', false))
}

function blockDepth(position: ReturnType<DocumentNode['resolve']>) {
  if (!position.depth) return 0
  return Math.min(position.depth, position.node(1).type.name === 'viewportGroup' ? 2 : 1)
}

/** The place for an answer: below the block of the caret, or at the end of the document. */
export function captureAiInsertion(editor: Editor, end = false) {
  const { doc, selection, tr } = editor.state
  const $end = end ? Selection.atEnd(doc).$to : selection.$to
  const depth = blockDepth($end)
  const pos = depth ? $end.after(depth) : $end.pos
  const anchor = track(tr, pos, pos)
  editor.view.dispatch(tr.setMeta('addToHistory', false))
  return anchor
}

export function clearAiAnchors(editor: Editor) {
  if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(anchors, { clear: true }).setMeta('addToHistory', false))
}

export function jumpToAiReference(editor: Editor, reference: AiReference) {
  const { doc, tr } = editor.state
  const range = resolve(editor, reference.anchor)
  if (!reference.page && !range) return false
  const selection = range
    ? TextSelection.between(doc.resolve(range.from), doc.resolve(range.to))
    : Selection.atStart(doc)
  editor.view.dispatch(tr.setSelection(selection).scrollIntoView())
  editor.view.focus()
  return true
}

function change(editor: Editor, from: number, to: number, slice: Slice, trackUndo: boolean, reference?: number) {
  const { doc } = editor.state
  const original = doc.slice(from, to)
  const tr = closeHistory(editor.state.tr)
  const step = new ReplaceStep(from, to, slice)
  if (tr.maybeStep(step).failed || tr.doc.eq(doc)) return
  // Follow an insertion from the composer so the next reply goes after this
  // one. Leave a reader who moved elsewhere or is editing in place.
  const { selection } = editor.state
  const filled = original.content.childCount === 1 && !original.content.firstChild!.content.size && selection.from > from && selection.to < to
  if (trackUndo && !editor.isFocused && (filled || (from === to && from === afterBlock(editor.state, selection.to)))) {
    tr.setSelection(Selection.near(tr.doc.resolve(from + slice.size), -1))
  }
  const anchor = trackUndo ? track(tr, from, from + slice.size)
    : reference === undefined ? 0 : track(tr, from, from + slice.size, reference)
  editor.view.dispatch(tr)
  editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false))
  return { anchor, original, reference }
}

function revisionLocation(state: EditorState, method: AiRevisionMethod, reference: AiReference | undefined, insertion: number) {
  const range = resolveAnchor(state, reference?.anchor)
  if (method === 'replace') {
    if (!range || reference?.shortened) return
    return { from: range.from, to: range.to, original: range.original }
  }
  const fallback = resolveAnchor(state, insertion)
  if (reference?.anchor !== undefined && !range) return
  if (!range && !fallback) return
  const end = state.doc.resolve(range?.to ?? fallback!.to)
  const depth = range && end.parent.type.name !== 'viewportGroup' ? blockDepth(end) : 0
  const pos = depth ? end.after(depth) : end.pos
  return { from: pos, to: pos, original: null }
}

function afterBlock(state: EditorState, pos: number) {
  const end = state.doc.resolve(pos)
  const depth = blockDepth(end)
  return depth ? end.after(depth) : pos
}

/** An empty line at the caret, or the empty paragraph every empty document has, gives its place to an answer. */
function lineToFill(state: EditorState, pos: number, reference: AiReference | undefined) {
  const line = state.doc.resolve(pos).nodeBefore
  return reference?.anchor === undefined && line?.type.name === 'paragraph' && !line.content.size ? line : undefined
}

/** The buttons that settle a preview, in the document right below it. */
function decision(pos: number, decide: (accepted: boolean) => void) {
  return Decoration.widget(pos, (view) => {
    const bar = view.dom.ownerDocument.createElement('div')
    bar.className = 'editor-ai-decision'
    bar.contentEditable = 'false'
    for (const [accepted, sign, label] of [[false, '✕', t('Discard')], [true, '✓', t('Accept')]] as const) {
      const button = view.dom.ownerDocument.createElement('button')
      button.type = 'button'
      button.textContent = sign
      button.title = label
      button.setAttribute('aria-label', label)
      // The caret stays where it is.
      button.onmousedown = event => event.preventDefault()
      button.onclick = () => decide(accepted)
      bar.append(button)
    }
    return bar
  }, { side: 1, ignoreSelection: true, stopEvent: () => true, key: 'ai-decision' })
}

function draftDecorations(state: EditorState, draft: DraftPreview, decide?: (accepted: boolean) => void) {
  const location = revisionLocation(state, draft.method, draft.reference, draft.insertion)
  if (!location) return DecorationSet.empty

  const decorations: Decoration[] = []
  let pos = location.to
  if (draft.method === 'replace') {
    decorations.push(Decoration.inline(location.from, location.to, { class: 'editor-ai-removed' }))
    pos = afterBlock(state, pos)
  }
  if (draft.live) {
    const { live } = draft
    const line = draft.method === 'below' ? lineToFill(state, pos, draft.reference) : undefined
    if (line) decorations.push(Decoration.node(pos - line.nodeSize, pos, { class: 'editor-ai-filled' }))
    decorations.push(Decoration.widget(pos, (view) => {
      const document = view.dom.ownerDocument
      const body = document.createElement('div')
      body.className = 'editor-ai-live'
      body.contentEditable = 'false'
      body.append(DOMSerializer.fromSchema(view.state.schema).serializeFragment(live, { document }))
      return body
    }, { side: -1, ignoreSelection: true, key: `ai-draft-${draft.id}` }))
    decorations.push(draft.paused ? placeLine(pos, t('The AI was interrupted here')) : placeLine(pos, t('The AI is writing…'), true))
    return DecorationSet.create(state.doc, decorations)
  }
  if (decide) decorations.push(decision(pos, decide))
  if (draft.html.trim()) decorations.push(Decoration.widget(pos, (view) => {
    const doc = view.dom.ownerDocument
    const card = doc.createElement('div')
    card.className = 'editor-ai-block-change ' + (decide ? 'editor-ai-draft' : 'editor-ai-added')
    const body = doc.createElement('div')
    body.innerHTML = draft.html
    card.append(body)
    return card
  }, { side: -1, ignoreSelection: true, key: `ai-draft-${draft.id}` }))
  return DecorationSet.create(state.doc, decorations)
}

/** Takes a passage out, and the block with it when nothing else is left in there. */
function removal(state: EditorState, from: number, to: number) {
  const start = state.doc.resolve(from)
  const end = state.doc.resolve(to)
  if (start.sameParent(end) && start.parent.isTextblock && !start.parentOffset && end.parentOffset === start.parent.content.size
    && start.node(-1).canReplace(start.index(-1), start.indexAfter(-1))) {
    from = start.before()
    to = end.after()
  }
  const fits = !state.tr.maybeStep(new ReplaceStep(from, to, Slice.empty)).failed
  // A document always holds a block.
  return { from, to, slice: fits ? Slice.empty : new Slice(Fragment.from(state.schema.nodes.paragraph.create()), 0, 0) }
}

function prepareRevision(editor: Editor, revision: AiRevision, method: AiRevisionMethod,
  reference: AiReference | undefined, insertion: number,
) {
  if (!editor.isEditable || editor.view.composing || revision.markdown.length > PREVIEW_LIMIT) return
  const { doc, schema } = editor.state
  const location = revisionLocation(editor.state, method, reference, insertion)
  if (!location) return
  const { from, to, original } = location
  if (!revision.markdown.trim()) return original ? removal(editor.state, from, to) : undefined
  const parsed = parseMarkdown(revision.markdown, schema)
  if (!original) {
    const line = lineToFill(editor.state, from, reference)
    return { from: line ? from - line.nodeSize : from, to, slice: new Slice(parsed.content, 0, 0) }
  }

  const start = doc.resolve(from)
  const end = doc.resolve(to)
  if (start.sameParent(end) && start.parent.isTextblock) {
    if (parsed.childCount !== 1 || !parsed.firstChild?.isTextblock) {
      if (start.parent.type !== schema.nodes.paragraph || start.parentOffset !== 0 || end.parentOffset !== start.parent.content.size) return
      return { from: start.before(), to: end.after(), slice: new Slice(parsed.content, 0, 0) }
    }
    const content = start.parent.type.spec.code ? Fragment.from(schema.text(revision.markdown)) : parsed.firstChild.content
    return { from, to, slice: new Slice(content, 0, 0) }
  }
  const list = listSliceParent(doc, from, to, original)
  if (list && (parsed.childCount !== 1 || parsed.firstChild?.type !== list.type)) return
  const content = list ? parsed.firstChild!.content : parsed.content
  return { from, to, slice: new Slice(content, original.openStart, original.openEnd) }
}

let nextDraftPreview = 0

export function showAiRevisionPreview(editor: Editor, owner: symbol, revision: AiRevision, method: AiRevisionMethod,
  reference: AiReference | undefined, insertion: number, decide?: (accepted: boolean) => void,
) {
  const patch = prepareRevision(editor, revision, method, reference, insertion)
  if (!patch) return false
  const tr = editor.state.tr
  if (tr.maybeStep(new ReplaceStep(patch.from, patch.to, patch.slice)).failed || tr.doc.eq(editor.state.doc)) return false
  const anchor = reference?.anchor
  if (method === 'replace' && anchor !== undefined && showInlineChanges(editor, owner, anchor, patch, decide)) {
    return true
  }
  const draft: DraftPreview = {
    id: ++nextDraftPreview, html: aiAnswerHtml(revision.markdown, 0), method, reference, insertion,
  }
  editor.view.dispatch(editor.state.tr.setMeta(inlineSource, { owner, draft, decide } satisfies InlineSource).setMeta('addToHistory', false))
  return true
}

/** Shows text in its place while it is being written. The document itself changes only once it is complete. */
export function showAiStream(editor: Editor, owner: symbol, markdown: string, method: AiRevisionMethod,
  reference: AiReference | undefined, insertion: number, paused = false,
) {
  if (editor.isDestroyed || editor.view.composing || !revisionLocation(editor.state, method, reference, insertion)) return
  const { view } = editor
  const scroller = view.dom.closest('.editor-scroll')
  const bottom = () => view.dom.querySelector('.editor-ai-live')?.getBoundingClientRect().bottom
  const edge = () => scroller!.getBoundingClientRect().bottom - 24
  const before = scroller ? bottom() : undefined
  // Follow the text unless the reader scrolled away from its end or is working in the document.
  const follows = !!scroller && !view.hasFocus() && (before === undefined || before <= edge() + 24)
  let live: Fragment
  try { live = parseMarkdown(markdown, editor.schema).content } catch { return }
  view.dispatch(editor.state.tr.setMeta(inlineSource, { owner, draft: { id: ++nextDraftPreview, html: '', live, paused, method, reference, insertion } } satisfies InlineSource)
    .setMeta('addToHistory', false))
  if (!follows) return
  if (before === undefined) view.dom.querySelector('.editor-ai-live')?.scrollIntoView?.({ block: 'nearest' })
  scroller.scrollTop += Math.max(0, (bottom() ?? 0) - edge())
}

/** Where everything that the AI refers to was when its document was closed. */
export type AiPlaces = { doc: DocumentNode; ranges: { id: number; from: number; to: number; written?: boolean }[] }

/** `written` are the answers in the document. They count even if the reader changed them. */
export function leaveAiPlaces(editor: Editor, written: readonly number[] = []): AiPlaces {
  const { state } = editor
  return { doc: state.doc, ranges: [...anchors.getState(state) ?? []].flatMap(([id, { from, to }]) => written.includes(id) || resolveAnchor(state, id) ? [{ id, from, to, written: written.includes(id) }] : []) }
}

/** The same from an earlier session. Undefined when the document cannot be read any more. */
export function readAiPlaces(editor: Editor, doc: unknown, ranges: AiPlaces['ranges']): AiPlaces | undefined {
  try { return { doc: editor.schema.nodeFromJSON(doc), ranges } } catch { return }
}

/** Finds the places again in the document that was opened anew. Passages that changed meanwhile are left out. */
export function returnAiPlaces(editor: Editor, { doc: old, ranges }: AiPlaces) {
  const { doc, tr } = editor.state
  // Saving drops blank lines at the end, and other apps may have changed the file.
  const start = old.content.findDiffStart(doc.content)
  let end = start === null ? null : old.content.findDiffEnd(doc.content as never)
  if (start !== null && end) {
    const overlap = start - Math.min(end.a, end.b)
    if (overlap > 0) end = { a: end.a + overlap, b: end.b + overlap }
  }
  const add = ranges.flatMap(({ id, from, to, written }): [number, Anchor][] => {
    let range: { from: number; to: number } | undefined
    if (start === null || !end || to <= start) range = { from, to }
    else if (from >= end.a) range = { from: from + end.b - end.a, to: to + end.b - end.a }
    // Saving can write an answer a little differently. It is still the same answer.
    else if (written && from <= start && to >= end.a) range = { from, to: to + end.b - end.a }
    else if (from === to) {
      const pos = doc.resolve(Math.min(start, doc.content.size))
      const depth = blockDepth(pos)
      const at = depth ? pos.after(depth) : pos.pos
      range = { from: at, to: at }
    }
    return range && range.to <= doc.content.size ? [[id, { ...range, original: doc.slice(range.from, range.to) }]] : []
  })
  editor.view.dispatch(tr.setMeta(anchors, { add } satisfies AnchorEdit).setMeta('addToHistory', false))
}

/** Draws what an answer changed into the document. Nothing is written until the reader restores the original. */
export function showAiDifferences(editor: Editor, owner: symbol, undo: AiUndo) {
  const { state } = editor
  const range = writtenRange(state, undo.anchor)
  if (!range || editor.isDestroyed) return false
  const { from, to } = range
  const start = state.doc.resolve(from)
  const inline = start.sameParent(state.doc.resolve(to)) && start.parent.isTextblock
  const marks = comparePassage(undo.original, state.doc.slice(from, to), inline)
  const first = marks[0]
  if (!first) return false
  const tr = state.tr
  // From here on it is closed when the passage changes, because the differences would no longer be right.
  track(tr, from, to, undo.anchor)
  const compare = { marks, id: ++nextDraftPreview, anchor: undo.anchor }
  editor.view.dispatch(tr.setMeta(inlineSource, { owner, compare } satisfies InlineSource).setMeta('addToHistory', false))
  revealPlace(editor.view, from + (first.kind === 'removed' ? first.at : first.from))
  return true
}

export function hasAiRevisionPreview(editor: Editor, owner: symbol) {
  if (editor.isDestroyed || !editor.isEditable) return false
  const { state } = editor
  const source = inlineSource.getState(state)
  if (!source || source.owner !== owner) return false
  if (source.compare) return !!resolveAnchor(state, source.compare.anchor)
  const draft = source.draft
  return !!(draft ? revisionLocation(state, draft.method, draft.reference, draft.insertion) : resolveAnchor(state, source.anchor))
}

export function clearAiRevisionPreview(editor: Editor, owner: symbol) {
  if (!editor.isDestroyed && inlineSource.getState(editor.state)?.owner === owner) {
    editor.view.dispatch(editor.state.tr.setMeta(inlineSource, null).setMeta('addToHistory', false))
  }
}

export function applyAiRevision(editor: Editor, revision: AiRevision, method: AiRevisionMethod,
  reference: AiReference | undefined, insertion: number,
) {
  const patch = prepareRevision(editor, revision, method, reference, insertion)
  if (patch) return change(editor, patch.from, patch.to, patch.slice, true, method === 'replace' ? reference?.anchor : undefined)
}

export function undoAiRevision(editor: Editor, undo: AiUndo) {
  if (!editor.isEditable || editor.view.composing) return false
  const range = resolve(editor, undo.anchor)
  return !!range && !!change(editor, range.from, range.to, undo.original, false, undo.reference)
}
