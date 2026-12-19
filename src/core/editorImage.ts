import { t } from '../i18n'
import { closeHistory } from '@tiptap/pm/history'
import type { Node } from '@tiptap/pm/model'
import type { EditorView, NodeView } from '@tiptap/pm/view'
import { isRelativeResource, registerMediaTarget } from './attachmentLinks'
import { bindResizeHandles } from './resizeHandles'
import { defaultImageWidth, imageWidthPercent, maxImageWidth, minImageWidth } from './markdownNodes'
import { showExpandedPreview } from './expandedPreview'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import type { ImageAsset, WatchImage } from './imageAssetCache'

export type ImageDimensions = { context: string | null | undefined; width: number; height: number }

export function editorImage(node: Node, view: EditorView, getPos: () => number | undefined, assets: {
  watch?: WatchImage
  context?: () => string | null
  dimensions: WeakMap<Node, ImageDimensions>
}): NodeView {
  const document = view.dom.ownerDocument
  const dom = document.createElement('span')
  dom.className = 'editor-image'
  dom.contentEditable = 'false'
  const image = document.createElement('img')
  const { src, alt, title } = node.attrs
  if (isRelativeResource(src) || /^https?:\/\//i.test(src)) dom.dataset.imageHref = src
  registerMediaTarget(dom, { kind: 'image', href: dom.dataset.imageHref }, getPos)
  image.alt = alt
  if (title) image.title = title
  image.decoding = 'async'
  dom.append(image)
  const controls = document.createElement('span')
  controls.className = 'object-toolbar editor-image-controls'
  dom.tabIndex = 0
  dom.title = t('Click to select the image, then click again to preview')
  dom.setAttribute('aria-haspopup', 'dialog')
  dom.append(controls)

  const standaloneParagraph = () => dom.closest('p[data-standalone-image]')
  let current = node
  let asset: ImageAsset | undefined
  let releaseImage: (() => void) | undefined
  let previousContext: string | null | undefined
  let closeExpanded: (() => void) | undefined
  const setDimensions = (dimensions: ImageDimensions | undefined) => {
    if (dimensions) {
      image.width = dimensions.width
      image.height = dimensions.height
    } else {
      image.removeAttribute('width')
      image.removeAttribute('height')
    }
  }
  image.onload = () => {
    if (!image.naturalWidth || !image.naturalHeight) return
    const dimensions = { context: previousContext, width: image.naturalWidth, height: image.naturalHeight }
    if (asset && image.src === asset.url) asset.dimensions = dimensions
    assets.dimensions.set(current, dimensions)
    setDimensions(dimensions)
  }
  if (isRelativeResource(src)) {
    previousContext = assets.context?.()
    const cached = assets.dimensions.get(current)
    setDimensions(cached?.context === previousContext ? cached : undefined)
    releaseImage = assets.watch?.(src, previousContext, (next) => {
      if (asset === next) return
      closeExpanded?.()
      closeExpanded = undefined
      asset = next
      setDimensions(next?.dimensions && { ...next.dimensions, context: previousContext })
      if (next) image.src = next.url
      else image.removeAttribute('src')
    })
  } else if (/^https?:\/\//i.test(src)) {
    setDimensions(assets.dimensions.get(current))
    image.src = src
  }

  const isImageTap = (event: MouseEvent) => !view.composing && event.button === 0
    && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const selectImage = () => {
    const selected = selectPreviewObject(view, getPos)
    if (selected && !dom.hasAttribute('data-resizing')) paint(savedWidth())
    return selected
  }
  function openPreview() {
    if (closeExpanded || !image.naturalWidth || !(image.currentSrc || image.src)) return
    if (!selectImage()) return
    closeExpanded = showExpandedPreview(dom, 'image', (content) => {
      const copy = document.createElement('img')
      copy.alt = image.alt
      copy.width = image.naturalWidth
      copy.height = image.naturalHeight
      copy.src = image.currentSrc || image.src
      copy.draggable = false
      content.append(copy)
    }, () => { closeExpanded = undefined; selectImage() })
  }
  const disposeActivation = bindPreviewActivation(image, {
    view: () => view,
    getPos,
    select: selectImage,
    preview: openPreview,
  }, dom)
  dom.addEventListener('dragstart', (event) => {
    if (standaloneParagraph()) event.preventDefault()
  })

  const savedWidth = () => imageWidthPercent(current.attrs.widthPercent)
  const clamp = (width: number) => Math.min(maxImageWidth, Math.max(minImageWidth, Math.round(width)))
  const availableWidth = () => dom.parentElement?.getBoundingClientRect().width ?? 0
  const layoutWidth = () => {
    if (standaloneParagraph()) return defaultImageWidth
    const available = availableWidth()
    return available > 0 ? clamp(dom.getBoundingClientRect().width * 100 / available) : defaultImageWidth
  }
  const paint = (width: number | null) => {
    if (width === null && !standaloneParagraph()) dom.style.removeProperty('--editor-image-width')
    else dom.style.setProperty('--editor-image-width', `${width ?? defaultImageWidth}%`)
    const value = Math.round(width ?? layoutWidth())
    if (controls.textContent !== value + '%') {
      controls.textContent = value + '%'
      controls.setAttribute('aria-label', t('Image width {0}%', value))
    }
    resizeHandles.paint(value)
  }
  const commit = (width: number | null) => {
    const pos = getPos()
    const normalized = standaloneParagraph() && width === defaultImageWidth ? null : width
    if (!view.editable || pos === undefined || view.state.doc.nodeAt(pos) !== current || normalized === savedWidth()) {
      paint(savedWidth())
      return
    }
    view.dispatch(closeHistory(view.state.tr.setNodeAttribute(pos, 'widthPercent', normalized)))
  }
  const resizeHandles = bindResizeHandles(dom, {
    className: 'editor-image-resize',
    label: t('Image'),
    min: minImageWidth,
    max: maxImageWidth,
    editable: () => view.editable,
    acceptsTap: isImageTap,
    width: () => savedWidth() ?? layoutWidth(),
    centered: () => !!standaloneParagraph(),
    measureDrag: () => {
      const available = availableWidth()
      if (!available) return
      const start = savedWidth() ?? layoutWidth()
      return (delta) => start + 100 * delta / available
    },
    paint,
    restore: () => paint(savedWidth()),
    commit,
  })
  paint(savedWidth())

  return {
    dom,
    stopEvent: (event) => (event.target === image && event.type === 'mousedown' && isImageTap(event as MouseEvent))
      || (event.target === dom && event.type === 'keydown')
      || (event.target instanceof Element && !!event.target.closest('.editor-image-resize, .editor-image-controls')),
    update(next) {
      if (next.type !== current.type || next.attrs.src !== src || next.attrs.alt !== alt || next.attrs.title !== title) return false
      const dimensions = assets.dimensions.get(current)
      if (dimensions) assets.dimensions.set(next, dimensions)
      const changedWidth = current.attrs.widthPercent !== next.attrs.widthPercent
      current = next
      if (changedWidth) paint(savedWidth())
      return true
    },
    destroy() {
      resizeHandles.destroy()
      disposeActivation()
      closeExpanded?.()
      image.onload = null
      releaseImage?.()
    },
  }
}
