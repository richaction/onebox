import { t } from '../i18n'
import { reachesDragThreshold } from './buttonClickTolerance'

type PreviewMedia = HTMLElement | SVGSVGElement
type Point = { x: number; y: number }

const minScale = 0.25
const maxScale = 5
const zoomStep = 1.25
const visibleEdge = 48

export function prepareDiagramImage(original: SVGSVGElement) {
  const { width, height } = original.viewBox.baseVal
  if (width <= 0 || height <= 0) return
  const svg = original.cloneNode(true) as SVGSVGElement
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  svg.style.removeProperty('max-width')
  const image = original.ownerDocument.createElement('img')
  image.alt = original.querySelector('title')?.textContent || t('Mermaid diagram')
  const description = original.querySelector('desc')?.textContent
  if (description) image.setAttribute('aria-description', description)
  image.draggable = false
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }))
  image.src = url
  let ready = false
  const decoded = image.decode().then(() => { ready = true; return true }, () => false)
  return { image, decoded, get ready() { return ready }, destroy: () => URL.revokeObjectURL(url) }
}

function clampOffset(offset: number, start: number, size: number, viewportSize: number) {
  const visible = Math.min(visibleEdge, size, viewportSize / 2)
  return Math.max(visible - start - size, Math.min(viewportSize - visible - start, offset))
}

