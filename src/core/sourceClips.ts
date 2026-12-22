import type { Editor, JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import { Selection } from '@tiptap/pm/state'
import { postLink, type SearchItem } from '../io/siteSearch'

// Only the current insertion needs the displayed source. Never serialize it with the clip.
export type SourceClip = SearchItem & { passage?: { text: string; from: number } }
type Block = { node: Node; pos: number }
type Span = { from: number; to: number }
const locations = new WeakMap<Node, number>()

function identity(href: string) {
  return postLink(href) ?? (/^https:\/\/(?:www|zhuanlan)\.zhihu\.com\//.test(href) ? href.split(/[?#]/)[0] : href)
}

function sectionFor(doc: Node, href: string) {
  const id = identity(href)
  const body: Block[] = []
  let heading: Block | undefined
  let done = false
  doc.descendants((node, pos) => {
    if (done) return false
    if (node.type.name === 'viewportGroup') return true
    const legacy = node.type.name === 'paragraph' && /^(来源：|Source · )$/.test(node.firstChild?.text ?? '') &&
      node.childCount > 1 && node.child(1).marks.some(mark => mark.type.name === 'link')
    if (legacy || node.type.name === 'heading') {
      if (heading) done = true
      else if (legacy || node.attrs.level === 2) {
        node.forEach(child => {
          const link = child.marks.find(mark => mark.type.name === 'link')
          if (link && identity(link.attrs.href) === id) heading = { node, pos }
        })
      }
    } else if (heading) body.push({ node, pos })
    return false
  })
  return heading && { heading, body }
}

// Reconstruct clip order from plain Markdown after reopen. Keep manual edits,
// formatting and attachments in place. Live node positions disambiguate repeated text.
function previousClips(body: Block[], text: string) {
  const clips: (Block & Span)[] = []
  let cursor = 0
  for (const { node, pos } of body) {
    if (node.type.name !== 'paragraph' || node.childCount !== 1 || !node.firstChild?.isText || node.firstChild.marks.length) continue
    const value = node.textContent
    const known = locations.get(node)
    const from = known !== undefined && text.startsWith(value, known) ? known : text.indexOf(value, cursor)
    if (from < cursor) continue
    cursor = from + value.length
    clips.push({ node, pos, from, to: cursor })
  }
  return clips
}

export function insertSourceClip(editor: Editor, item: SourceClip, blocks: JSONContent[]) {
  const { doc, schema, tr } = editor.state
  const section = sectionFor(doc, item.href)
  const text = item.passage?.text ?? item.excerpt
  const start = item.passage?.from ?? 0
  const lines: Span[] = []
  for (const match of item.excerpt.matchAll(/[^\n]+/g)) {
    if (!match[0].trim()) continue
    const from = start + match.index
    lines.push({ from, to: from + match[0].length })
  }
  const nodes = blocks.map(block => schema.nodeFromJSON(block))
  let target: number
  if (!section) {
    target = doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && !doc.firstChild.content.size ? 0 : doc.content.size
    lines.forEach((line, index) => locations.set(nodes[index + 1], line.from))
    tr.replaceWith(target, doc.content.size, nodes)
    target = tr.doc.content.size
  } else {
    const { heading, body } = section
    const first = heading.pos + heading.node.nodeSize
    const existing = previousClips(body, text)
    const last = existing.at(-1)
    const tail = last ? last.pos + last.node.nodeSize : first
    const edits = new Map<number, { end: number; nodes: Node[] }>()
    const edit = (pos: number) => {
      if (!edits.has(pos)) edits.set(pos, { end: pos, nodes: [] })
      return edits.get(pos)!
    }
    // Both lists are in reading order. Coalesce overlapping selections within
    // a paragraph, never filling a gap the reader deliberately left out.
    let cursor = 0
    target = first
    for (const line of lines) {
      while (cursor < existing.length && existing[cursor].to < line.from) cursor++
      const next = existing[cursor]
      target = next?.pos ?? tail
      if (next && next.from <= line.from && next.to >= line.to) continue
      let { from, to } = line
      while (cursor < existing.length && existing[cursor].from <= to) {
        const old = existing[cursor++]
        from = Math.min(from, old.from)
        to = Math.max(to, old.to)
        edit(old.pos).end = old.pos + old.node.nodeSize
      }
      const paragraph = schema.nodes.paragraph.create(null, schema.text(text.slice(from, to)))
      locations.set(paragraph, from)
      edit(target).nodes.push(paragraph)
    }
    const media = nodes.slice(lines.length + 1)
    if (media.length) {
      const end = body.at(-1)
      edit(end ? end.pos + end.node.nodeSize : first).nodes.push(...media)
    }
    // Apply a single undoable transaction, working backwards to keep positions stable.
    for (const [pos, change] of [...edits].sort(([a], [b]) => b - a)) {
      tr.replaceWith(pos, change.end, change.nodes)
    }
    if (heading.node.type.name === 'paragraph') tr.setNodeMarkup(heading.pos, schema.nodes.heading, { level: 2 })
    target = tr.mapping.map(target, -1)
  }
  tr.setSelection(Selection.near(tr.doc.resolve(target), section ? 1 : -1))
  editor.view.dispatch(closeHistory(tr).scrollIntoView())
}
