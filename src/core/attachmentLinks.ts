import type { JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'

export interface RelativeReference {
  href: string
  image: boolean
}

export interface MediaResource {
  kind: 'image' | 'video'
  href: string
}

export type MenuPanel = (host: HTMLElement, close: () => void) => () => void
export type VideoActions = {
  /** Saves the video, with its captions in the picture if it has any. */
  exportVideo?: () => void
  /** Copies a video with its captions in the picture. Only for a video that has captions. */
  copyMerged?: () => void
  captions?: MenuPanel
  /** How the document shows the video now. */
  block?: () => JSONContent | undefined
}

type MediaTargetData =
  | ({ kind: MediaResource['kind']; href?: string; openPreview?: never; snapshot?: never } & VideoActions)
  | { kind: 'mermaid' | 'echarts'; openPreview: () => void; snapshot: () => Promise<Blob>; href?: never }
  | { kind: 'math'; snapshot: () => Promise<Blob>; href?: never; openPreview?: never }

export type MediaTarget = MediaTargetData & { pos?: number }

export const mediaLinkSelector = '[data-image-href], [data-video-href]'
const mediaTargets = new WeakMap<Element, { target: MediaTargetData; getPos: () => number | undefined }>()

export function registerMediaTarget(element: Element, target: MediaTargetData, getPos: () => number | undefined) {
  mediaTargets.set(element, { target, getPos })
}

export function mediaTargetAt(target: Element | null): MediaTarget | undefined {
  for (let element = target; element; element = element.parentElement) {
    const media = mediaTargets.get(element)
    if (media) return { ...media.target, pos: media.getPos() }
  }
}

export function isRelativeResource(href: string) {
  return href.length > 0 && !/^(?:[/\\#?]|[a-z][a-z\d+.-]*:)/i.test(href)
}

export function documentImageReferences(doc: Node) {
  const hrefs = new Set<string>()
  const embedded = new Set<string>()
  let inlineBytes = 0
  doc.descendants(node => {
    if (node.type.name !== 'image') return
    const src = node.attrs.src as string
    if (isRelativeResource(src)) hrefs.add(src)
    else if (src.startsWith('data:image/') && !embedded.has(src)) {
      embedded.add(src)
      const comma = src.indexOf(',')
      const payload = src.slice(comma + 1)
      if (src.slice(0, comma).endsWith(';base64')) {
        inlineBytes += Math.max(0, Math.floor(payload.length * 3 / 4) - (payload.endsWith('==') ? 2 : Number(payload.endsWith('='))))
      } else inlineBytes += new TextEncoder().encode(payload).length
    }
  })
  return { hrefs: [...hrefs], inlineBytes }
}

export type ImageReferences = ReturnType<typeof documentImageReferences>

export function relativeReferences(doc: Node): RelativeReference[] {
  const references = new Map<string, RelativeReference>()
  doc.descendants((node) => {
    if (!node.isInline) return
    for (const mark of node.marks) {
      const href = mark.type.name === 'link' ? mark.attrs.href : null
      if (href && isRelativeResource(href) && !references.has(href)) {
        references.set(href, { href, image: false })
      }
    }
    if (node.type.name === 'image' && isRelativeResource(node.attrs.src)) {
      references.set(node.attrs.src, { href: node.attrs.src, image: true })
    }
  })
  return [...references.values()]
}

export function rewriteAttachmentLinks(state: EditorState, rewrites: Record<string, string>) {
  const transaction = state.tr
  if (!Object.keys(rewrites).length) return transaction
  state.doc.descendants((node, pos) => {
    if (!node.isInline) return
    for (const mark of node.marks) {
      const href: string = mark.attrs.href
      if (mark.type.name !== 'link' || !Object.hasOwn(rewrites, href)) continue
      transaction.removeMark(pos, pos + node.nodeSize, mark)
      transaction.addMark(pos, pos + node.nodeSize, mark.type.create({ ...mark.attrs, href: rewrites[href] }))
    }
    if (node.type.name === 'image' && Object.hasOwn(rewrites, node.attrs.src)) {
      transaction.setNodeAttribute(pos, 'src', rewrites[node.attrs.src])
    }
  })
  return transaction
}
