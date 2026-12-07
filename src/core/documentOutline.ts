import type { Node } from '@tiptap/pm/model'

export interface OutlineHeading {
  pos: number
  title: string
  level: number
}

interface DocumentSummary {
  words: number
  headings: OutlineHeading[]
}

const summaries = new WeakMap<Node, DocumentSummary>()
const words = /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+(?:['’](?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+)*/gu

// ProseMirror reuses untouched nodes. Cache summaries with relative positions so
// inserting text before a large section only shifts its heading offsets.
export function summarizeDocument(node: Node): DocumentSummary {
  const cached = summaries.get(node)
  if (cached) return cached
  const summary: DocumentSummary = { words: 0, headings: [] }
  if (node.isTextblock) {
    const text = node.textBetween(0, node.content.size, '', ' ')
    summary.words = text.match(words)?.length ?? 0
    if (node.type.name === 'heading' && text.trim()) {
      summary.headings.push({ pos: 0, title: text.trim(), level: node.attrs.level })
    }
  } else {
    const inset = node.type === node.type.schema.topNodeType ? 0 : 1
    node.forEach((child, offset) => {
      const section = summarizeDocument(child)
      summary.words += section.words
      for (const heading of section.headings) {
        summary.headings.push({ ...heading, pos: inset + offset + heading.pos })
      }
    })
  }
  summaries.set(node, summary)
  return summary
}
