import type { BrowserBounds } from '../io/browser'

/** App popups that may reach over the page: menus, listboxes and popover cards. */
const POPUPS = '.onebox-popup, [role="menu"], [role="listbox"]'

export const pageBounds = (page: Element): BrowserBounds => {
  const { left: x, top: y, width, height } = page.getBoundingClientRect()
  return { x, y, width, height }
}

/** Keeps a native web view on the area of `page`. It covers anything drawn over it, so it steps aside while a modal
 *  dialog is up or a menu or popup reaches into the page. (Link cards keep clear of it on their own.) */
export function followPage(page: Element, view: { bounds(bounds: BrowserBounds): Promise<unknown>; visible(visible: boolean): Promise<unknown> }, opened: () => boolean) {
  let frame = 0
  const place = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => { if (opened()) void view.bounds(pageBounds(page)).catch(() => {}) })
  }
  const resize = new ResizeObserver(place)
  resize.observe(page)
  window.addEventListener('resize', place)
  let covered = false
  const check = () => {
    const area = page.getBoundingClientRect()
    const overlaps = (element: Element) => {
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.right > area.left && rect.left < area.right && rect.bottom > area.top && rect.top < area.bottom
    }
    const hide = !!document.querySelector('dialog[open]') ||
      [...document.querySelectorAll(POPUPS)].some((element) => !page.contains(element) && overlaps(element))
    if (hide === covered) return
    covered = hide
    void view.visible(!hide).catch(() => {})
  }
  let pending = 0
  const later = () => {
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(check)
  }
  const dialogs = new MutationObserver(later)
  dialogs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'style', 'hidden'] })
  // A popover opens and closes without any of these changing.
  document.addEventListener('toggle', later, true)
  return () => {
    cancelAnimationFrame(frame)
    cancelAnimationFrame(pending)
    resize.disconnect()
    dialogs.disconnect()
    window.removeEventListener('resize', place)
    document.removeEventListener('toggle', later, true)
  }
}
