/** Width of the WeChat preview panel: a 375px phone page plus its margins. Kept in step with wechatPreview.css. */
export const WECHAT_PANEL_WIDTH = 400
/** Default width of the side browser: room for a page's desktop layout. The last width used is remembered. */
export const BROWSER_PANEL_WIDTH = 720
const browserWidthKey = 'onebox:browser-width'

export function savedBrowserWidth() {
  try {
    const saved = Number(localStorage.getItem(browserWidthKey))
    if (Number.isFinite(saved) && saved >= 360 && saved <= 1600) return saved
  } catch { /* Storage can be unavailable. */ }
  return BROWSER_PANEL_WIDTH
}

export function saveBrowserWidth(width: number) {
  try { localStorage.setItem(browserWidthKey, String(Math.round(width))) } catch { /* Keep the session width. */ }
}
