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
  beforeResize?: () => void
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
  for (const [index, grip] of handles.entries()) {
    const direction = index === 0 ? -1 : 1
    let drag: { press: PointerEvent; widthAt: (delta: number) => number; width: number; moved: boolean } | undefined
    let earlyRelease: { event: PointerEvent; received: number } | undefined
    grip.addEventListener('pointerdown', (event) => {
      if (!options.editable() || !options.acceptsTap(event) || drag) return
      const release = earlyRelease
      earlyRelease = undefined
      if (release && isReorderedPointerRelease(event, release.event, performance.now() - release.received)) {
        // A delayed press can finish a handle tap without a native double-click.
        event.preventDefault()
        registerTap(grip, release.event)
        return
      }
      if (event.defaultPrevented) return
      const widthAt = options.measureDrag()
      if (!widthAt) return
      event.preventDefault()
      options.beforeResize?.()
      const width = options.width()
      try { grip.setPointerCapture(event.pointerId) }
      catch { return }
      drag = { press: event, widthAt, width, moved: false }
      dom.setAttribute('data-resizing', '')
    })
    grip.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.press.pointerId || event.timeStamp < drag.press.timeStamp) return
      const dx = event.clientX - drag.press.clientX
      if (!drag.moved && !reachesDragThreshold(dx, 0, event.pointerType)) return
      drag.moved = true
      lastTap = undefined
      const width = clamp(drag.widthAt(direction * dx))
      if (drag.width !== width) {
        drag.width = width
        options.paint(width)
      }
    })
    grip.addEventListener('pointerup', (event) => {
      if (!options.acceptsTap(event)) return
      if (!drag) {
        if (event.pointerType === 'mouse') earlyRelease = { event, received: performance.now() }
        return
      }
      if (event.pointerId !== drag.press.pointerId || event.timeStamp < drag.press.timeStamp) return
      const { width, moved, press } = drag
      drag = undefined
      dom.removeAttribute('data-resizing')
      if (moved) options.commit(width)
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
      options.restore()
    }
    grip.addEventListener('pointercancel', cancel)
    grip.addEventListener('lostpointercapture', cancel)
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
  return (width: number) => {
    for (const grip of handles) {
      grip.setAttribute('aria-valuenow', String(width))
      grip.setAttribute('aria-valuetext', width + '%')
    }
  }
}
