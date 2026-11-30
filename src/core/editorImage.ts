import { closeHistory } from '@tiptap/pm/history'
import type { Node } from '@tiptap/pm/model'
import type { EditorView, NodeView } from '@tiptap/pm/view'
import { isRelativeResource } from './attachmentLinks'
import { bindResizeHandles } from './resizeHandles'
import { defaultImageWidth, imageWidthPercent, maxImageWidth, minImageWidth } from './markdownNodes'
import { showExpandedPreview } from './expandedPreview'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'

export type ImageDimensions = { context: string | null | undefined; width: number; height: number }

export function editorImage(node: Node, view: EditorView, getPos: () => number | undefined, assets: {
  read?: (href: string) => Promise<Blob | undefined>
  context?: () => string | null
  refreshers: Set<() => void>
  dimensions: WeakMap<Node, ImageDimensions>
}): NodeView {
  const document = view.dom.ownerDocument
  const dom = document.createElement('span')
  dom.className = 'editor-image'
  dom.contentEditable = 'false'
  const image = document.createElement('img')
  const { src, alt, title } = node.attrs
  image.alt = alt
  if (title) image.title = title
  image.decoding = 'async'
  dom.append(image)
  const controls = document.createElement('span')
  controls.className = 'object-toolbar editor-image-controls'
  dom.tabIndex = 0
  dom.title = '单击选中图片，再单击预览'
  dom.setAttribute('aria-haspopup', 'dialog')
  dom.append(controls)

  const standaloneParagraph = () => dom.closest('p[data-standalone-image]')
  let current = node
  let objectUrl: string | undefined
  let disposed = false
  let request = 0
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
    assets.dimensions.set(current, dimensions)
    setDimensions(dimensions)
  }
  const refresh = () => {
    const context = assets.context?.()
    if (request > 0 && previousContext === context) return
    previousContext = context
    const cached = assets.dimensions.get(current)
    setDimensions(cached?.context === context ? cached : undefined)
    const generation = ++request
    if (objectUrl) {
      closeExpanded?.()
      closeExpanded = undefined
      image.removeAttribute('src')
      URL.revokeObjectURL(objectUrl)
      objectUrl = undefined
    }
    void assets.read?.(src).then((blob) => {
      if (!blob || disposed || generation !== request) return
      objectUrl = URL.createObjectURL(blob)
      image.src = objectUrl
    }).catch(() => {})
  }
  if (isRelativeResource(src)) {
    assets.refreshers.add(refresh)
    refresh()
  } else if (/^https?:\/\//i.test(src)) {
    setDimensions(assets.dimensions.get(current))
    image.src = src
  }

  const isImageTap = (event: MouseEvent) => !view.composing && event.button === 0
    && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const selectImage = () => {
    if (document.activeElement === widthInput) widthInput.blur()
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
  const widthInput = document.createElement('input')
  widthInput.type = 'text'
  widthInput.inputMode = 'decimal'
  widthInput.readOnly = true
  widthInput.hidden = true
  widthInput.setAttribute('aria-label', '图片宽度百分比')
  widthInput.title = `图片宽度，${minImageWidth}% 到 ${maxImageWidth}%`
  const widthDisplay = document.createElement('button')
  widthDisplay.type = 'button'
  widthDisplay.className = 'editor-image-width-display'
  widthDisplay.dataset.activateOnRelease = ''
  const unit = document.createElement('span')
  unit.textContent = '%'
  unit.setAttribute('aria-hidden', 'true')
  controls.append(widthDisplay, widthInput, unit)
  const fitWidthInput = () => { widthInput.style.inlineSize = `${Math.min(5, Math.max(2, widthInput.value.length))}ch` }
  widthInput.oninput = fitWidthInput
  controls.onmousedown = (event) => {
    if (!isImageTap(event) || (event.target === widthInput && document.activeElement === widthInput)) return
    event.preventDefault()
  }
  controls.onclick = (event) => {
    if (!isImageTap(event) || !view.editable || !widthInput.hidden) return
    widthDisplay.hidden = true
    widthInput.hidden = false
    widthInput.focus({ preventScroll: true })
  }
  const paint = (width: number | null) => {
    if (width === null && !standaloneParagraph()) dom.style.removeProperty('--editor-image-width')
    else dom.style.setProperty('--editor-image-width', `${width ?? defaultImageWidth}%`)
    const value = Math.round(width ?? layoutWidth())
    widthInput.value = String(value)
    widthDisplay.textContent = String(value)
    widthDisplay.setAttribute('aria-label', `编辑图片宽度，${value}%`)
    fitWidthInput()
    paintHandles(value)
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
  let initialInput = ''
  widthInput.onfocus = () => {
    if (!view.editable) return
    initialInput = widthInput.value
    widthInput.readOnly = false
    widthInput.setSelectionRange(initialInput.length, initialInput.length)
  }
  widthInput.onblur = () => {
    if (disposed || widthInput.readOnly) return
    widthInput.readOnly = true
    widthInput.hidden = true
    widthDisplay.hidden = false
    const input = widthInput.value.trim().replace(/[%％]$/u, '').trim().replace(',', '.')
    const width = /^\d+(?:\.\d{1,2})?$/u.test(input) ? imageWidthPercent(Number(input)) : null
    if (width === null || Math.round(width) === Number(initialInput)) paint(savedWidth())
    else commit(Math.round(width))
  }
  widthInput.onkeydown = (event) => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    if (event.key === 'Escape') widthInput.value = initialInput
    selectImage()
  }
  const paintHandles = bindResizeHandles(dom, {
    className: 'editor-image-resize',
    label: '图片',
    min: minImageWidth,
    max: maxImageWidth,
    editable: () => view.editable,
    acceptsTap: isImageTap,
    width: () => savedWidth() ?? layoutWidth(),
    measureDrag: () => {
      const available = availableWidth()
      if (!available) return
      const start = savedWidth() ?? layoutWidth()
      const sensitivity = standaloneParagraph() ? 200 : 100
      return (delta) => start + sensitivity * delta / available
    },
    beforeResize: () => { if (document.activeElement === widthInput) selectImage() },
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
      disposed = true
      disposeActivation()
      closeExpanded?.()
      assets.refreshers.delete(refresh)
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    },
  }
}