export function enableExpandedPreviewZoom(viewport: HTMLElement, content: HTMLElement, media: PreviewMedia) {
  const playback = media instanceof HTMLVideoElement ? content.querySelector<HTMLButtonElement>(':scope > .motion-toggle') : null
  const toolbar = viewport.ownerDocument.createElement('div')
  toolbar.className = 'rich-preview-zoom-tools'
  toolbar.setAttribute('role', 'group')
  toolbar.setAttribute('aria-label', t('Preview zoom'))
  const button = (label: string, text: string, activate: () => void) => {
    const control = viewport.ownerDocument.createElement('button')
    control.type = 'button'
    control.title = label
    control.setAttribute('aria-label', label)
    control.textContent = text
    control.onclick = activate
    toolbar.append(control)
    return control
  }

  let scale = 1
  let offset: Point = { x: 0, y: 0 }
  let painted = { ...offset, scale }
  let geometry: { viewport: DOMRect; media: DOMRect } | undefined
  let frame = 0
  let settle: ReturnType<typeof setTimeout> | undefined
  const zoomOut = button(t('Zoom out'), '−', () => zoom(scale / zoomStep))
  const reset = button(t('Reset zoom'), '100%', () => {
    scale = 1
    offset = { x: 0, y: 0 }
    schedule()
  })
  const zoomIn = button(t('Zoom in'), '+', () => zoom(scale * zoomStep))
  viewport.dataset.pointerDragHandle = ''
  viewport.setAttribute('aria-description', t('Pan with the arrow keys'))

  function useNaturalSize() {
    if (media instanceof HTMLVideoElement) {
      if (media.videoWidth && media.videoHeight) {
        content.style.setProperty('--preview-media-base', `${media.videoWidth}px`)
        content.style.setProperty('--preview-media-ratio', String(media.videoWidth / media.videoHeight))
      }
      return
    }
    if (!(media instanceof HTMLImageElement || media instanceof SVGSVGElement)) return
    const width = media instanceof HTMLImageElement ? media.naturalWidth || Number(media.getAttribute('width')) : media.viewBox.baseVal.width
    const height = media instanceof HTMLImageElement ? media.naturalHeight || Number(media.getAttribute('height')) : media.viewBox.baseVal.height
    if (width > 0) content.style.setProperty('--preview-media-base', `${width}px`)
    if (width > 0 && height > 0) content.style.setProperty('--preview-media-ratio', String(width / height))
  }
  useNaturalSize()
  if (media instanceof HTMLImageElement) media.addEventListener('load', useNaturalSize)
  if (media instanceof HTMLVideoElement) media.addEventListener('loadedmetadata', useNaturalSize)

  function measure() {
    const bounds = viewport.getBoundingClientRect()
    const rect = media.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // The transform affects the visual rectangle, never the observed layout size.
    geometry = { viewport: bounds, media: new DOMRect(
      rect.left - bounds.left - painted.x, rect.top - bounds.top - painted.y,
      rect.width / painted.scale, rect.height / painted.scale,
    ) }
    limitOffset()
    schedule()
  }

  function limitOffset() {
    if (!geometry) return
    const { viewport, media } = geometry
    offset.x = clampOffset(offset.x, media.x, media.width * scale, viewport.width)
    offset.y = clampOffset(offset.y, media.y, media.height * scale, viewport.height)
  }

  function paint() {
    if (offset.x === painted.x && offset.y === painted.y && scale === painted.scale) return
    if (offset.x !== painted.x || offset.y !== painted.y) {
      content.style.transform = `translate3d(${offset.x}px, ${offset.y}px, 0)`
    }
    if (scale !== painted.scale) {
      // WebKit redraws a large photo for the new scale in one long frame. Scale the drawn
      // picture while zooming, and redraw it sharply once the gesture pauses.
      content.dataset.zooming = ''
      clearTimeout(settle)
      settle = setTimeout(() => { delete content.dataset.zooming }, 200)
      media.style.transform = `scale(${scale})`
      const percentage = `${Math.round(scale * 100)}%`
      if (reset.textContent !== percentage) reset.textContent = percentage
      zoomOut.disabled = scale === minScale
      zoomIn.disabled = scale === maxScale
    }
    painted = { ...offset, scale }
  }

  function schedule() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      paint()
    })
  }

  function zoom(requested: number, anchor?: Point) {
    const next = Math.max(minScale, Math.min(maxScale, requested))
    if (!geometry || next === scale) return
    const { viewport, media } = geometry
    const x = anchor ? anchor.x - viewport.left : viewport.width / 2
    const y = anchor ? anchor.y - viewport.top : viewport.height / 2
    const ratio = next / scale
    offset.x += (media.x + offset.x - x) * (ratio - 1)
    offset.y += (media.y + offset.y - y) * (ratio - 1)
    scale = next
    limitOffset()
    schedule()
  }

  function moveOffset(x: number, y: number) {
    offset.x += x
    offset.y += y
    limitOffset()
  }

  function pan(x: number, y: number) {
    moveOffset(x, y)
    schedule()
  }

  measure()
  const resize = new ResizeObserver(measure)
  resize.observe(media)
  resize.observe(viewport)

  // Keep the inline diagram visible until WebKit can composite it as one SVG image.
  let diagram: ReturnType<typeof prepareDiagramImage>
  if (media instanceof SVGSVGElement) {
    const original = media
    diagram = prepareDiagramImage(original)
    void diagram?.decoded.then((decoded) => {
      if (!diagram || !original.isConnected) return
      if (!decoded) { diagram.destroy(); diagram = undefined; return }
      const { image } = diagram
      image.style.transform = original.style.transform
      resize.unobserve(original)
      original.replaceWith(image)
      media = image
      resize.observe(image)
    })
  }

  const captureWheel = content.dataset.kind === 'echarts'
  const onWheel = (event: WheelEvent) => {
    const { deltaMode, deltaX, deltaY } = event
    if (!geometry || (!deltaX && !deltaY) || !Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return
    event.preventDefault()
    if (captureWheel) event.stopPropagation()
    const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? geometry.viewport.height : 1
    if (Math.abs(deltaX) > Math.abs(deltaY)) pan(-deltaX * unit, -deltaY * unit)
    else {
      const delta = Math.max(-180, Math.min(180, deltaY * unit))
      zoom(scale * Math.exp(-delta * 0.002), { x: event.clientX, y: event.clientY })
    }
  }
  viewport.addEventListener('wheel', onWheel, { passive: false, capture: captureWheel })

  viewport.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const page = Math.max(40, (geometry?.viewport.height ?? 0) - 40)
    switch (event.key) {
      case 'ArrowLeft': pan(40, 0); break
      case 'ArrowRight': pan(-40, 0); break
      case 'ArrowUp': pan(0, 40); break
      case 'ArrowDown': pan(0, -40); break
      case 'PageUp': pan(0, page); break
      case 'PageDown': pan(0, -page); break
      default: return
    }
    event.preventDefault()
  }

  const readyAt = performance.now()
  let drag: { id: number; pointerType: string; time: number; x: number; y: number; active: boolean } | undefined
  viewport.onpointerdown = (event) => {
    if (event.target instanceof Element && event.target.closest('button')) return
    // A trackpad press can arrive after its release opened the modal in WKWebView.
    if (event.defaultPrevented || event.button !== 0 || !event.isPrimary || event.timeStamp < readyAt) return
    try { viewport.setPointerCapture(event.pointerId) }
    catch { return } // The native pointer may already have been released.
    drag = { id: event.pointerId, pointerType: event.pointerType, time: event.timeStamp,
      x: event.clientX, y: event.clientY, active: false }
    event.preventDefault()
  }
  const dragTo = (event: MouseEvent) => {
    if (!drag || event.timeStamp < drag.time) return
    drag.time = event.timeStamp
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.active) {
      if (!reachesDragThreshold(dx, dy, drag.pointerType)) return
      drag.active = true
      viewport.dataset.panning = ''
    }
    if (!dx && !dy) return
    moveOffset(dx, dy)
    drag.x = event.clientX
    drag.y = event.clientY
    // Publish the latest position before the browser's next paint, even if
    // it delivers this pointer event after the current animation callbacks.
    paint()
  }
  const endDrag = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return
    drag = undefined
    delete viewport.dataset.panning
  }
  viewport.onpointermove = (event) => {
    if (drag?.id === event.pointerId) dragTo(event)
  }
  // WKWebView can deliver a mouse drag through either event stream.
  viewport.onmousemove = (event) => {
    if (drag?.pointerType === 'mouse' && (event.buttons & 1)) dragTo(event)
  }
  viewport.onpointerup = (event) => {
    if (drag?.id !== event.pointerId) return
    if (drag.active) dragTo(event)
    else if (playback) {
      const rect = media.getBoundingClientRect()
      if (event.clientX >= rect.left && event.clientX <= rect.right &&
          event.clientY >= rect.top && event.clientY <= rect.bottom) {
        playback.click()
      }
    }
    endDrag(event)
  }
  viewport.onpointercancel = viewport.onlostpointercapture = endDrag

  return {
    toolbar, playback,
    /** Magnified past the default fit, so the arrow keys pan rather than page. */
    zoomed: () => scale > 1,
    destroy() {
      cancelAnimationFrame(frame)
      clearTimeout(settle)
      delete content.dataset.zooming
      resize.disconnect()
      viewport.removeEventListener('wheel', onWheel, captureWheel)
      viewport.onkeydown = viewport.onmousemove = null
      viewport.onpointerdown = viewport.onpointermove = viewport.onpointerup = null
      viewport.onpointercancel = viewport.onlostpointercapture = null
      delete viewport.dataset.panning
      // Gallery pages reuse the viewport and content, but each image starts fitted.
      content.style.removeProperty('transform')
      content.style.removeProperty('--preview-media-base')
      content.style.removeProperty('--preview-media-ratio')
      diagram?.destroy()
      diagram = undefined
      media.removeEventListener('load', useNaturalSize)
      media.removeEventListener('loadedmetadata', useNaturalSize)
      if (media instanceof HTMLVideoElement) {
        media.pause()
        media.removeAttribute('src')
        media.load()
      }
    },
  }
}
