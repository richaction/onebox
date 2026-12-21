import { t } from '../i18n'
// Gallery mode presents an image-heavy document as a photo grid. It is a view of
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
  | { kind: 'heading'; key: string; pos: number; text: string; level: number }
  | { kind: 'text'; key: string; pos: number; text: string }
  | { kind: 'other'; key: string; pos: number; label: string }

const otherLabels: Readonly<Record<string, string>> = {
  table: t('Table'), codeBlock: t('Code'), blockquote: t('Blockquote'), bulletList: t('List'), orderedList: t('List'),
  footnoteDefinition: t('Footnote'),
}

function otherLabel(node: Node) {
  if (node.type.name === 'codeBlock' && /^(mermaid|echarts)$/u.test(node.attrs.language ?? '')) return t('Chart')
  if (node.type.name === 'paragraph') {
    if (node.childCount === 1 && node.firstChild?.type.name === 'math') return t('Equation')
  }
  return otherLabels[node.type.name] ?? t('Content')
}

/** Whether a paragraph holds only images: one standalone image or a 「组合为网格」 group. */
function imageParagraph(node: Node) {
  if (node.type.name !== 'paragraph') return false
  if (node.childCount === 1) return node.firstChild!.type.name === 'image' && !node.firstChild!.marks.length
  return galleryImageCount(node) > 0
}

/** The document as gallery entries, in document order. Keys are stable across unrelated edits. */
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
      return
    }
    if (node.type.name === 'heading') {
      const text = node.textContent.trim()
      if (text) items.push({ kind: 'heading', key: key('h:' + text), pos, text, level: node.attrs.level })
      return
    }
    if (node.type.name === 'horizontalRule') return
    if (node.type.name === 'paragraph' && !(node.childCount === 1 && node.firstChild?.type.name === 'math')) {
      const text = node.textContent.trim()
      if (text) items.push({ kind: 'text', key: key('t:' + text), pos, text })
      return
    }
    items.push({ kind: 'other', key: key('o:' + pos), pos, label: otherLabel(node) })
  }
  doc.forEach((node, offset) => visit(node, offset))
  return items
}

/** Image count and share of image paragraphs among content blocks, for the gallery hint. */
export function imageShare(doc: Node) {
  let images = 0
  let imageBlocks = 0
  let blocks = 0
  const visit = (node: Node) => {
    if (node.type.name === 'viewportGroup') return node.forEach(visit)
    if (node.type.name === 'heading' || node.type.name === 'horizontalRule') return
    if (node.type.name === 'paragraph' && !node.textContent.trim() && !node.childCount) return
    blocks++
    if (markedVideo(node)?.animated) {
      imageBlocks++
      images++
    } else if (imageParagraph(node)) {
      imageBlocks++
      node.forEach(child => { if (child.type.name === 'image') images++ })
    }
  }
  doc.forEach(visit)
  return { images, share: blocks ? imageBlocks / blocks : 0 }
}

/** Whether to suggest gallery mode: at least 6 images and over 70% image paragraphs. */
export const suggestsGallery = (doc: Node) => {
  const { images, share } = imageShare(doc)
  return images >= 6 && share > 0.7
}

export const setGallery = (state: EditorState, layout: GalleryLayout | null): Transaction =>
  state.tr.setDocAttribute('gallery', layout)

export function setImageAlt(state: EditorState, pos: number, alt: string) {
  const node = state.doc.nodeAt(pos)
  if (node?.type.name !== 'image') return
  return state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, alt })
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
