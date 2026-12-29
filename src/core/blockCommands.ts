import { locale, t } from '../i18n'
import { Extension, InputRule, type Editor, type JSONContent, type ChainedCommands } from '@tiptap/core'
import { NodeSelection, Plugin, PluginKey, type EditorState, type Selection } from '@tiptap/pm/state'
import { canJoin } from '@tiptap/pm/transform'
import type { Node } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { markedVideo } from './video'
import { chartTemplates } from './chartTemplates'
import { unwrapMermaidFence } from './mermaidFence'

export interface MenuItem {
  label: string
  search: string
  icon: string
  shortcut?: string
  headingLevel?: 1 | 2 | 3 | 4
}

export interface CommandItem extends MenuItem {
  source?: { label: string; initial: string }
  run: (chain: ChainedCommands, source?: string) => ChainedCommands
}

const mac = /Mac/.test(navigator.platform)
export const shortcutLabel = (key: string) => (mac ? '⌘' : 'Ctrl+') + key

export const paragraphCommand: CommandItem = {
  label: t('Paragraph'), search: 'text plain paragraph 文本', icon: 'T', shortcut: shortcutLabel('T'),
  run: (chain) => chain.setParagraph(),
}

export const headingCommands = ([1, 2, 3, 4] as const).map((level): CommandItem => ({
  label: t('Heading {0}', locale === 'zh-CN' ? '一二三四'[level - 1] : level), search: `heading h${level} 标题${level}`,
  icon: `H${level}`, headingLevel: level, shortcut: '#'.repeat(level),
  run: (chain) => chain.setHeading({ level }),
}))

type ListKind = 'bullet' | 'ordered' | 'task'
const isList = (node: Node) => node.type.name === 'bulletList' || node.type.name === 'orderedList'

/** Items that all have a checkbox are tasks, whatever list they are in. */
function kindOf(list: Node, first = 0, last = list.childCount - 1): ListKind {
  for (let i = first; i <= last; i++) {
    if (list.child(i).attrs.checked === null) return list.type.name === 'orderedList' ? 'ordered' : 'bullet'
  }
  return 'task'
}

/** The innermost list that holds the whole selection, and the items to change: those selected, or all of them around a
 *  mere caret. */
function listAround(selection: Selection) {
  const { $from, $to, empty } = selection
  for (let depth = $from.sharedDepth($to.pos); depth > 0; depth--) {
    const node = $from.node(depth)
    if (!isList(node)) continue
    const list = { node, pos: $from.before(depth), first: 0, last: node.childCount - 1 }
    if (empty) return list
    list.first = $from.index(depth)
    // Selected rows end behind their last item, and a drag often ends before the first letter of the next one.
    const past = $to.depth === depth || ($to.parentOffset === 0 && $to.index(depth) > list.first)
    list.last = Math.max(list.first, $to.index(depth) - (past ? 1 : 0))
    return list
  }
}

/** Turns the selected items of a list into another kind, or with a caret the whole list. Of the same kind already, or
 *  outside of a list, this makes text of the selected items or a list of the selected text. */
function makeList(chain: ChainedCommands, kind: ListKind) {
  const type = kind === 'ordered' ? 'orderedList' : 'bulletList'
  return chain.command(({ tr, commands }) => {
    const list = listAround(tr.selection)
    if (!list || kindOf(list.node, list.first, list.last) === kind) {
      // A list of tasks can be numbered in the file. Its own command is the one that ends it.
      const ordered = list ? list.node.type.name === 'orderedList' : kind === 'ordered'
      if (!(ordered ? commands.toggleOrderedList() : commands.toggleBulletList())) return false
      if (list || kind !== 'task') return true
      const { from, to } = tr.selection
      tr.doc.nodesBetween(from, to, (node, pos) => {
        if (node.type.name === 'listItem' && node.attrs.checked === null) tr.setNodeAttribute(pos, 'checked', false)
      })
      return true
    }
    const { node, first, last } = list
    const place = (index: number) => { let at = list.pos + 1; for (let i = 0; i < index; i++) at += node.child(i).nodeSize; return at }
    const [start, end] = [place(first), place(last + 1)]
    // Lists further in keep their own kind.
    for (let i = first; i <= last; i++) {
      const { checked } = node.child(i).attrs
      const next = kind === 'task' ? checked ?? false : null
      if (checked !== next) tr.setNodeAttribute(place(i), 'checked', next)
    }
    // Bullets and tasks can stand in one list. Numbers need one of their own.
    if (node.type.name === type) return true
    if (last < node.childCount - 1) {
      tr.split(end)
      // The items behind keep the numbers they had.
      if (node.type.name === 'orderedList') tr.setNodeAttribute(end + 1, 'start', (node.attrs.start ?? 1) + last + 1)
    }
    let pos = list.pos
    if (first > 0) { tr.split(start); pos = start + 1 }
    tr.setNodeMarkup(pos, tr.doc.type.schema.nodes[type], null)
    // One list with its neighbours of the same kind, so that the numbers go on.
    for (const at of [pos + tr.doc.nodeAt(pos)!.nodeSize, pos]) {
      const { nodeBefore, nodeAfter } = tr.doc.resolve(at)
      if (nodeBefore && nodeAfter && nodeBefore.type === nodeAfter.type && kindOf(nodeBefore) === kindOf(nodeAfter) && canJoin(tr.doc, at)) tr.join(at)
    }
    return true
  })
}

