import { invoke } from './invoke'
import { listen } from '@tauri-apps/api/event'

/** CSS-pixel rectangle of the panel area the native web view covers, relative to the window. */
export type BrowserBounds = { x: number; y: number; width: number; height: number }
export type BrowserEvent =
  | { kind: 'loading' | 'loaded'; url: string }
  | { kind: 'title'; title: string }

export const sideBrowser = {
  open: (url: string, bounds: BrowserBounds) => invoke('browser_open', { url, bounds }),
  bounds: (bounds: BrowserBounds) => invoke('browser_bounds', { bounds }),
  visible: (visible: boolean) => invoke('browser_visible', { visible }),
  history: (step: -1 | 1) => invoke('browser_history', { step }),
  reload: () => invoke('browser_reload'),
  close: () => invoke('browser_close'),
  events: (callback: (event: BrowserEvent) => void) => listen<BrowserEvent>('onebox-browser', ({ payload }) => callback(payload)),
}

/** A local HTML file that runs in the place of its preview, apart from the side browser and its sign-ins. */
export const localPage = {
  open: (path: string, bounds: BrowserBounds) => invoke('local_page_open', { path, bounds }),
  bounds: (bounds: BrowserBounds) => invoke('local_page_bounds', { bounds }),
  visible: (visible: boolean) => invoke('local_page_visible', { visible }),
  close: () => invoke('local_page_close'),
  events: (callback: (event: BrowserEvent) => void) => listen<BrowserEvent>('onebox-local-page', ({ payload }) => callback(payload)),
}

/** Address bar input to a web URL: bare hosts get https://; anything else that is not http(s) is rejected. */
export function browserAddress(text: string) {
  const value = text.trim()
  if (!value || /\s/u.test(value)) return
  const candidate = /^[a-z][a-z\d+.-]*:/iu.test(value) ? value : `https://${value}`
  if (!URL.canParse(candidate)) return
  const url = new URL(candidate)
  const web = url.protocol === 'http:' || url.protocol === 'https:'
  return web && (url.hostname.includes('.') || url.hostname === 'localhost') ? url.href : undefined
}
