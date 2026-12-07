import { Fragment, type Node } from '@tiptap/pm/model'
import { NodeSelection, type EditorState, type Selection } from '@tiptap/pm/state'
import { closeHistory } from '@tiptap/pm/history'

// Use pairs at the end of a three-column gallery to avoid an orphaned tile.
export function pairedGalleryTail(count: number) {
  if (count < 2) return 0
  return [0, 4, 2][count % 3]
}

export function galleryImageCount(paragraph: Node) {
  if (paragraph.childCount < 2) return 0
  let count = 0
  for (let i = 0; i < paragraph.childCount; i++) {
    const child = paragraph.child(i)
    if (child.marks.length) return 0
    if (child.type.name === 'image') count++
    else if (!(child.type.name === 'hardBreak' || (child.isText && !child.text?.trim()))) return 0
  }
  return count >= 2 ? count : 0
}


function imagesInBlock(node: Node) {
  if (node.type.name !== 'paragraph') return
  if (node.childCount === 1 && node.firstChild?.type.name === 'image' && !node.firstChild.marks.length) return [node.firstChild]
  if (galleryImageCount(node)) return node.content.content.filter(n => n.type.name === 'image')
}

export function galleryAction(selection: Selection, hit?: number) {
  const { doc } = selection.$from
  const paragraphs: { pos: number; node: Node; images: Node[] }[] = []
  let valid = true
  if (!selection.empty && (hit === undefined || (hit >= selection.from && hit < selection.to))) {
    doc.nodesBetween(selection.from, selection.to, (node, pos) => {
      if (node.type.name === 'viewportGroup') return true
      const images = imagesInBlock(node)
      if (!images) valid = false
      else {
        let covered = true
        node.forEach((child, offset) => {
          const at = pos + 1 + offset
          if (child.type.name === 'image' && (at < selection.from || at + child.nodeSize > selection.to)) covered = false
        })
        if (covered) paragraphs.push({ pos, node, images })
        else valid = false
      }
      return false
    })
  }
  if (valid && paragraphs.length >= 2) {
    const first = paragraphs[0]
    const last = paragraphs[paragraphs.length - 1]
    return { kind: 'group' as const, from: first.pos, to: last.pos + last.node.nodeSize, images: paragraphs.flatMap(p => p.images) }
  }
  const point = doc.resolve(hit ?? selection.from)
  const node = point.parent
  if (node.type.name === 'paragraph' && galleryImageCount(node)) {
    return { kind: 'split' as const, from: point.before(), to: point.after(), images: imagesInBlock(node)! }
  }
}

export function changeGallery(state: EditorState, action: NonNullable<ReturnType<typeof galleryAction>>) {
  const { paragraph } = state.schema.nodes
  // One paragraph groups ordinary Markdown images. Separate paragraphs split
  // the group. A soft break between images also keeps the source easy to edit.
  const content = action.kind === 'group'
    ? [paragraph.create(null, action.images.flatMap((image, i) => i ? [state.schema.text('\n'), image] : [image]))]
    : action.images.map(image => paragraph.create(null, image))
  const tr = closeHistory(state.tr).replaceWith(action.from, action.to, Fragment.fromArray(content))
  const start = tr.mapping.map(action.from, -1)
  let first: number | undefined
  tr.doc.nodesBetween(start, tr.mapping.map(action.to, 1), (node, pos) => {
    if (first === undefined && node.type.name === 'image') first = pos
    return first === undefined
  })
  if (first !== undefined) tr.setSelection(NodeSelection.create(tr.doc, first))
  return tr
}
