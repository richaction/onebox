export type DragArea = { left: number; top: number; right: number; bottom: number }

// The window's own edge resizes it.
const edge = 4

/** The empty part of a window bar around the pointer, between the buttons beside it. */
function emptyArea(region: HTMLElement, x: number): DragArea {
  const { left, top, right, bottom } = region.getBoundingClientRect()
  const area = { left, top: Math.max(top, edge), right, bottom }
  const bar = region.childElementCount ? region : region.parentElement!
  for (const button of bar.querySelectorAll('button')) {
    const box = button.getBoundingClientRect()
    if (!box.width) continue
    if (box.right <= x) area.left = Math.max(area.left, box.right)
    else area.right = Math.min(area.right, box.left)
  }
  return area
}

/**
 * Lets the system move the window as soon as an empty part of its bar is pressed. `arm` tells it where that is while
 * the pointer is there. A press that comes before the answer goes through Tauri's own handler.
 */
export function enableWindowDrag(document: Document, arm: (area?: DragArea) => Promise<unknown>) {
  let armed: DragArea | undefined
  let latest = 0
  const set = (area?: DragArea) => {
    const id = ++latest
    armed = undefined
    arm(area).then(() => { if (id === latest) armed = area }, () => {})
  }
  const regionAt = (event: Event) => event.target instanceof HTMLElement && event.target.getAttribute('data-tauri-drag-region') === '' ? event.target : undefined
  let region: HTMLElement | undefined
  const over = (event: PointerEvent) => {
    const next = regionAt(event)
    if (!next && !region) return
    region = next
    set(next && emptyArea(next, event.clientX))
  }
  const leave = () => {
    if (!region) return
    region = undefined
    set()
  }
  const press = (event: MouseEvent) => {
    // Tauri still zooms the window on a double click.
    if (!armed || event.button !== 0 || event.detail !== 1 || event.ctrlKey || !regionAt(event)) return
    const { clientX: x, clientY: y } = event
    if (x < armed.left || x >= armed.right || y >= armed.bottom || y < armed.top) return
    // The window is moving already. Keep the focus, and do not start a second time.
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  // A page that was open before may have left its area behind.
  set()
  document.addEventListener('pointerover', over)
  document.documentElement.addEventListener('pointerleave', leave)
  document.addEventListener('mousedown', press, true)
  return () => {
    leave()
    document.removeEventListener('pointerover', over)
    document.documentElement.removeEventListener('pointerleave', leave)
    document.removeEventListener('mousedown', press, true)
  }
}
