import { t } from '../i18n'
import type { PreviewEntry } from '../io/tauri'

export interface EditorPosition {
  path: string | null
  from: number
  to: number
  scrollTop: number
  sidebarVisible: boolean
}

type ReloadSession = EditorPosition & { preview?: PreviewEntry }
const key = 'onebox:language-reload'

// Keep the native process and its file permissions. Only the current window
// should reopen this file, and only on the very next page load.
export async function reloadForLanguage(save: () => Promise<boolean>, capture: () => ReloadSession) {
  if (!await save()) throw new Error(t('Could not save. The window is still open.'))
  try {
    sessionStorage.setItem(key, JSON.stringify(capture()))
    location.reload()
  } catch {
    throw new Error(t('Could not reload the interface. Try again.'))
  }
}

export function takeLanguageSession(): ReloadSession | undefined {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return
    sessionStorage.removeItem(key)
    const session = JSON.parse(raw)
    if (session && (session.path === null || typeof session.path === 'string') &&
        Number.isFinite(session.from) && Number.isFinite(session.to) && Number.isFinite(session.scrollTop)) {
      return session
    }
  } catch { /* Storage may be unavailable. Continue with normal startup. */ }
}
