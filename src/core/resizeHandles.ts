import { t } from '../i18n'
import { isReorderedPointerRelease, reachesDragThreshold } from './buttonClickTolerance'

export function bindResizeHandles(dom: HTMLElement, options: {
  className: string
  label: string
  min: number
  max: number
  editable: () => boolean
  acceptsTap: (event: MouseEvent) => boolean
  width: () => number
  centered?: () => boolean
  measureDrag: () => ((widthChange: number) => number) | undefined
  paint: (width: number) => void
  restore: () => void
  commit: (width: number | null) => void
}) {
  const document = dom.ownerDocument
  const clamp = (width: number) => Math.min(options.max, Math.max(options.min, width))
  const sides = ['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right']
  const handles = sides.map((side) => {
    const grip = document.createElement('button')
    grip.type = 'button'
    grip.classList.add(options.className, 'media-resize-edge')
    grip.dataset.side = side
    // All edges control the same width; expose a single keyboard stop.
    grip.tabIndex = side === 'right' ? 0 : -1
    if (side !== 'right') grip.setAttribute('aria-hidden', 'true')
    grip.dataset.pointerDragHandle = ''
    grip.title = t('Drag to resize, double-click to reset')
    grip.setAttribute('role', 'slider')
    grip.setAttribute('aria-label', t('Resize {0}', options.label))
    grip.setAttribute('aria-valuemin', String(options.min))
    grip.setAttribute('aria-valuemax', String(options.max))
    dom.append(grip)
    return grip
  })
  let lastTap: { grip: HTMLButtonElement; event: PointerEvent } | undefined
  const registerTap = (grip: HTMLButtonElement, event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    const previous = lastTap?.event
    const elapsed = previous ? event.timeStamp - previous.timeStamp : Infinity
    if (previous && lastTap?.grip === grip && previous.pointerId === event.pointerId && elapsed > 0 && elapsed <= 500 &&
      !reachesDragThreshold(event.clientX - previous.clientX, event.clientY - previous.clientY)) {
      lastTap = undefined
      options.commit(null)
    } else {
      lastTap = { grip, event }
    }
  }
  let stopDrag: (() => void) | undefined
  for (const grip of handles) {
    const side = grip.dataset.side!
    const horizontal = side.includes('left') ? -1 : side.includes('right') ? 1 : 0
    const vertical = side.includes('top') ? -1 : side.includes('bottom') ? 1 : 0
    let earlyRelease: { event: PointerEvent; received: number } | undefined
    let completedRelease = -Infinity
    let recoverPointer: number | undefined
    let hover: MouseEvent | undefined
    const startDrag = (press: MouseEvent, origin: MouseEvent = press, recovered = false) => {
      if (stopDrag || !options.editable() || press.defaultPrevented) return
      const widthAt = options.measureDrag()
      if (!widthAt) return
      press.preventDefault()
      const horizontalScale = options.centered?.() === false ? 1 : 2
      const bounds = vertical ? dom.getBoundingClientRect() : undefined
      // Pointer travel per pixel of width change. Project corner drags onto
      // the object's diagonal so switching direction stays smooth.
      const travelX = horizontal / horizontalScale
      const travelY = bounds?.width && bounds.height ? vertical * bounds.height / bounds.width : vertical
      const travelSquared = travelX * travelX + travelY * travelY
      hover = undefined
      let width = options.width()
      let moved = false
      const pointer = press instanceof PointerEvent ? press : undefined
      const window = document.defaultView!
      let paintFrame = 0
      const listeners = new AbortController()
      const listen = { capture: true, signal: listeners.signal }
      const matches = (event: MouseEvent) => event.timeStamp >= press.timeStamp &&
        (!(event instanceof PointerEvent) || (pointer ? event.pointerId === pointer.pointerId : event.pointerType === 'mouse'))
      const move = (event: MouseEvent) => {
        if (!matches(event)) return
        const dx = event.clientX - origin.clientX
        const dy = event.clientY - origin.clientY
        if (!moved && Math.max(Math.abs(horizontal * dx), Math.abs(vertical * dy)) < (pointer?.pointerType === 'touch' ? 10 : 3)) return
        moved = true
        lastTap = undefined
        const delta = (dx * travelX + dy * travelY) / travelSquared
        const next = clamp(widthAt(delta))
        if (next !== width) {
          width = next
          if (!paintFrame) paintFrame = window.requestAnimationFrame(() => {
            paintFrame = 0
            options.paint(width)
          })
        }
      }
      const stop = () => {
        if (paintFrame) window.cancelAnimationFrame(paintFrame)
        listeners.abort()
        stopDrag = undefined
        dom.removeAttribute('data-resizing')
        if (pointer && grip.hasPointerCapture?.(pointer.pointerId)) grip.releasePointerCapture(pointer.pointerId)
      }
      const cancel = () => { stop(); options.restore() }
      const end = (event: MouseEvent) => {
        if (event.button !== 0 || !matches(event)) return
        move(event)
        stop()
        completedRelease = event.timeStamp
        if (moved) options.commit(Math.round(width))
        else if (event instanceof PointerEvent && !reachesDragThreshold(
          event.clientX - press.clientX, event.clientY - press.clientY, event.pointerType,
        )) registerTap(grip, event)
      }
      stopDrag = stop
      dom.setAttribute('data-resizing', '')
      window.addEventListener('pointermove', move, listen)
      window.addEventListener('pointerup', end, listen)
      window.addEventListener('pointerdown', (event) => {
        if (matches(event) && !(recovered && event.composedPath().includes(grip))) cancel()
      }, listen)
      window.addEventListener('pointercancel', (event) => { if (matches(event)) cancel() }, listen)
      window.addEventListener('blur', (event) => { if (event.target === window) cancel() }, listen)
      if (!pointer || pointer.pointerType === 'mouse') {
        window.addEventListener('mousemove', move, listen)
        window.addEventListener('mouseup', end, listen)
      }
      // WebKit can reject capture on a delayed press. Window listeners still
      // track the gesture when it leaves this narrow handle.
      if (pointer) {
        try { grip.setPointerCapture(pointer.pointerId) } catch { /* use window tracking */ }
      }
      if (recovered) move(press)
    }
    grip.addEventListener('pointerdown', (event) => {
      recoverPointer = undefined
      if (!options.acceptsTap(event)) return
      const release = earlyRelease
      earlyRelease = undefined
      if (release && isReorderedPointerRelease(event, release.event, performance.now() - release.received)) {
        event.preventDefault()
        completedRelease = release.event.timeStamp
        recoverPointer = event.pointerId
        registerTap(grip, release.event)
      } else startDrag(event)
    })
    grip.addEventListener('pointerup', (event) => {
      if (event.pointerType === 'mouse' && options.acceptsTap(event) && event.timeStamp > completedRelease) {
        earlyRelease = { event, received: performance.now() }
      }
    })
    grip.addEventListener('mousedown', (event) => {
      if (event.timeStamp > completedRelease && options.acceptsTap(event)) startDrag(event)
    })
    // The selection tap happens on the chart, not the newly revealed grip.
    // WebKit can then report the first three-finger drag as a held move.
    const trackGrip = (event: MouseEvent) => {
      if (event instanceof PointerEvent && event.pointerType !== 'mouse') return
      if (stopDrag) return
      if (event.buttons === 0) {
        hover = event
        return
      }
      if ((!hover && !(event instanceof PointerEvent && recoverPointer === event.pointerId)) ||
        event.buttons !== 1 || event.timeStamp <= completedRelease ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
      const origin = hover ?? event
      hover = undefined
      recoverPointer = undefined
      startDrag(event, origin, true)
    }
    grip.addEventListener('pointerenter', trackGrip)
    grip.addEventListener('pointermove', trackGrip)
    grip.addEventListener('mousemove', trackGrip)
    grip.addEventListener('pointerleave', (event) => {
      if (event.buttons === 1) trackGrip(event)
      hover = undefined
      recoverPointer = undefined
    })
    grip.ondblclick = (event) => {
      event.preventDefault()
      lastTap = undefined
      options.commit(null)
    }
    grip.onkeydown = (event) => {
      const width = options.width()
      const next = event.key === 'Home' ? options.min : event.key === 'End' ? options.max
        : event.key === 'ArrowLeft' ? width - 5 : event.key === 'ArrowRight' ? width + 5 : undefined
      if (next === undefined) return
      event.preventDefault()
      options.commit(Math.round(clamp(next)))
    }
  }
  const slider = handles.find(grip => grip.tabIndex === 0)!
  let announcedWidth: number | undefined
  return {
    paint(width: number) {
      const value = Math.round(width)
      if (value === announcedWidth) return
      announcedWidth = value
      slider.setAttribute('aria-valuenow', String(value))
      slider.setAttribute('aria-valuetext', value + '%')
    },
    destroy: () => stopDrag?.(),
  }
}
