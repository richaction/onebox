import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'

export interface Span { start: number; size: number }
export interface Frame { x: number; y: number; width: number; height: number }

/** Widens `window` by `extra` within `area`, sliding it left when the right edge would leave the screen. */
export function growSpan(window: Span, area: Span, extra: number): Span {
  const size = Math.max(window.size, Math.min(window.size + extra, area.size))
  const end = area.start + area.size
  const start = Math.max(area.start, Math.min(window.start, end - size))
  return { start, size }
}

/** Resolves to undefined when the window system does not answer in time. */
export function within<T>(work: Promise<T>, limit: number): Promise<T | undefined> {
  const timeout = Promise.withResolvers<undefined>()
  const timer = setTimeout(() => timeout.resolve(undefined), limit)
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer))
}

// A window in the background gets no animation frames.
const nextFrame = () => new Promise<void>(resolve => {
  const timer = setTimeout(done, 50)
  const frame = requestAnimationFrame(done)
  function done() {
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    resolve()
  }
})

/** The narrowest a side panel gets, as in aiSidebar.css. */
const narrowestPanel = 260

const easeOut = (t: number) => 1 - (1 - t) ** 3

/**
 * Side panels widen the window instead of narrowing the document beside them, and give the
 * width back when they close. Full-screen and maximized windows keep their size.
 */
export function createWindowGrowth() {
  const window = getCurrentWindow()
  // CSS width the window was last widened for; room the screen could not give (taken from the
  // document instead, so it is not given back either); and how far the window slid left.
  let panel = 0
  let deficit = 0
  let shift = 0

  /**
   * Plans the window frame for a side panel going from `from` to `to` CSS pixels wide.
   * `from` is undefined when no panel is showing. Returns the inner frames to move between.
   */
  async function plan(from: number | undefined, to: number): Promise<{ from: Frame; to: Frame } | undefined> {
    const previous = from ?? panel
    if (await window.isFullscreen() || await window.isMaximized()) {
      panel = 0; deficit = 0; shift = 0
      return undefined
    }
    const [factor, monitor, position, outer, inner] = await Promise.all([
      window.scaleFactor(), currentMonitor(), window.outerPosition(), window.outerSize(), window.innerSize(),
    ])
    const start: Frame = { x: position.x, y: position.y, width: inner.width, height: inner.height }
    const target = { ...start }
    const change = Math.round((to - previous) * factor)
    if (change > 0 && monitor) {
      const area = monitor.workArea
      const span = growSpan({ start: position.x, size: outer.width }, { start: area.position.x, size: area.size.width }, change)
      const added = span.size - outer.width
      // A window that grew at all leaves the document its width. The panel is then simply narrower,
      // and only what it needs to reach its minimum comes from the document.
      deficit += added ? Math.max(0, Math.round((Math.min(to, narrowestPanel) - previous) * factor) - added) : change
      shift += span.start - position.x
      target.x = span.start
      target.width += added
    } else if (change < 0) {
      const back = Math.min(deficit, -change)
      deficit -= back
      target.width -= Math.min(-change - back, Math.max(0, inner.width - 400))
      if (to === 0) {
        target.x -= shift
        deficit = 0
        shift = 0
      }
    }
    panel = to
    return target.width === start.width && target.x === start.x ? undefined : { from: start, to: target }
  }

  /** Moves the window between frames, easing the width over `duration`. Moving sideways jumps: both edges at once look jittery. */
  async function animate(from: Frame, to: Frame, duration = 200) {
    if (to.x !== from.x) {
      await Promise.all([window.setPosition(new PhysicalPosition(to.x, to.y)), window.setSize(new PhysicalSize(to.width, to.height))])
      return
    }
    const begin = performance.now()
    for (;;) {
      const t = Math.min(1, (performance.now() - begin) / duration)
      const width = Math.round(from.width + (to.width - from.width) * easeOut(t))
      // Awaiting each resize keeps requests from piling up behind a slow frame.
      await window.setSize(new PhysicalSize(width, to.height))
      if (t === 1) return
      await nextFrame()
    }
  }

  return { plan, animate }
}
