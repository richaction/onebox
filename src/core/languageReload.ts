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

/** The same for a new version of the app, whose window does not know the session of this one. */
export async function leaveForRestart(save: () => Promise<boolean>, capture: () => ReloadSession) {
  if (!await save()) throw new Error(t('Could not save. The window is still open.'))
  try { localStorage.setItem(key, JSON.stringify({ ...capture(), at: Date.now() })) } catch { /* Then it starts without a note. */ }
}

export function takeLanguageSession(): ReloadSession | undefined {
  try {
    const raw = sessionStorage.getItem(key) ?? localStorage.getItem(key)
    if (!raw) return
    sessionStorage.removeItem(key)
    localStorage.removeItem(key)
    const session = JSON.parse(raw)
    // Left behind by an update that did not come about.
    if (session?.at && Date.now() - session.at > 10 * 60000) return
    if (session && (session.path === null || typeof session.path === 'string') &&
        Number.isFinite(session.from) && Number.isFinite(session.to) && Number.isFinite(session.scrollTop)) {
      return session
    }
  } catch { /* Storage may be unavailable. Continue with normal startup. */ }
}
