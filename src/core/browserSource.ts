import { getMarkRange } from '@tiptap/core'
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'

/** The link a side-browser page was opened from. Positions follow edits; the range clears once the link is gone. */
export type BrowserSource = { from: number; to: number; href: string }

const key = new PluginKey<BrowserSource | null>('browserSource')

function stillLinked(state: EditorState, source: BrowserSource) {
  const link = state.schema.marks.link
  if (!link || source.to <= source.from || source.to > state.doc.content.size) return false
  let linked = false
  state.doc.nodesBetween(source.from, source.to, (node) => {
    if (link.isInSet(node.marks)?.attrs.href === source.href) linked = true
    return !linked
  })
  return linked
}

export function browserSourcePlugin() {
  return new Plugin<BrowserSource | null>({
    key,
    state: {
      init: () => null,
      apply(tr, value, _old, state) {
        const meta = tr.getMeta(key) as BrowserSource | null | undefined
        if (meta !== undefined) return meta
        if (!value || !tr.docChanged) return value
        const next = { ...value, from: tr.mapping.map(value.from, 1), to: tr.mapping.map(value.to, -1) }
        return stillLinked(state, next) ? next : null
      },
    },
    props: {
      decorations(state) {
        const source = key.getState(state)
        return source ? DecorationSet.create(state.doc, [Decoration.inline(source.from, source.to, { class: 'editor-browser-source' })]) : null
      },
    },
  })
}

/** The whole link around a position inside it (from posAtDOM on the clicked link). */
export function linkRangeAt(state: EditorState, pos: number): BrowserSource | undefined {
  const link = state.schema.marks.link
  if (!link || pos < 0 || pos > state.doc.content.size) return
  const $pos = state.doc.resolve(pos)
  const range = getMarkRange($pos, link)
  if (!range) return
  const href = link.isInSet(state.doc.nodeAt(range.from)?.marks ?? [])?.attrs.href
  return typeof href === 'string' ? { ...range, href } : undefined
}

export const browserSource = (state: EditorState) => key.getState(state) ?? undefined

export function setBrowserSource(view: EditorView, source: BrowserSource | null) {
  if (view.isDestroyed) return
  view.dispatch(view.state.tr.setMeta(key, source && stillLinked(view.state, source) ? source : null).setMeta('addToHistory', false))
}

/** Scrolls to the source link, selects it and gives the editor focus. */
export function revealBrowserSource(view: EditorView) {
  const source = browserSource(view.state)
  if (!source) return false
  const { tr } = view.state
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, source.from, source.to)).scrollIntoView())
  view.focus()
  return true
}
