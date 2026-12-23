import { IMAGE_EXTENSIONS } from '../core/mediaLinks'
import { clipboardFiles } from '../core/pastedImages'
import { mayBeCopied } from '../core/mediaClipboard'
import { isVideoFile } from '../core/video'

/** The gallery can have focus on a tile, its portaled toolbar, or the page itself. */
export function bindGalleryPaste(grid: HTMLElement, toolbar: () => HTMLElement | undefined,
  insert: (files: File[]) => void, link: (text: string) => boolean) {
  const doc = grid.ownerDocument
  const gallery = grid.closest('.gallery-view')!
  const accepts = (event: Event) => {
    if (event.defaultPrevented || doc.querySelector('dialog[open]') ||
        grid.closest('[hidden], [inert], .editor-current-content-covered')) return false
    const target = event.target === doc ? doc.activeElement : event.target
    if (target === doc.body) return true
    if (!(target instanceof Element) || target.closest('input,textarea,select,[contenteditable=true]')) return false
    return gallery.contains(target) || toolbar()?.contains(target)
  }
  // WebKit only enables its native Paste command for editable targets. Focus a
  // short-lived receiver for the shortcut, without reading the clipboard ourselves.
  let receiver: HTMLElement | undefined
  const release = () => {
    receiver?.remove()
    receiver = undefined
  }
  const shortcut = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing ||
        event.key.toLowerCase() !== 'v' || !accepts(event) || receiver) return
    const previous = doc.activeElement
    const target = receiver = doc.createElement('div')
    target.contentEditable = 'true'
    target.tabIndex = -1
    target.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden'
    gallery.append(target)
    target.focus({ preventScroll: true })
    setTimeout(() => {
      if (receiver !== target) return
      const restore = doc.activeElement === target
      release()
      if (restore && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }, 0)
  }
  const paste = (event: ClipboardEvent) => {
    const data = event.clipboardData
    if (!data || event.defaultPrevented) return
    if (receiver && event.target === receiver) event.preventDefault()
    else if (!accepts(event)) return
    const files = clipboardFiles(data)
    // An image copied or cut here may come without a usable name.
    if (files.length === 1 && mayBeCopied(files[0])) {
      event.preventDefault()
      insert(files)
      return
    }
    const media = files.filter(file => file.type.startsWith('image/') || isVideoFile(file.name) ||
      (file.name.includes('.') && IMAGE_EXTENSIONS.includes(file.name.split('.').at(-1)!.toLowerCase())))
    if (media.length) {
      event.preventDefault()
      insert(media)
      return
    }
    const text = data.getData('text/plain')
    if (text && link(text)) event.preventDefault()
  }
  doc.addEventListener('keydown', shortcut)
  doc.addEventListener('paste', paste, true)
  return () => {
    release()
    doc.removeEventListener('keydown', shortcut)
    doc.removeEventListener('paste', paste, true)
  }
}
