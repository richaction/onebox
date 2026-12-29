import { t } from '../i18n'
import { invoke } from './invoke'
import { inbox } from './articleNotes'

const key = 'onebox:quick-notes'
const pad = (value: number) => String(value).padStart(2, '0')

function saved(): string[] {
  try {
    const paths: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(paths) ? paths.filter(path => typeof path === 'string') : []
  } catch { return [] }
}
function save(paths: string[]) {
  try {
    if (paths.length) localStorage.setItem(key, JSON.stringify(paths))
    else localStorage.removeItem(key)
  } catch { /* The note stays, even when nothing is written in it. */ }
}

/** Notes that were just begun. One in which nothing is written goes away when the reader leaves it. */
export const quickNotes = {
  has: (path: string) => saved().includes(path),
  waiting: (open: string | null) => saved().filter(path => path !== open),
  forget: (path: string) => save(saved().filter(other => other !== path)),
  /** Follows a file or a folder that was moved. */
  relocate(source: string, destination: string) {
    const paths = saved()
    if (paths.length) save(paths.map(path => path === source || (path.startsWith(source) && /^[\\/]/u.test(path.slice(source.length)))
      ? destination + path.slice(source.length) : path))
  },
  async create(root: string) {
    const now = new Date()
    const path = await inbox.create(root, now.toLocaleDateString('sv'), t('New note_{0}_{1}', pad(now.getHours()), pad(now.getMinutes())), '')
    save([...saved(), path])
    return path
  },
  /** Throws a note away when nothing was written, and says whether it did. Otherwise its name is the reader's to change. */
  async settle(root: string, path: string) {
    quickNotes.forget(path)
    return invoke<boolean>('discard_empty_note', { root, path })
  },
}
