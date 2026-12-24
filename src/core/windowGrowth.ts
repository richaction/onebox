import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'
import type { Room } from './columns'

export interface Span { start: number; size: number }
export interface Frame { x: number; y: number; width: number; height: number }

/** Gives `window` the size `size` within `area`, sliding it left when the right edge would leave the screen. */
export function fitSpan(window: Span, area: Span, size: number): Span {
  const fitted = size > window.size ? Math.max(window.size, Math.min(size, area.size)) : size
  const start = size > window.size ? Math.max(area.start, Math.min(window.start, area.start + area.size - fitted)) : window.start
  return { start: Math.min(start, window.start), size: fitted }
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

const easeOut = (t: number) => 1 - (1 - t) ** 3

// A frame that took long counts as this much, so that the movement slows down instead of skipping to its end.
const longestStep = 34

/** Makes the window as wide as its columns. Full-screen and maximized windows keep their size.
 *  `place` moves and resizes the window in one step, where the system can. */
export function createWindowGrowth(place?: (x: number, width: number) => Promise<unknown>) {
  const window = getCurrentWindow()
  // How far the window slid left to make room. It goes back when it gets narrower again.
  let shift = 0
  const keepsSize = async () => await window.isFullscreen() || await window.isMaximized()

  /** The frames to move between for an inner width in CSS pixels, or undefined when the window keeps its size. */
  async function plan(width: number): Promise<{ from: Frame; to: Frame; width: number } | undefined> {
    if (await keepsSize()) { shift = 0; return }
    const [factor, monitor, position, outer, inner] = await Promise.all([
      window.scaleFactor(), currentMonitor(), window.outerPosition(), window.outerSize(), window.innerSize(),
    ])
    const from: Frame = { x: position.x, y: position.y, width: inner.width, height: inner.height }
    const frame = outer.width - inner.width
    const area = monitor ? { start: monitor.workArea.position.x, size: monitor.workArea.size.width } : { start: position.x, size: Infinity }
    const span = fitSpan({ start: position.x, size: outer.width }, area, Math.round(width * factor) + frame)
    const to = { ...from, x: span.start, width: span.size - frame }
    if (to.width > from.width) shift += from.x - to.x
    else if (to.width < from.width) {
      const back = Math.min(shift, from.width - to.width)
      to.x += back
      shift -= back
    }
    return { from, to, width: to.width / factor }
  }

  /** Moves the window between frames, easing over `duration`. Without `place`, moving sideways jumps: two separate steps look jittery. */
  async function animate(from: Frame, to: Frame, duration = 200) {
    const slides = to.x !== from.x
    if (!duration || (slides && !place)) {
      await Promise.all([slides && window.setPosition(new PhysicalPosition(to.x, to.y)), window.setSize(new PhysicalSize(to.width, to.height))])
      return
    }
    if (to.width === from.width && !slides) return
    // The first time a panel opens, building it takes longer than the whole movement. Start after it is on screen.
    await nextFrame()
    await nextFrame()
    let last = performance.now()
    let elapsed = 0
    for (;;) {
      const now = performance.now()
      elapsed += Math.min(longestStep, now - last)
      last = now
      const t = Math.min(1, elapsed / duration)
      const done = easeOut(t)
      const width = from.width + Math.round((to.width - from.width) * done)
      // Awaiting each resize keeps requests from piling up behind a slow frame.
      if (slides) await place!(from.x - Math.round((from.x - to.x) * done), width)
      else await window.setSize(new PhysicalSize(width, to.height))
      if (t === 1) return
      await nextFrame()
    }
  }

  /** For a divider: how far the right edge can go, and a way to move it along with the pointer. */
  async function hold(): Promise<Room & { resize(width: number): void; settled(): Promise<void> }> {
    const [fixed, factor, monitor, position, inner] = await Promise.all([
      keepsSize(), window.scaleFactor(), currentMonitor(), window.outerPosition(), window.innerSize(),
    ])
    const right = monitor ? monitor.workArea.position.x + monitor.workArea.size.width : Infinity
    let wanted: number | undefined
    let work: Promise<void> | undefined
    const run = async () => {
      while (wanted !== undefined) {
        const next = wanted
        wanted = undefined
        await window.setSize(new PhysicalSize(Math.round(next * factor), inner.height)).catch(() => {})
      }
      work = undefined
    }
    return { fixed, most: fixed ? inner.width / factor : Math.max(inner.width, right - position.x) / factor,
      resize(width) {
        if (fixed) return
        wanted = width
        work ??= run()
      },
      settled: () => work ?? Promise.resolve() }
  }

  return { plan, animate, hold, keepsSize }
}
