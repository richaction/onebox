import { invoke } from './invoke'

export type BackupCount = { zhihu: number; x: number; accounts: number }
export const newsBackup = {
  save: (path: string) => invoke<BackupCount>('news_backup', { path }),
  restore: (path: string) => invoke<BackupCount>('news_restore', { path }),
}

const restored = 'onebox-news-restored'
/** Tells the open panels to read the database again. */
export const announceRestore = () => window.dispatchEvent(new Event(restored))
export function onRestore(reload: () => void) {
  window.addEventListener(restored, reload)
  return () => window.removeEventListener(restored, reload)
}
