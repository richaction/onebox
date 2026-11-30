import { closeHistory } from '@tiptap/pm/history'
import type { Node } from '@tiptap/pm/model'
import type { EditorView, NodeView } from '@tiptap/pm/view'
import { isRelativeResource } from './attachmentLinks'
import { isReorderedPointerRelease, reachesDragThreshold } from './buttonClickTolerance'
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
  const controls = document.createElement('label')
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

  const now = () => document.defaultView!.performance.now()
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
  widthInput.setAttribute('aria-label', '图片宽度百分比')
  widthInput.title = `图片宽度，${minImageWidth}% 到 ${maxImageWidth}%`
  const unit = document.createElement('span')
  unit.textContent = '%'
  unit.setAttribute('aria-hidden', 'true')
  controls.append(widthInput, unit)
  const fitWidthInput = () => { widthInput.style.inlineSize = `${Math.min(5, Math.max(2, widthInput.value.length))}ch` }
  widthInput.oninput = fitWidthInput
  controls.onmousedown = (event) => {
    if (!isImageTap(event) || (event.target === widthInput && document.activeElement === widthInput)) return
    event.preventDefault()
    widthInput.focus({ preventScroll: true })
  }
  const handles = [-1, 1].map((side) => {
    const grip = document.createElement('button')
    grip.type = 'button'
    grip.className = 'editor-image-resize'
    grip.dataset.side = side < 0 ? 'left' : 'right'
    grip.dataset.pointerDragHandle = ''
    grip.title = '拖动调整宽度，双击恢复默认宽度'
    grip.setAttribute('role', 'slider')
    grip.setAttribute('aria-label', side < 0 ? '从左侧调整图片宽度' : '从右侧调整图片宽度')
    grip.setAttribute('aria-valuemin', String(minImageWidth))
    grip.setAttribute('aria-valuemax', String(maxImageWidth))
    dom.append(grip)
    return grip
  })
  const paint = (width: number | null) => {
    if (width === null && !standaloneParagraph()) dom.style.removeProperty('--editor-image-width')
    else dom.style.setProperty('--editor-image-width', `${width ?? defaultImageWidth}%`)
    const value = width ?? layoutWidth()
    const percentage = value + '%'
    widthInput.value = String(value)
    fitWidthInput()
    for (const grip of handles) {
      grip.setAttribute('aria-valuenow', String(value))
      grip.setAttribute('aria-valuetext', percentage)
    }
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
    initialInput = widthInput.value
    widthInput.select()
  }
  widthInput.onblur = () => {
    if (disposed) return
    const input = widthInput.value.trim().replace(/[%％]$/u, '').trim().replace(',', '.')
    const width = /^\d+(?:\.\d{1,2})?$/u.test(input) ? imageWidthPercent(Number(input)) : null
    if (width === null || width === Number(initialInput)) paint(savedWidth())
    else commit(width)
  }
  widthInput.onkeydown = (event) => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    if (event.key === 'Escape') widthInput.value = initialInput
    selectImage()
  }
  let lastTap: { grip: HTMLButtonElement; event: PointerEvent } | undefined
  const registerTap = (grip: HTMLButtonElement, event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    const previous = lastTap?.event
    const elapsed = previous ? event.timeStamp - previous.timeStamp : Infinity
    if (previous && lastTap?.grip === grip && previous.pointerId === event.pointerId && elapsed > 0 && elapsed <= 500 &&
      !reachesDragThreshold(event.clientX - previous.clientX, event.clientY - previous.clientY)) {
      lastTap = undefined
      commit(null)
    } else {
      lastTap = { grip, event }
    }
  }
  for (const [index, grip] of handles.entries()) {
    const direction = index === 0 ? -1 : 1
    let drag: { press: PointerEvent; available: number; initial: number; width: number; moved: boolean } | undefined
    let earlyRelease: { event: PointerEvent; received: number } | undefined
    grip.addEventListener('pointerdown', (event) => {
      if (!view.editable || !isImageTap(event) || drag) return
      const release = earlyRelease
      earlyRelease = undefined
      if (release && isReorderedPointerRelease(event, release.event, now() - release.received)) {
        // A delayed press can finish a handle tap without a native double-click.
        event.preventDefault()
        registerTap(grip, release.event)
        return
      }
      if (event.defaultPrevented) return
      const available = availableWidth()
      if (!available) return
      event.preventDefault()
      if (document.activeElement === widthInput) selectImage()
      const width = savedWidth() ?? layoutWidth()
      grip.setPointerCapture(event.pointerId)
      drag = { press: event, available, initial: width, width, moved: false }
      dom.setAttribute('data-resizing', '')
    })
    grip.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.press.pointerId || event.timeStamp < drag.press.timeStamp) return
      const dx = event.clientX - drag.press.clientX
      if (!drag.moved && !reachesDragThreshold(dx, 0, event.pointerType)) return
      drag.moved = true
      lastTap = undefined
      const width = clamp(drag.initial + (standaloneParagraph() ? 200 : 100) * direction * dx / drag.available)
      if (drag.width !== width) {
        drag.width = width
        paint(width)
      }
    })
    grip.addEventListener('pointerup', (event) => {
      if (!isImageTap(event)) return
      if (!drag) {
        if (event.pointerType === 'mouse') earlyRelease = { event, received: now() }
        return
      }
      if (event.pointerId !== drag.press.pointerId || event.timeStamp < drag.press.timeStamp) return
      const { width, moved, press } = drag
      drag = undefined
      dom.removeAttribute('data-resizing')
      if (moved) commit(width)
      else if (!reachesDragThreshold(event.clientX - press.clientX, event.clientY - press.clientY, event.pointerType)) {
        registerTap(grip, event)
      } else lastTap = undefined
    })
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === earlyRelease?.event.pointerId) earlyRelease = undefined
      if (!drag || event.pointerId !== drag.press.pointerId) return
      drag = undefined
      lastTap = undefined
      dom.removeAttribute('data-resizing')
      paint(savedWidth())
    }
    grip.addEventListener('pointercancel', cancel)
    grip.addEventListener('lostpointercapture', cancel)
    grip.ondblclick = (event) => {
      event.preventDefault()
      lastTap = undefined
      commit(null)
    }
    grip.onkeydown = (event) => {
      const width = savedWidth() ?? layoutWidth()
      const next = event.key === 'Home' ? minImageWidth : event.key === 'End' ? maxImageWidth
        : event.key === 'ArrowLeft' ? width - 5 : event.key === 'ArrowRight' ? width + 5 : undefined
      if (next === undefined) return
      event.preventDefault()
      commit(clamp(next))
    }
  }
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
