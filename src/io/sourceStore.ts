import { invoke } from './invoke'
import { pageMedia, publicLink, type ResearchMedia } from '../core/research'
import { isAnimation, postLink, sourceKey, sourceMedia, type RecentSearch, type SearchItem } from './siteSearch'

// One record per permalink. A post may be discovered by multiple searches.
type RecordRow = { id: string; searches: string[]; created: number; item: SearchItem }
type StoredBatch = { items: SearchItem[]; dismissed?: string[]; senses?: Record<string, string>; remembered?: number; scanned?: number; more: boolean }
const key = (query: string) => query.trim().toLowerCase()

export function mergeSource(previous: SearchItem | undefined, incoming: SearchItem): SearchItem {
  if (!previous) return incoming
  const keepFull = !previous.truncated && incoming.truncated && !!previous.excerpt
  const excerpt = keepFull ? previous.excerpt : incoming.excerpt
  return {
    ...incoming, excerpt, truncated: keepFull ? false : incoming.truncated,
    ...(previous.metrics && { metrics: { ...previous.metrics, ...incoming.metrics } }),
    publishedAt: incoming.publishedAt ?? previous.publishedAt,
    media: incoming.media?.map((media, index) => {
      const old = previous.media?.[index]
      if (!old || !isAnimation(old) || isAnimation(media)) return media
      const same = media.kind === 'image' ? old.kind === 'image' && old.url === media.url
        : old.kind === 'video' && old.index === media.index && old.page === media.page && old.poster === media.poster
      return same ? { ...media, animated: true } : media
    }) ?? previous.media,
    translationEngine: !keepFull && incoming.translation ? incoming.translationEngine : excerpt === previous.excerpt ? previous.translationEngine : undefined,
    translation: keepFull ? previous.translation : incoming.translation ?? (excerpt === previous.excerpt ? previous.translation : undefined),
  }
}

// Playback URLs may be signed and short-lived. Never persist them or media bytes.
function thumbnail(value: string) {
  const url = new URL(value)
  for (const name of [...url.searchParams.keys()]) {
    if (name !== 'name' && name !== 'format') url.searchParams.delete(name)
  }
  url.hash = ''
  return url.href
}

function metadata(item: SearchItem): SearchItem {
  return { ...item, media: item.media?.map(media => {
    const motion = isAnimation(media) ? { animated: true } : {}
    return media.kind === 'image'
      ? { kind: 'image', url: thumbnail(media.url), ...motion }
      : { kind: 'video', index: media.index, poster: media.poster && thumbnail(media.poster), ...motion,
        ...(item.site === 'official' && media.page && { page: media.page }) }
  }) }
}

function cachedMedia(row: SearchItem) {
  if (!row.media) return
  if (row.site !== 'official') return sourceMedia(row.site, row.media)
  const url = publicLink(row.href)
  if (!url) return
  const media = row.media.flatMap<ResearchMedia>(m => m.kind === 'image' ? [m]
    : m.page ? [{ kind: 'video', url: m.page, poster: m.poster, animated: m.animated }] : [])
  return pageMedia({ url, title: row.title, text: '', media })?.map((m, index) => m.kind === 'image'
    ? { kind: 'image' as const, url: m.url, animated: m.animated }
    : { kind: 'video' as const, index: index + 1, page: m.url, poster: m.poster, animated: m.animated })
}

const batchSize = 40
const legacyName = 'onebox.sources'
const write = (rows: RecordRow[]) => invoke('source_store', { request: { action: 'save', rows } })

// Read the old WebView cache in bounded batches. Replaying a batch is safe because
// the native tables key posts by permalink and associations by (term, post).
async function migrateLegacy() {
  if (typeof indexedDB === 'undefined') return
  const db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const open = indexedDB.open(legacyName)
    open.onupgradeneeded = () => { open.transaction!.abort(); resolve(undefined) }
    open.onerror = event => { event.preventDefault(); reject(open.error) }
    open.onsuccess = () => resolve(open.result)
  })
  if (!db) return
  try {
    if (!db.objectStoreNames.contains('posts')) return
    let after: IDBKeyRange | undefined
    for (;;) {
      const rows = await new Promise<RecordRow[]>((resolve, reject) => {
        const read = db.transaction('posts').objectStore('posts').getAll(after, batchSize)
        read.onerror = () => reject(read.error)
        read.onsuccess = () => resolve(read.result)
      })
      if (!rows.length) break
      await write(rows.map(row => ({ ...row, item: metadata(row.item) })))
      if (rows.length < batchSize) break
      after = IDBKeyRange.lowerBound(rows[rows.length - 1].id, true)
    }
    // Clear only the migrated store, and only after every SQLite transaction commits.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('posts', 'readwrite')
      tx.onabort = () => reject(tx.error)
      tx.oncomplete = () => resolve()
      tx.objectStore('posts').clear()
    })
  } finally { db.close() }
}

// Keep reads, writes and history removal in UI order despite asynchronous IPC.
let migrated = false
let queue = Promise.resolve()
function ordered<T>(run: () => Promise<T>) {
  const result = queue.then(async () => {
    if (!migrated) {
      await migrateLegacy()
      migrated = true
    }
    return run()
  })
  queue = result.then(() => {}, () => {})
  return result
}

const filter = ({ query, sites, official }: RecentSearch) => ({ query: key(query), sites: official ? [...sites, 'official'] : sites, link: postLink(query) })

export const sourceStore = {
  load(entry: RecentSearch, offset = 0): Promise<StoredBatch> {
    const search = filter(entry)
    const keyword = search.link ? 'X ' + search.link.split('/').pop() : entry.query
    return ordered(async () => {
      const { items: rows, dismissed, senses, remembered, scanned, more } = await invoke<StoredBatch>('source_store', {
        request: { action: 'load', search, offset, limit: batchSize },
      })
      const items = rows.map(row => ({
        ...row, keyword, translation: row.translation ?? undefined,
        media: cachedMedia(row),
      }))
      return { items, more, dismissed, senses, remembered, scanned }
    })
  },
  missing(entry: RecentSearch) {
    return ordered(() => invoke<string[]>('source_store', { request: { action: 'missing', search: filter(entry) } }))
  },
  published(item: SearchItem, timestamp: string) {
    return ordered(() => invoke<void>('source_store', {
      request: { action: 'published', permalink: sourceKey(item), timestamp },
    }))
  },
  dismiss(query: string, items: SearchItem[], hidden: boolean) {
    return ordered(() => invoke<void>('source_store', {
      request: { action: 'dismiss', term: key(query), rows: items.map(item => ({ permalink: sourceKey(item), site: item.site })), hidden },
    }))
  },
  /** Remembers what each hit is about, so that it is sorted only once. */
  sort(query: string, items: SearchItem[], senses: ReadonlyMap<string, string>) {
    const rows = items.flatMap(item => {
      const label = senses.get(sourceKey(item))
      return label === undefined ? [] : [{ permalink: sourceKey(item), site: item.site, label }]
    })
    return ordered(() => invoke<void>('source_store', { request: { action: 'sort', term: key(query), rows } }))
  },
  save(query: string, items: SearchItem[]) {
    const created = Date.now()
    const rows = items.map(item => ({
      id: sourceKey(item), searches: [key(query)], created, item: metadata(item),
    }))
    return ordered(() => write(rows))
  },
  clear(entry?: RecentSearch) {
    return ordered(() => invoke('source_store', { request: { action: 'clear', search: entry && filter(entry) } }))
  },
}
