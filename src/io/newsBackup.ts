import { invoke } from './invoke'
import { collectWindow, mergeWindow, type WindowCount } from './windowBackup'

export type BackupCount = { zhihu: number; x: number; accounts: number; sources: number
  /** Subscriptions and reading marks that changed, and articles that came along. */
  reading: number; posts: number }
export const newsBackup = {
  save: (path: string) => invoke<BackupCount>('news_backup', { path, window: collectWindow() }),
  async restore(path: string): Promise<BackupCount & WindowCount> {
    const { window, ...count } = await invoke<BackupCount & { window?: unknown }>('news_restore', { path })
    // The databases have changed by now, even if the window has no room for its part.
    try { return { ...count, ...mergeWindow(window) } }
    finally { announceRestore() }
  },
}

const restored = 'onebox-news-restored'
/** Tells the open panels to read again what was saved. */
export const announceRestore = () => window.dispatchEvent(new Event(restored))
export function onRestore(reload: () => void) {
  window.addEventListener(restored, reload)
  return () => window.removeEventListener(restored, reload)
}