export const listCommands: readonly CommandItem[] = [
  {
    label: t('Bulleted list'), search: 'bullet list 项目符号', icon: '☷', shortcut: '-',
    run: (chain) => makeList(chain, 'bullet'),
  },
  {
    label: t('Numbered list'), search: 'num numbered ordered list', icon: '≡', shortcut: '1.',
    run: (chain) => makeList(chain, 'ordered'),
  },
  {
    label: t('Task list'), search: 'todo task checklist 待办 [] [ ]', icon: '☑', shortcut: '- [ ]',
    run: (chain) => makeList(chain, 'task'),
  },
]

export const otherBlockCommands: readonly CommandItem[] = [
  {
    label: t('Blockquote'), search: 'quote blockquote', icon: '❝', shortcut: '>',
    run: (chain) => chain.toggleBlockquote(),
  },
  {
    label: t('Code block'), search: 'code fence', icon: '‹/›', shortcut: '```',
    run: (chain) => chain.toggleCodeBlock(),
  },
]

export const blockCommands = [paragraphCommand, ...headingCommands, ...listCommands, ...otherBlockCommands]

/** Listed with the block conversions in menus, but not a block type for the selection toolbar. */
export const dividerCommand: CommandItem = {
  label: t('Divider'), search: '分隔线 div divider rule', icon: '―', shortcut: '---',
  run: (chain) => chain.setHorizontalRule(),
}

function insertFence(chain: ChainedCommands, language: string, source: string) {
  return chain.insertContent({
    type: 'codeBlock', attrs: { language }, content: [{ type: 'text', text: source }],
  })
}

export const chartCommands: readonly CommandItem[] = chartTemplates.map(({ label, key, option }) => ({
  label, search: `图表 chart echarts ${key}`, icon: key,
  source: { label: t('ECharts {0} source', label), initial: JSON.stringify(option, null, 2) },
  run: (chain, source = JSON.stringify(option, null, 2)) => insertFence(chain, 'echarts', source),
}))

const mermaidExample = t('flowchart LR\n  A[Start] --> B[Process] --> C[Finish]')
export const mermaidCommand: CommandItem = {
  label: t('Mermaid diagram'), search: '流程图 时序 甘特 思维导图 diagram', icon: 'flowchart',
  source: { label: t('Mermaid source'), initial: mermaidExample },
  run: (chain, source = mermaidExample) => insertFence(chain, 'mermaid', unwrapMermaidFence(source) ?? source),
}

export const insertCommands: readonly CommandItem[] = [
  {
    label: t('Equation'), search: '公式 math latex katex', icon: '∑', shortcut: '$$',
    source: { label: t('LaTeX source'), initial: '' },
    run: (chain, source = '') => chain.insertContent({
      type: 'math', attrs: { display: true, latex: source.trim() },
    }),
  },
  {
    label: t('Table'), search: 'table grid', icon: '▦',
    run: (chain) => chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }),
  },
]

