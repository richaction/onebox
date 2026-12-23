// Gallery mode presents a document's images, animations and videos, and nothing else. It is a view of
// the same ProseMirror document, so every gallery edit is an ordinary transaction:
// undo, autosave and external-change detection behave exactly as in the editor.
import type { Node } from '@tiptap/pm/model'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { GalleryLayout } from './markdown'
import { galleryImageCount } from './imageGallery'
import { markedVideo, type VideoAttachment } from './video'

export type GalleryItem =
  | { kind: 'image'; key: string; pos: number; src: string; alt: string; animation?: VideoAttachment }
  | { kind: 'video'; key: string; pos: number; asset: VideoAttachment }

/** Whether a paragraph holds only images: one standalone image or a 「组合为网格」 group. */
function imageParagraph(node: Node) {
  if (node.type.name !== 'paragraph') return false
  if (node.childCount === 1) return node.firstChild!.type.name === 'image' && !node.firstChild!.marks.length
  return galleryImageCount(node) > 0
}

/** The document's images, animations and videos, in document order. Keys are stable across unrelated edits. */
export function galleryItems(doc: Node): GalleryItem[] {
  const items: GalleryItem[] = []
  const seen = new Map<string, number>()
  const key = (base: string) => {
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    return n ? `${base}#${n}` : base
  }
  const visit = (node: Node, pos: number) => {
    if (node.type.name === 'viewportGroup') {
      node.forEach((child, offset) => visit(child, pos + 1 + offset))
      return
    }
    const asset = markedVideo(node)
    if (asset?.animated) {
      items.push({ kind: 'image', key: key('a:' + asset.href), pos: pos + 1, src: asset.href, alt: asset.caption ? asset.name : '', animation: asset })
      return
    }
    if (asset) {
      items.push({ kind: 'video', key: key('v:' + asset.href), pos, asset })
      return
    }
    if (imageParagraph(node)) {
      node.forEach((child, offset) => {
        if (child.type.name !== 'image') return
        const src = child.attrs.src as string
        items.push({ kind: 'image', key: key('i:' + src), pos: pos + 1 + offset, src, alt: child.attrs.alt ?? '' })
      })
    }
  }
  doc.forEach((node, offset) => visit(node, offset))
  return items
}

/** Whether to offer gallery mode: two or more images, animations or videos. */
export const suggestsGallery = (doc: Node) => galleryItems(doc).length >= 2

export const setGallery = (state: EditorState, layout: GalleryLayout | null): Transaction =>
  state.tr.setDocAttribute('gallery', layout)

export function setImageAlt(state: EditorState, pos: number, alt: string) {
  const node = state.doc.nodeAt(pos)
  if (node?.type.name !== 'image') return
  return state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, alt })
}

/** Moves the video block at `from` right before or `after` the one at `to`. */
export function moveVideo(state: EditorState, from: number, to: number, after: boolean) {
  const video = state.doc.nodeAt(from)
  const target = state.doc.nodeAt(to)
  if (from === to || !video || !target || !markedVideo(video) || !markedVideo(target)) return
  const tr = state.tr.insert(after ? to + target.nodeSize : to, video)
  return tr.delete(tr.mapping.map(from, 1), tr.mapping.map(from + video.nodeSize, -1))
}

/**
 * Moves the image at `from` next to the image at `to` (`after` it or before it).
 * Inside a grid the image joins the grid; next to a standalone image it becomes
 * its own paragraph. The source paragraph disappears when it had only this image.
 */
export function moveImage(state: EditorState, from: number, to: number, after: boolean) {
  const { doc, schema } = state
  const image = doc.nodeAt(from)
  const target = doc.nodeAt(to)
  if (from === to || !image || !target) return
  const motion = markedVideo(doc.resolve(from).parent)?.animated
  if (!motion && image.type.name !== 'image') return
  if (!markedVideo(doc.resolve(to).parent)?.animated && target.type.name !== 'image') return
  const tr = state.tr
  const $to = doc.resolve(to)
  const separator = () => schema.text('\n')
  if (!motion && galleryImageCount($to.parent)) {
    if (after) tr.insert(to + target.nodeSize, [separator(), image])
    else tr.insert(to, [image, separator()])
  } else {
    tr.insert(after ? $to.after() : $to.before(), schema.nodes.paragraph.create(null, image))
  }
  // Remove the original: its whole paragraph when alone, otherwise it and one separator.
  const $from = doc.resolve(from)
  const source = $from.parent
  let start = from
  let end = from + image.nodeSize
  if (source.childCount === 1) {
    start = $from.before()
    end = $from.after()
  } else {
    const index = $from.index()
    const next = source.maybeChild(index + 1)
    const previous = index > 0 ? source.child(index - 1) : null
    if (next?.isText && !next.text?.trim()) end += next.nodeSize
    else if (previous?.isText && !previous.text?.trim()) start -= previous.nodeSize
  }
  tr.delete(tr.mapping.map(start, 1), tr.mapping.map(end, -1))
  return tr
}
