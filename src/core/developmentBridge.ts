// Owns the dev-only `import.meta.hot` listeners for scripts/dev.mjs (save before restart, focus, resume).
//
// They must not be registered from App.tsx: whenever Vite re-evaluates App.tsx it builds a new hot
// context that drops every listener the previous evaluation registered, while solid refresh keeps
// the live <App> instance whenever the component's own signature is unchanged. The window then
// silently stops answering `onebox:prepare` and every restart times out after 30 s.
// This module keeps the listeners, and hands each event to whichever App instance is connected.
import { guardDevelopmentReload } from './developmentReload'

export interface DevelopmentHandlers {
  prepare(data: { id: string }): void
  saveForReload?: () => Promise<void>
  resume(data: { id?: string }): void
  focus(): void
  capture(): void
}

interface BridgeState { handlers?: DevelopmentHandlers }

const hot = import.meta.hot
const state: BridgeState = hot?.data.bridge ?? {}

if (hot) {
  hot.data.bridge = state
  // Vite runs every HMR message, hot updates included, through one queue and awaits each listener.
  // For launcher requests never return the promise: a slow save would block `onebox:resume` and
  // every later hot update behind it, wedging the window until a full reload.
  hot.on('onebox:prepare', (data: { id: string }) => {
    // Answer at once instead of letting the dev script wait for a timeout.
    if (state.handlers) state.handlers.prepare(data)
    else hot.send('onebox:prepared', { id: data.id, error: 'Onebox window is not connected' })
  })
  hot.on('onebox:resume', (data: { id?: string }) => state.handlers?.resume(data))
  hot.on('onebox:focus', () => state.handlers?.focus())
  hot.on('vite:beforeUpdate', () => state.handlers?.capture())
  const beforeReload = (disconnected: boolean) => {
    const save = state.handlers?.saveForReload
    if (save) return guardDevelopmentReload(save, disconnected)
  }
  hot.on('vite:beforeFullReload', ({ path }) => {
    if (path?.endsWith('.html') && path !== '/index.html' && path !== location.pathname) return
    return beforeReload(false)
  })
  hot.on('vite:ws:disconnect', () => beforeReload(true))
  // Re-evaluating this module re-registers the listeners above; the connected App stays in `state`.
  hot.accept()
}

export function connectDevelopment(handlers: DevelopmentHandlers) {
  state.handlers = handlers
  return () => { if (state.handlers === handlers) state.handlers = undefined }
}

export function sendDevelopment(event: string, data: Record<string, unknown>) {
  hot?.send(event, data)
}
