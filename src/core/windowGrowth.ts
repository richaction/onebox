import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'

export interface Span { start: number; size: number }

/** Widens `window` by `extra` within `area`, sliding it left when the right edge would leave the screen. */
export function growSpan(window: Span, area: Span, extra: number): Span {
  const size = Math.max(window.size, Math.min(window.size + extra, area.size))
  const end = area.start + area.size
  const start = Math.max(area.start, Math.min(window.start, end - size))
  return { start, size }
}

/**
 * Opens a side panel by widening the window instead of narrowing the content beside it,
 * and gives the width back when the panel closes. Full-screen and maximized windows keep
 * their size; the panel then takes its room from the content as before.
 */
export function createWindowGrowth() {
  const window = getCurrentWindow()
  // Physical pixels added on open, the CSS width the panel had then, and how far the window slid left.
  let grown: { width: number; panel: number; shift: number } | undefined

  const fixed = async () => await window.isFullscreen() || await window.isMaximized()

  /** Widens the window for a panel `panel` CSS pixels wide; the returned function applies it. */
  async function planGrow(panel: number): Promise<(() => void) | undefined> {
    if (grown) return () => {}
    if (await fixed()) return undefined
    const [factor, monitor, position, outer, inner] = await Promise.all([
      window.scaleFactor(), currentMonitor(), window.outerPosition(), window.outerSize(), window.innerSize(),
    ])
    if (!monitor) return undefined
    const area = monitor.workArea
    const plan = growSpan({ start: position.x, size: outer.width },
      { start: area.position.x, size: area.size.width }, Math.round(panel * factor))
    const width = plan.size - outer.width
    if (width <= 0) return undefined
    return () => {
      grown = { width, panel, shift: plan.start - position.x }
      void window.setSize(new PhysicalSize(inner.width + width, inner.height))
      if (plan.start !== position.x) void window.setPosition(new PhysicalPosition(plan.start, position.y))
    }
  }

  /** Narrows the window back for a panel now `panel` CSS pixels wide (it may have been resized). */
  async function planShrink(panel: number): Promise<(() => void) | undefined> {
    const previous = grown
    if (!previous) return undefined
    grown = undefined
    if (await fixed()) return undefined
    const [factor, position, inner] = await Promise.all([window.scaleFactor(), window.outerPosition(), window.innerSize()])
    const width = Math.max(0, Math.min(inner.width - 1, previous.width + Math.round((panel - previous.panel) * factor)))
    if (width === 0) return undefined
    return () => {
      void window.setSize(new PhysicalSize(inner.width - width, inner.height))
      if (previous.shift) void window.setPosition(new PhysicalPosition(position.x - previous.shift, position.y))
    }
  }

  return { planGrow, planShrink }
}
