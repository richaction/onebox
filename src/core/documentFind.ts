import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'

type Hit = { from: number; to: number }
type Results = { query: string; hits: Hit[]; index: number; highlights: DecorationSet }
const key = new PluginKey<Results>('onebox-document-find')
const empty: Results = { query: '', hits: [], index: -1, highlights: DecorationSet.empty }

// Search the model so offscreen paragraphs and phrases split across formatting marks also match.
function scan(doc: Node, query: string, anchor = 0): Results {
  if (!query) return empty
  const hits: Hit[] = []
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    const text = node.textBetween(0, node.content.size, '', '\ufffc')
    for (const match of text.matchAll(pattern)) {
      const from = pos + 1 + match.index
      hits.push({ from, to: from + match[0].length })
    }
    return false
  })
  const index = hits.length ? Math.max(0, hits.findIndex(hit => hit.from >= anchor)) : -1
  const highlights = DecorationSet.create(doc, hits.map(hit => Decoration.inline(hit.from, hit.to, { class: 'md-hit' })))
  return { query, hits, index, highlights }
}

export const findResults = (view: EditorView) => key.getState(view.state) ?? empty

export function documentFindPlugin() {
  return new Plugin<Results>({
    key,
    state: {
      init: () => empty,
      apply(tr, previous) {
        const next: Results | undefined = tr.getMeta(key)
        if (next) return next
        if (!tr.docChanged || !previous.query) return previous
        return scan(tr.doc, previous.query, tr.mapping.map(previous.hits[previous.index]?.from ?? 0))
      },
    },
    props: {
      decorations(state) {
        const { hits, index, highlights } = key.getState(state)!
        const hit = hits[index]
        return hit ? highlights.add(state.doc, [Decoration.inline(hit.from, hit.to, { class: 'md-hit-current' })]) : null
      },
    },
  })
}

export function findInDocument(view: EditorView, query: string, step = 0, from?: number) {
  if (view.isDestroyed) return
  const previous = findResults(view)
  const { tr } = view.state
  const result = previous.query === query && from === undefined ? previous : scan(tr.doc, query, from)
  const count = result.hits.length
  const index = count ? (result.index + count + step) % count : -1
  const hit = result.hits[index]
  // A collapsed caret mounts the destination without selecting text for replacement.
  if (hit) tr.setSelection(TextSelection.create(tr.doc, hit.from))
  view.dispatch(tr.setMeta(key, { ...result, index }).setMeta('addToHistory', false))
  if (hit) view.dom.querySelector('.md-hit-current')?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
}
