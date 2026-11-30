import { isReorderedPointerRelease, reachesDragThreshold } from './buttonClickTolerance'

export function bindResizeHandles(dom: HTMLElement, options: {
  className: string
  label: string
  min: number
  max: number
  editable: () => boolean
  acceptsTap: (event: MouseEvent) => boolean
  width: () => number
  measureDrag: () => ((outwardPixels: number) => number) | undefined
  paint: (width: number) => void
  restore: () => void
  commit: (width: number | null) => void
}) {
  const document = dom.ownerDocument
  const clamp = (width: number) => Math.min(options.max, Math.max(options.min, Math.round(width)))
  const handles = [-1, 1].map((side) => {
    const grip = document.createElement('button')
    grip.type = 'button'
    grip.className = options.className
    grip.dataset.side = side < 0 ? 'left' : 'right'
    grip.dataset.pointerDragHandle = ''
    grip.title = '拖动调整宽度，双击恢复默认宽度'
    grip.setAttribute('role', 'slider')
    grip.setAttribute('aria-label', side < 0 ? '从左侧调整' + options.label + '宽度' : '从右侧调整' + options.label + '宽度')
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
  for (const [index, grip] of handles.entries()) {
    const direction = index === 0 ? -1 : 1
    let earlyRelease: { event: PointerEvent; received: number } | undefined
    let completedRelease = -Infinity
    let recoverPointer: number | undefined
    let hover: MouseEvent | undefined
    const startDrag = (press: MouseEvent, startX = press.clientX, recovered = false) => {
      if (stopDrag || !options.editable() || press.defaultPrevented) return
      const widthAt = options.measureDrag()
      if (!widthAt) return
      press.preventDefault()
      hover = undefined
      let width = options.width()
      let moved = false
      const pointer = press instanceof PointerEvent ? press : undefined
      const window = document.defaultView!
      const listeners = new AbortController()
      const listen = { capture: true, signal: listeners.signal }
      const matches = (event: MouseEvent) => event.timeStamp >= press.timeStamp &&
        (!(event instanceof PointerEvent) || (pointer ? event.pointerId === pointer.pointerId : event.pointerType === 'mouse'))
      const move = (event: MouseEvent) => {
        if (!matches(event)) return
        const dx = event.clientX - startX
        if (!moved && Math.abs(dx) < (pointer?.pointerType === 'touch' ? 10 : 3)) return
        moved = true
        lastTap = undefined
        const next = clamp(widthAt(direction * dx))
        if (next !== width) {
          width = next
          options.paint(width)
        }
      }
      const stop = () => {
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
        if (moved) options.commit(width)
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
      const startX = hover?.clientX ?? event.clientX
      hover = undefined
      recoverPointer = undefined
      startDrag(event, startX, true)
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
      options.commit(clamp(next))
    }
  }
  return {
    paint(width: number) {
      for (const grip of handles) {
        grip.setAttribute('aria-valuenow', String(width))
        grip.setAttribute('aria-valuetext', width + '%')
      }
    },
    destroy: () => stopDrag?.(),
  }
}
