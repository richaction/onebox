import type { JSONContent } from '@tiptap/core'
import { noteName } from '../core/articleNote'
import { invoke } from './invoke'
import { inbox } from './articleNotes'
import { desktopDocuments, desktopWorkspace } from './tauri'

const key = 'onebox:quick-notes'
const longestTitle = 30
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
  } catch { /* The note keeps the time as its name. */ }
}

const textOf = (node: JSONContent): string => node.text ?? (node.content ?? []).map(textOf).join('')
/** The first line with words in it. */
function firstLine(blocks: JSONContent[]): string {
  for (const block of blocks) {
    const nested = block.content?.some(child => child.type !== 'text' && child.content)
    const line = nested ? firstLine(block.content!) : textOf(block).trim().split('\n')[0]
    if (line.trim()) return line.trim()
  }
  return ''
}

/** A file name from the first line of a note, or nothing when it has no words. */
export function quickNoteName(blocks: JSONContent[]) {
  const name = noteName(firstLine(blocks).replace(/^https?:\/\/(?:www\.)?/u, ''))
  const letters = Array.from(name)
  if (letters.length <= longestTitle) return name
  const cut = letters.slice(0, longestTitle).join('')
  // Do not end in the middle of a word where words are separated.
  const space = /[\w]$/u.test(cut) && /^\w/u.test(letters[longestTitle]) ? cut.lastIndexOf(' ') : -1
  return noteName(space > longestTitle / 2 ? cut.slice(0, space) : cut)
}

/** Notes that were begun without a name. They have the time as their name until the reader leaves them. */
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
    const path = await inbox.create(root, now.toLocaleDateString('sv'), `${pad(now.getHours())}-${pad(now.getMinutes())}`, '')
    save([...saved(), path])
    return path
  },
  /** Names a note after its first line, or throws it away when nothing was written. Undefined when it stays as it is. */
  async settle(root: string, path: string, active: string | null) {
    quickNotes.forget(path)
    if (await invoke<boolean>('discard_empty_note', { root, path })) return { destination: undefined }
    const start = await desktopDocuments.open(path)
    void desktopDocuments.release(start.id).catch(() => {})
    const name = quickNoteName(start.blocks)
    if (!name) return
    const folder = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
    for (let copy = 1; copy < 50; copy++) {
      const stem = copy === 1 ? name : `${name} ${copy}`
      if (folder + stem + '.md' === path) return
      if (await desktopDocuments.version(folder + stem + '.md').catch(() => null) !== null) continue
      return desktopWorkspace.rename(root, path, stem, active)
    }
  },
}