export const tableCommands: readonly CommandItem[] = [
  { label: t('Insert row above'), search: 'insert row above', icon: '↑', run: (chain) => chain.addRowBefore() },
  { label: t('Insert row below'), search: 'insert row below', icon: '↓', run: (chain) => chain.addRowAfter() },
  { label: t('Insert column left'), search: 'insert column left', icon: '←', run: (chain) => chain.addColumnBefore() },
  { label: t('Insert column right'), search: 'insert column right', icon: '→', run: (chain) => chain.addColumnAfter() },
  { label: t('Delete row'), search: 'delete row', icon: '−', run: (chain) => chain.deleteRow() },
  { label: t('Delete column'), search: 'delete column', icon: '−', run: (chain) => chain.deleteColumn() },
  { label: t('Delete table'), search: 'delete table', icon: '×', run: (chain) => chain.deleteTable() },
]

export function selectedBlock(selection: Selection) {
  if (selection instanceof NodeSelection && selection.node.isBlock && selection.node.type.name !== 'viewportGroup') {
    return { node: selection.node, from: selection.from, end: selection.to }
  }
  const { $from, to } = selection
  const blockDepth = $from.node(1)?.type.name === 'viewportGroup' ? 2 : 1
  for (let depth = $from.depth; depth >= blockDepth; depth--) {
    const node = $from.node(depth)
    if (depth !== blockDepth && node.type.name !== 'listItem') continue
    const from = $from.before(depth)
    const end = $from.after(depth)
    return to <= end ? { node, from, end } : undefined
  }
}

export const blockEditCommands: readonly CommandItem[] = [
  {
    label: t('Duplicate block'), search: 'duplicate block', icon: '⧉',
    run: (chain) => chain.command(({ tr, dispatch }) => {
      const block = selectedBlock(tr.selection)
      if (!block) return false
      if (dispatch) tr.insert(block.end, block.node)
      return true
    }),
  },
  {
    label: t('Delete block'), search: 'delete block', icon: '×',
    run: (chain) => chain.command(({ tr, dispatch }) => {
      const block = selectedBlock(tr.selection)
      if (!block) return false
      if (dispatch) tr.delete(block.from, block.end)
      return true
    }),
  },
]

/**
 * Range for inserting block content (a video or image paragraph) that splits a text block at its end.
 * Extends the range over trailing spaces so "前文 /视频" does not leave "前文 " behind.
 */
export function blockInsertionRange(doc: EditorState['doc'], range: { from: number; to: number }) {
  const $from = doc.resolve(range.from)
  const $to = doc.resolve(range.to)
  const parent = $to.parent
  if (!parent.isTextblock || parent.type.spec.code || $from.parent !== parent ||
    $to.parentOffset !== parent.content.size) return range
  const before = parent.textBetween(0, $from.parentOffset, undefined, '￼')
  const spaces = before.length - before.trimEnd().length
  return spaces ? { from: range.from - spaces, to: range.to } : range
}

export function endOfDocument(doc: EditorState['doc']) {
  const end = doc.content.size - (doc.lastChild?.type.name === 'viewportGroup' ? 1 : 0)
  return { from: end, to: end }
}

export function insertAttachmentBlocks(editor: Editor, range: { from: number; to: number }, content: JSONContent[]) {
  return editor.chain().insertContentAt(blockInsertionRange(editor.state.doc, range), content)
    .command(({ tr }) => {
      // Splitting a paragraph can move the insertion start. Select the first
      // imported object using the fitted replacement, including multi-photo posts.
      const map = tr.mapping.maps.at(-1)
      let first: number | undefined
      map?.forEach((_oldFrom, _oldTo, from, to) => {
        tr.doc.nodesBetween(from, to, (node, pos) => {
          if (first !== undefined) return false
          if (pos >= from && (markedVideo(node) || node.type.name === 'image')) first = pos
        })
      })
      if (first !== undefined) tr.setSelection(NodeSelection.create(tr.doc, first))
      return true
    }).run()
}

