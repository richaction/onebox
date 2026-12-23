// Places consecutive portrait videos side by side. This is presentation only: node
// decorations, so the Markdown keeps one paragraph per video. The decorations also reach
// off-screen placeholders, which therefore keep the same rows while scrolling.
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { isTallVideo, markedVideo } from './video'

const maxPerRow = 3

type Shapes = ReadonlyMap<string, number>
type RowsState = { shapes: Shapes; rows: DecorationSet }
const videoRowsKey = new PluginKey<RowsState>('onebox-video-rows')

/** Shares `count` videos out as evenly as possible: 4 become 2 + 2, not 3 + 1. */
export function rowSizes(count: number) {
  const rows = Math.ceil(count / maxPerRow)
  return Array.from({ length: rows }, (_, i) => Math.floor(count / rows) + (i < count % rows ? 1 : 0))
}

type Member = { from: number; to: number; ratio: number }

function layOut(doc: Node, shapes: Shapes) {
  if (![...shapes.values()].some(isTallVideo)) return DecorationSet.empty
  const decorations: Decoration[] = []
  let run: Member[] = []
  const finish = () => {
    if (run.length > 1) for (const size of rowSizes(run.length)) {
      const row = run.splice(0, size)
      const sum = row.reduce((total, member) => total + member.ratio, 0)
      row.forEach(({ from, to, ratio }, index) => decorations.push(Decoration.node(from, to, {
        class: 'video-row-item' + (index ? '' : ' video-row-start') + (index === size - 1 ? ' video-row-end' : ''),
        style: `--row-count: ${size}; --row-ratio: ${ratio}; --row-ratios: ${sum}`,
      })))
    }
    run = []
  }
  const visit = (parent: Node, start: number) => {
    parent.forEach((node, offset) => {
      const from = start + offset
      if (node.type.name === 'viewportGroup') {
        finish()
        visit(node, from + 1)
        finish()
        return
      }
      const asset = markedVideo(node)
      const ratio = asset && shapes.get(asset.href)
      // A width the reader chose is relative to the page, so that video keeps its own line.
      if (ratio && isTallVideo(ratio) && !asset.widthPercent) run.push({ from, to: from + node.nodeSize, ratio })
      else finish()
    })
  }
  visit(doc, 0)
  finish()
  return DecorationSet.create(doc, decorations)
}

export function videoRowsPlugin() {
  return new Plugin<RowsState>({
    key: videoRowsKey,
    state: {
      init: () => ({ shapes: new Map(), rows: DecorationSet.empty }),
      apply(tr, value) {
        const shapes = (tr.getMeta(videoRowsKey) as Shapes | undefined) ?? value.shapes
        if (shapes === value.shapes && !tr.docChanged) return value
        return { shapes, rows: layOut(tr.doc, shapes) }
      },
    },
    props: { decorations: state => videoRowsKey.getState(state)?.rows },
  })
}

/** Records a video's shape once its cover or header is known. */
export function reportVideoShape(view: EditorView, href: string, ratio: number) {
  const rounded = Math.round(ratio * 1000) / 1000
  const apply = () => {
    if (view.isDestroyed) return
    // Redrawing would interrupt an input method.
    if (view.composing) {
      view.dom.addEventListener('compositionend', () => setTimeout(apply), { once: true })
      return
    }
    const shapes = videoRowsKey.getState(view.state)?.shapes
    if (!shapes || shapes.get(href) === rounded) return
    view.dispatch(view.state.tr.setMeta(videoRowsKey, new Map(shapes).set(href, rounded)))
  }
  // A cached cover reports while the editor is still drawing.
  queueMicrotask(apply)
}
