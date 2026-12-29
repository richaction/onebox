import { isLatePress } from '../core/buttonClickTolerance'

type Slot = { tile: HTMLElement; order: number; left: number; top: number; width: number; height: number }
type Origin = { tile: HTMLElement; x: number; y: number }

/** Keep the tile in the grid. CSS order previews the move; only release edits the document. */
export function bindGalleryDrag(grid: HTMLElement, move: (from: string, to: string, after: boolean) => void,
  selector = '.gallery-tile', scroll = '.editor-scroll') {
  const scroller = grid.closest<HTMLElement>(scroll)
  let press: (Origin & { id?: number; mouse: boolean; started: number }) | undefined
  let hover: Origin | undefined
  let lastMouseUp = -Infinity
  let slots: Slot[] = []
  let source: Slot | undefined
  let destination: Slot | undefined
  let x = 0, y = 0, grabX = 0, grabY = 0
  let frame = 0, lastFrame = 0
  let suppressClick = false
  const animations = new Map<HTMLElement, Animation>()

  function animate(tile: HTMLElement, from: DOMRect, to: DOMRect, landing = false) {
    if (!tile.animate || !to.width || !to.height ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const dx = from.left - to.left, dy = from.top - to.top
    if (Math.abs(dx) + Math.abs(dy) + Math.abs(from.width - to.width) + Math.abs(from.height - to.height) < 1) return
    const zIndex = landing ? '2' : '1'
    const animation = tile.animate([
      { zIndex, transform: `translate(${dx}px,${dy}px) scale(${from.width / to.width},${from.height / to.height})` },
      { zIndex, transform: 'none' },
    ], { duration: landing ? 195 : 235, easing: 'cubic-bezier(.22,.8,.28,1)' })
    animations.set(tile, animation)
    animation.onfinish = () => { if (animations.get(tile) === animation) animations.delete(tile) }
  }

  function slotAt(px: number, py: number) {
    const bounds = grid.getBoundingClientRect()
    const pointX = px - bounds.left, pointY = py - bounds.top
    // Hit the original slots so that a moving neighbour cannot push the target back.
    // A little travel into the next cell confirms intent. In the gutter or on
    // the boundary keep the last preview, including if the user releases here.
    return slots.find(s => {
      const insetX = Math.min(18, s.width * 0.12), insetY = Math.min(18, s.height * 0.12)
      return pointX >= s.left + insetX && pointX <= s.left + s.width - insetX &&
        pointY >= s.top + insetY && pointY <= s.top + s.height - insetY
    }) ?? destination
  }

  function markOpening(tile: HTMLElement) {
    // The transformed image keeps its grid slot. Paint that slot underneath
    // the sliding neighbours using the actual grid/flex layout dimensions.
    grid.style.setProperty('--opening-x', tile.offsetLeft + 'px')
    grid.style.setProperty('--opening-y', tile.offsetTop + 'px')
    grid.style.setProperty('--opening-width', tile.offsetWidth + 'px')
    grid.style.setProperty('--opening-height', tile.offsetHeight + 'px')
  }

  function place(next: Slot) {
    if (!source || next === destination) return
    const clip = scroller?.getBoundingClientRect()
    const gridTop = grid.getBoundingClientRect().top
    const visible = slots.filter(s => s !== source && (!clip ||
      gridTop + s.tile.offsetTop + s.tile.offsetHeight >= clip.top && gridTop + s.tile.offsetTop <= clip.bottom))
    const before = visible.map(s => s.tile.getBoundingClientRect())
    for (const s of visible) animations.get(s.tile)?.cancel()
    source.tile.style.order = String(next.order + Math.sign(next.order - source.order))
    destination = next
    const after = visible.map(s => s.tile.getBoundingClientRect())
    markOpening(source.tile)
    visible.forEach((s, i) => animate(s.tile, before[i], after[i]))
  }

  function follow() {
    if (!source) return
    const bounds = grid.getBoundingClientRect()
    const tile = source.tile
    const clip = scroller?.getBoundingClientRect()
    const left = clip ? Math.max(clip.left, Math.min(x - grabX, clip.right - source.width)) : x - grabX
    const top = clip ? Math.max(clip.top, Math.min(y - grabY, clip.bottom - source.height)) : y - grabY
    const dx = left - bounds.left - tile.offsetLeft
    const dy = top - bounds.top - tile.offsetTop
    tile.style.transform = `translate3d(${dx}px,${dy}px,0) scale(${source.width / (tile.offsetWidth || source.width || 1)},${source.height / (tile.offsetHeight || source.height || 1)})`
  }

  function paint(time: number) {
    frame = 0
    if (!source) return
    const elapsed = Math.min(32, time - (lastFrame || time - 16))
    lastFrame = time
    let scrolling = false
    if (scroller) {
      const box = scroller.getBoundingClientRect()
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        const edge = Math.min(48, box.height / 4)
        const speed = edge && (Math.max(0, edge - (box.bottom - y)) - Math.max(0, edge - (y - box.top))) / edge
        const top = scroller.scrollTop
        if (speed) scroller.scrollTop += Math.sign(speed) * Math.ceil(Math.abs(speed) * elapsed * 0.75)
        scrolling = scroller.scrollTop !== top
      }
    }
    const next = slotAt(x, y)
    if (next) place(next)
    follow()
    if (scrolling) frame = requestAnimationFrame(paint)
  }

  function clearDrag(keepAnimations: boolean) {
    const pointer = press?.id
    hover = undefined
    press = undefined
    delete grid.dataset.galleryPress
    if (pointer !== undefined && grid.hasPointerCapture?.(pointer)) grid.releasePointerCapture(pointer)
    cancelAnimationFrame(frame)
    frame = lastFrame = 0
    if (source) {
      delete grid.dataset.reordering
      for (const axis of ['x', 'y', 'width', 'height']) grid.style.removeProperty('--opening-' + axis)
      source.tile.style.removeProperty('transform')
      delete source.tile.dataset.moving
      for (const child of grid.children) (child as HTMLElement).style.removeProperty('order')
      if (!keepAnimations) stopAnimations()
    }
    slots = []
    source = destination = undefined
  }

  function cancel() { clearDrag(false) }

  function stopAnimations() {
    for (const animation of animations.values()) animation.cancel()
    animations.clear()
  }

  function arm(origin: Origin, event: MouseEvent) {
    const pointer = event instanceof PointerEvent ? event : undefined
    hover = undefined
    stopAnimations()
    grid.dataset.galleryPress = ''
    suppressClick = false
    press = { ...origin, id: pointer?.pointerId, mouse: !pointer || pointer.pointerType === 'mouse', started: event.timeStamp }
  }

  function tileAt(target: EventTarget | null) {
    const tile = target instanceof Element ? target.closest<HTMLElement>(selector) : null
    if (tile?.parentElement !== grid) return
    // A control inside a tile keeps its own clicks; a video tile is itself a button.
    const button = (target as Element).closest('button')
    return button && button !== tile ? undefined : tile
  }

  function forgetHover() { hover = undefined }

  function enter(event: PointerEvent) {
    if (!press && event.buttons === 0) motion(event)
  }

  function down(event: MouseEvent) {
    hover = undefined
    if (press || event.button !== 0 || event.ctrlKey || (event instanceof PointerEvent && event.pointerType === 'touch')) return
    const tile = tileAt(event.target)
    if (!tile) return
    const origin = { tile, x: event.clientX, y: event.clientY }
    if (isLatePress(event) || event.timeStamp <= lastMouseUp) {
      // Its release was already delivered. Only a later held move can begin a new drag.
      hover = origin
      return
    }
    if (event.defaultPrevented) return
    event.preventDefault()
    arm(origin, event)
  }

  function matchesPress(event: MouseEvent) {
    if (!press || event.timeStamp < press.started) return false
    if (!(event instanceof PointerEvent)) return press.mouse
    return press.id === undefined ? event.pointerType === 'mouse' : event.pointerId === press.id
  }

  function motion(event: MouseEvent) {
    if (!press) {
      if (event instanceof PointerEvent && event.pointerType !== 'mouse') return
      const tile = tileAt(event.target)
      if (event.buttons === 0) {
        hover = tile ? { tile, x: event.clientX, y: event.clientY } : undefined
        return
      }
      // WKWebView can start a three-finger drag with a held move, without a down.
      // Recover only from a known image under the cursor, never from a drag entering the gallery.
      if (!hover || !tile || !grid.contains(hover.tile) || event.buttons !== 1 || event.ctrlKey ||
        event.timeStamp <= lastMouseUp) return
      arm(hover, event)
    }
    if (!press || !matchesPress(event)) return
    if (!(event.buttons & 1)) {
      if (source) cancel()
      return
    }
    x = event.clientX
    y = event.clientY
    if (!source) {
      if (Math.hypot(x - press.x, y - press.y) < 4) return
      const bounds = grid.getBoundingClientRect()
      const children = Array.from(grid.children) as HTMLElement[]
      slots = children.flatMap((tile, index) => {
        if (!tile.matches(selector)) return []
        const box = tile.getBoundingClientRect()
        return [{ tile, order: index * 2, left: box.left - bounds.left, top: box.top - bounds.top,
          width: box.width, height: box.height }]
      })
      source = slots.find(s => s.tile === press?.tile)
      if (!source) { cancel(); return }
      destination = source
      grabX = press.x - bounds.left - source.left
      grabY = press.y - bounds.top - source.top
      children.forEach((child, index) => { child.style.order = String(index * 2) })
      grid.dataset.reordering = ''
      markOpening(source.tile)
      source.tile.dataset.moving = ''
      suppressClick = true
      if (press.id !== undefined) {
        try { grid.setPointerCapture?.(press.id) } catch (error) {
          if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
          // Delayed mouse events can outlive pointer capture. Window listeners still track the drag.
        }
      }
    }
    event.preventDefault()
    if (!frame) frame = requestAnimationFrame(paint)
  }

  function release(event: MouseEvent) {
    if (event.button !== 0) return
    const mouse = !(event instanceof PointerEvent) || event.pointerType === 'mouse'
    const tile = tileAt(event.target)
    // A stationary cursor may go straight from this release to a held move.
    const resting = mouse && tile ? { tile, x: event.clientX, y: event.clientY } : undefined
    if (mouse) {
      if (event.timeStamp < lastMouseUp) return
      lastMouseUp = event.timeStamp
      hover = resting
    }
    if (!matchesPress(event)) return
    const from = source
    const to = from && slotAt(event.clientX, event.clientY)
    const hit = from && document.elementFromPoint(event.clientX, event.clientY)
    const inside = !!hit && grid.contains(hit)
    const before = from?.tile.getBoundingClientRect()
    clearDrag(inside && !!to && to === destination)
    hover = resting
    if (inside && from && to && from !== to && from.tile.dataset.key && to.tile.dataset.key) {
      move(from.tile.dataset.key, to.tile.dataset.key, from.order < to.order)
    }
    if (from && before) {
      const tile = from.tile
      const settle = () => {
        if (tile.isConnected && !press) animate(tile, before, tile.getBoundingClientRect(), true)
      }
      queueMicrotask(settle)
    }
  }

  function click(event: MouseEvent) {
    if (suppressClick && event.detail > 0) {
      event.preventDefault()
      event.stopPropagation()
      suppressClick = false
    }
  }
  function escape(event: KeyboardEvent) { if (event.key === 'Escape') cancel() }
  function interrupted(event: PointerEvent) { if (press?.id === event.pointerId) cancel() }
  function lostCapture(event: PointerEvent) {
    // Capture may transfer mid-drag. Window still receives moves and release.
    if (!(event.buttons & 1)) interrupted(event)
  }
  function preventNativeDrag(event: DragEvent) { event.preventDefault() }

  window.addEventListener('pointerdown', down, true)
  window.addEventListener('mousedown', down, true)
  grid.addEventListener('pointerover', enter)
  grid.addEventListener('pointerleave', forgetHover)
  grid.addEventListener('dragstart', preventNativeDrag, true)
  grid.addEventListener('lostpointercapture', lostCapture)
  grid.addEventListener('click', click, true)
  window.addEventListener('pointermove', motion)
  window.addEventListener('pointerup', release)
  window.addEventListener('mousemove', motion)
  window.addEventListener('mouseup', release)
  window.addEventListener('pointercancel', interrupted)
  window.addEventListener('keydown', escape)
  window.addEventListener('blur', cancel)
  function destroy() {
    cancel()
    stopAnimations()
    window.removeEventListener('pointerdown', down, true)
    window.removeEventListener('mousedown', down, true)
    grid.removeEventListener('pointerover', enter)
    grid.removeEventListener('pointerleave', forgetHover)
    grid.removeEventListener('dragstart', preventNativeDrag, true)
    grid.removeEventListener('lostpointercapture', lostCapture)
    grid.removeEventListener('click', click, true)
    window.removeEventListener('pointermove', motion)
    window.removeEventListener('pointerup', release)
    window.removeEventListener('mousemove', motion)
    window.removeEventListener('mouseup', release)
    window.removeEventListener('pointercancel', interrupted)
    window.removeEventListener('keydown', escape)
    window.removeEventListener('blur', cancel)
  }
  return { cancel, destroy }
}