export function slashTrigger(state: EditorState, activeFrom?: number) {
  const { $from, empty } = state.selection
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null
  if (activeFrom !== undefined) {
    const length = $from.pos - activeFrom
    if (length < 1 || length > 33 || activeFrom < $from.start()) return null
    const text = $from.parent.textBetween(activeFrom - $from.start(), $from.parentOffset, '', '\ufffc')
    if (!/^\/[^/\ufffc\n]*$/u.test(text)) return null
    const code = state.schema.marks.code
    if (code && state.doc.rangeHasMark(activeFrom, $from.pos, code)) return null
    return { from: activeFrom, to: $from.pos, query: text.slice(1) }
  }
  // Read only one delimiter, the slash, and the maximum-length query.
  const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 34), $from.parentOffset, '', '\ufffc')
  const trigger = /(?:^|\s)\/([^/\s]{0,32})$/u.exec(before)
  if (!trigger) return null
  const query = trigger[1]
  const from = $from.pos - query.length - 1
  const code = state.schema.marks.code
  if (code && state.doc.rangeHasMark(from, $from.pos, code)) return null
  return { from, to: $from.pos, query }
}

const textHint = new PluginKey<boolean>('onebox-text-hint')

export function slashHintPlugin() {
  return new Plugin<boolean>({
    key: textHint,
    // Turned into text on purpose, an empty line says so until something else happens.
    state: { init: () => false, apply: (tr, shown) => tr.getMeta(textHint) === true || (shown && !tr.docChanged && !tr.selectionSet) },
    props: {
      decorations(state) {
        const { doc, selection } = state
        const { $from, empty } = selection
        if (!empty || $from.parent.type.name !== 'paragraph' || $from.parent.content.size) return null
        return DecorationSet.create(doc, [
          Decoration.node($from.before(), $from.after(), { 'data-slash-hint': this.getState(state) ? 'text' : '' }),
        ])
      },
    },
  })
}

export const MarkdownTaskInput = Extension.create({
  name: 'oneboxTaskInput',
  addInputRules() {
    return [new InputRule({
      find: /^\[([ xX])\] $/,
      handler: ({ state, range, match }) => {
        const $pos = state.doc.resolve(range.from)
        for (let depth = $pos.depth; depth > 0; depth--) {
          const item = $pos.node(depth)
          if (item.type.name !== 'listItem') continue
          state.tr.delete(range.from, range.to)
          state.tr.setNodeAttribute($pos.before(depth), 'checked', match[1] !== ' ')
          return
        }
        return null
      },
    })]
  },
})

const makeText = (editor: Editor) => {
  editor.commands.setParagraph()
  const { $from, empty } = editor.state.selection
  if (empty && $from.parent.type.name === 'paragraph' && !$from.parent.content.size) editor.view.dispatch(editor.state.tr.setMeta(textHint, true))
  return true
}

/**
 * ⌘1–⌘6 turn the current block into a heading of that level (again: back to text); ⌘T and ⌘0 make it
 * text. Tiptap's ⌘⌥1–⌘⌥6 and ⌘⌥0 (Notion's) keep working too.
 */
export const HeadingShortcuts = Extension.create({
  name: 'oneboxHeadingShortcuts',
  addKeyboardShortcuts() {
    const levels = [1, 2, 3, 4, 5, 6] as const
    return {
      ...Object.fromEntries(levels.map((level) => [`Mod-${level}`, () => this.editor.commands.toggleHeading({ level })])),
      'Mod-0': () => makeText(this.editor),
      'Mod-t': () => makeText(this.editor),
    }
  },
})

export const ViewportGroupEditing = Extension.create({
  name: 'oneboxViewportGroupEditing',
  priority: 1100,
  addKeyboardShortcuts() {
    const joinAcrossGroup = (before: boolean) => this.editor.commands.command(({ tr }) => {
      const { empty, $from } = tr.selection
      if (!empty || $from.depth !== 2 || $from.node(1).type.name !== 'viewportGroup') return false
      const group = $from.node(1)
      const edge = before
        ? $from.index(1) === 0 && $from.parentOffset === 0
        : $from.index(1) === group.childCount - 1 && $from.parentOffset === $from.parent.content.size
      if (!edge || !$from.parent.isTextblock) return false
      const boundary = before ? $from.before(1) : $from.after(1)
      if (!canJoin(tr.doc, boundary)) return false
      tr.join(boundary)
      const innerBoundary = boundary - 1
      if (canJoin(tr.doc, innerBoundary)) tr.join(innerBoundary)
      return true
    })
    return {
      Backspace: () => joinAcrossGroup(true),
      Delete: () => joinAcrossGroup(false),
    }
  },
})
