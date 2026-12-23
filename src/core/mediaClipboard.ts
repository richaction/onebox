// The system clipboard carries only the file. Remember how the document showed it, so that
// pasting it back keeps the cover, caption, size and animation setting.
import type { JSONContent } from '@tiptap/core'

export type CopiedMedia = {
  kind: 'image' | 'video'
  /** The document it came from. Its attachment address is relative to that document. */
  document: string
  href: string
  /** The image, or the paragraph that holds the video. */
  node: JSONContent
  /** The system clipboard's change count right after copying. Anything copied since changes it. */
  stamp: number
}

let copied: CopiedMedia | undefined
export const copiedMedia = () => copied
export const rememberMedia = (media?: CopiedMedia) => { copied = media }

export const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))

/** Whether a pasted file can be the video copied here. An image arrives without its own name. */
export function mayBeCopied(file: File) {
  return !!copied && (copied.kind === 'image' ? file.type.startsWith('image/') : decodeURIComponent(copied.href).split('/').at(-1) === file.name)
}
