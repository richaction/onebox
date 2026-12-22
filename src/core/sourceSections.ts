import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { t } from '../i18n'

type Block = { pos: number; end: number }
type Article = Block & { body: Block[]; preview: string }
type Sections = { articles: Article[]; closed: Set<number>; decorations: DecorationSet }
const key = new PluginKey<Sections>('onebox-source-sections')

// Recognize the original paragraph bylines too, without rewriting existing notes.
function articlesIn(doc: Node) {
  const articles: Article[] = []
  let current: Article | undefined
  doc.descendants((node, pos) => {
    const kind = node.type.name
    if (kind === 'viewportGroup') return true
    const end = pos + node.nodeSize
    if ((kind === 'paragraph' || kind === 'heading') && node.childCount > 1 &&
        /^(来源：|Source · )$/.test(node.firstChild?.text ?? '') &&
        node.child(1).marks.some(mark => mark.type.name === 'link')) {
      current = { pos, end, body: [], preview: '' }
      articles.push(current)
    } else if (kind === 'heading' || kind === 'horizontalRule') {
      current = undefined
    } else if (current) {
      current.body.push({ pos, end })
      if (!current.preview && node.isTextblock) current.preview = node.textBetween(0, Math.min(80, node.content.size)).trim()
    }
    return false
  })
  return articles.filter(article => article.body.length)
}

function control(pos: number, collapsed: boolean, all = false) {
  return Decoration.widget(pos, (view, getPos) => {
    const button = document.createElement('button')
    button.className = all ? 'md-fold-all' : 'md-fold'
    button.type = 'button'
    button.title = all ? t(collapsed ? 'Expand all articles' : 'Collapse all articles')
      : t(collapsed ? 'Expand article' : 'Collapse article')
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-expanded', String(!collapsed))
    if (all) button.textContent = button.title
    button.onmousedown = event => event.preventDefault()
    button.onclick = event => {
      event.preventDefault()
      const at = getPos()
      if (at === undefined) return
      const { state } = view
      const targets = key.getState(state)!.articles.filter(article => all || article.pos === at - 1)
      const tr = state.tr.setMeta(key, { targets, collapse: !collapsed }).setMeta('addToHistory', false)
      const active = targets.find(article => inside(article, state.selection.head))
      if (!collapsed && active) tr.setSelection(TextSelection.create(state.doc, active.pos + 1))
      view.dispatch(tr)
    }
    return button
  }, { key: 'fold-' + all + '-' + collapsed, side: -1, marks: [], ignoreSelection: true, stopEvent: () => true })
}

function inside(article: Article, pos: number) {
  return pos >= article.end && pos < article.body[article.body.length - 1].end
}

function decorate(doc: Node, articles: Article[], closed: Set<number>): Sections {
  const decorations: Decoration[] = []
  for (const article of articles) {
    const { pos, end, body, preview } = article
    const folded = closed.has(pos)
    decorations.push(Decoration.node(pos, end, {
      class: 'md-source-heading', ...(folded && preview ? { 'data-preview': preview } : {}),
    }), control(pos + 1, folded))
    if (folded) for (const block of body) {
      decorations.push(Decoration.node(block.pos, block.end, { class: 'md-source-hidden' }))
    }
  }
  if (articles.length > 1) decorations.push(control(articles[0].end - 1, closed.size === articles.length, true))
  return { articles, closed, decorations: DecorationSet.create(doc, decorations) }
}

export function sourceSectionsPlugin() {
  return new Plugin<Sections>({
    key,
    state: {
      init: (_, state) => decorate(state.doc, articlesIn(state.doc), new Set()),
      apply(tr, previous) {
        const action: { targets: Article[]; collapse: boolean } | undefined = tr.getMeta(key)
        if (!tr.docChanged && !action && !(tr.selectionSet && previous.closed.size)) return previous
        const articles = tr.docChanged ? articlesIn(tr.doc) : previous.articles
        const closed = new Set(previous.closed)
        if (tr.docChanged && closed.size) {
          const bylinePositions = new Set(articles.map(article => article.pos))
          closed.clear()
          for (const pos of previous.closed) {
            const mapped = tr.mapping.mapResult(pos)
            if (!mapped.deleted && bylinePositions.has(mapped.pos)) closed.add(mapped.pos)
          }
        }
        if (action) {
          for (const { pos } of action.targets) {
            if (action.collapse) closed.add(pos)
            else closed.delete(pos)
          }
        } else if (tr.selectionSet) {
          // Find, keyboard navigation and links must never leave a hidden caret.
          for (const article of articles) if (inside(article, tr.selection.head)) closed.delete(article.pos)
          if (!tr.docChanged && closed.size === previous.closed.size) return previous
        }
        return decorate(tr.doc, articles, closed)
      },
    },
    props: { decorations: state => key.getState(state)!.decorations },
  })
}
