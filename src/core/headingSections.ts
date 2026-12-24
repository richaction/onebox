import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { t } from '../i18n'

type Heading = { pos: number; level: number; from: number; to: number; update: boolean }
type Sections = { headings: Heading[]; closed: Set<number>; decorations: DecorationSet }
const key = new PluginKey<Sections>('onebox-heading-sections')

// A heading owns all following blocks up to the next heading of equal or higher rank.
// Viewport groups are transparent. Headings nested in lists or quotes are not document headings.
function outline(doc: Node) {
  const headings: Heading[] = []
  const stack: Heading[] = []
  let end = 0
  doc.descendants((node, pos) => {
    if (node.type.name === 'viewportGroup') return true
    if (node.type.name === 'heading') {
      const level = node.attrs.level
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop()!.to = end
      const update = level === 2 && /^\d{4}-\d{2}-\d{2} · (学习更新|Learning updates)$/.test(node.textContent)
      const heading = { pos, level, from: pos + node.nodeSize, to: doc.content.size, update }
      headings.push(heading)
      stack.push(heading)
    }
    end = pos + node.nodeSize
    // The note below the update may start with plain paragraphs and have no heading of its own.
    if (node.type.name === 'horizontalRule' && stack.at(-1)?.update) stack.pop()!.to = end
    return false
  })
  for (const heading of stack) heading.to = end
  return headings.filter(heading => heading.from < heading.to)
}

const inside = (heading: Heading, pos: number) => pos >= heading.from && pos < heading.to

function control(pos: number, collapsed: boolean) {
  return Decoration.widget(pos + 1, (view, getPos) => {
    const button = document.createElement('button')
    button.className = 'md-fold'
    button.type = 'button'
    button.title = t(collapsed ? 'Expand heading' : 'Collapse heading')
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-expanded', String(!collapsed))
    button.onmousedown = event => event.preventDefault()
    button.onclick = event => {
      event.preventDefault()
      const at = getPos()
      if (at === undefined) return
      const { state } = view
      const heading = key.getState(state)!.headings.find(h => h.pos === at - 1)
      if (!heading) return
      const tr = state.tr.setMeta(key, heading.pos).setMeta('addToHistory', false)
      if (!collapsed && (inside(heading, state.selection.head) || inside(heading, state.selection.anchor))) {
        tr.setSelection(TextSelection.create(state.doc, at))
      }
      view.dispatch(tr)
    }
    return button
  }, { key: 'fold-' + collapsed, side: -1, marks: [], ignoreSelection: true, stopEvent: () => true })
}

function decorate(doc: Node, headings: Heading[], closed: Set<number>): Sections {
  const decorations: Decoration[] = []
  let hiddenUntil = 0
  for (const { pos, from, to } of headings) {
    if (pos < hiddenUntil) continue
    const folded = closed.has(pos)
    decorations.push(control(pos, folded))
    if (!folded) continue
    hiddenUntil = to
    doc.nodesBetween(from, to, (node, at) => {
      const end = at + node.nodeSize
      if (node.type.name === 'viewportGroup' && (at + 1 < from || end - 1 > to)) return true
      decorations.push(Decoration.node(at, end, { class: 'md-heading-hidden' }))
      return false
    })
  }
  return { headings, closed, decorations: DecorationSet.create(doc, decorations) }
}

export function headingSectionsPlugin() {
  return new Plugin<Sections>({
    key,
    state: {
      init: (_, state) => decorate(state.doc, outline(state.doc), new Set()),
      apply(tr, previous) {
        const toggle: number | undefined = tr.getMeta(key)
        if (!tr.docChanged && toggle === undefined && !(tr.selectionSet && previous.closed.size)) return previous
        const headings = tr.docChanged ? outline(tr.doc) : previous.headings
        const closed = new Set(previous.closed)
        if (tr.docChanged && closed.size) {
          const positions = new Set(headings.map(heading => heading.pos))
          closed.clear()
          for (const pos of previous.closed) {
            const mapped = tr.mapping.mapResult(pos)
            if (!mapped.deleted && positions.has(mapped.pos)) closed.add(mapped.pos)
          }
        }
        if (toggle !== undefined) {
          if (!closed.delete(toggle)) closed.add(toggle)
        } else if (tr.selectionSet) {
          // Reveal all ancestors when a search match or caret moves into a folded section.
          for (const heading of headings) if (inside(heading, tr.selection.head)) closed.delete(heading.pos)
          if (!tr.docChanged && closed.size === previous.closed.size) return previous
        }
        return decorate(tr.doc, headings, closed)
      },
    },
    props: { decorations: state => key.getState(state)!.decorations },
  })
}
