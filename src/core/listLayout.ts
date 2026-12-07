import type { Node } from '@tiptap/pm/model'

// Immutable ProseMirror branches retain their result across edits and selections.
const outerWidths = new WeakMap<Node, number>()
const nestedWidths = new WeakMap<Node, number>()

export function listMarkerCharacters(node: Node, nested = false): number {
  const cache = nested ? nestedWidths : outerWidths
  const cached = cache.get(node)
  if (cached !== undefined) return cached

  let width = 2 // "1." or "a."
  if (node.type.name === 'orderedList') {
    const start = Number(node.attrs.start ?? 1)
    const last = start + node.childCount - 1
    if (nested && last >= 1) {
      for (let value = last; value > 26; value = Math.floor((value - 1) / 26)) width++
    } else {
      width = Math.max(width, String(last).length + 1)
    }
    if (!nested || start < 1) width = Math.max(width, String(start).length + 1)
  }
  const childNested = nested || node.type.name === 'listItem'
  node.forEach(child => {
    if (!child.isLeaf && !child.inlineContent) width = Math.max(width, listMarkerCharacters(child, childNested))
  })
  cache.set(node, width)
  return width
}
