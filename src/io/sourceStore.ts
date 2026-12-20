import { postLink, sourceKey, type RecentSearch, type SearchItem } from './siteSearch'

// One record per permalink. A post may be discovered by multiple searches.
type RecordRow = { id: string; searches: string[]; created: number; item: SearchItem }
const key = (query: string) => query.trim().toLowerCase()

function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => () => T) {
  return new Promise<T>((resolve, reject) => {
    const request = indexedDB.open('onebox.sources', 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('posts', { keyPath: 'id' })
      store.createIndex('searches', 'searches', { multiEntry: true })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      try {
        const tx = db.transaction('posts', mode)
        tx.onabort = () => reject(tx.error)
        const result = run(tx.objectStore('posts'))
        tx.oncomplete = () => resolve(result())
      } catch (error) { reject(error) }
      finally { db.close() }
    }
  })
}

export function mergeSource(previous: SearchItem | undefined, incoming: SearchItem): SearchItem {
  if (!previous) return incoming
  const keepFull = !previous.truncated && incoming.truncated && previous.excerpt.startsWith(incoming.excerpt.replace(/(?:…|\.\.\.)$/, '').trim())
  const excerpt = keepFull ? previous.excerpt : incoming.excerpt
  return {
    ...incoming, excerpt, truncated: keepFull ? false : incoming.truncated,
    media: incoming.media ?? previous.media,
    translation: incoming.translation ?? (excerpt === previous.excerpt ? previous.translation : undefined),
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
  return { ...item, media: item.media?.map(media => media.kind === 'image'
    ? { kind: 'image', url: thumbnail(media.url) }
    : { kind: 'video', index: media.index, poster: media.poster && thumbnail(media.poster) }) }
}

export const sourceStore = {
  load({ query, sites }: RecentSearch) {
    const link = postLink(query)
    const keyword = link ? 'X ' + link.split('/').pop() : query
    return transaction('readonly', store => {
      const request = store.index('searches').getAll(key(query))
      return () => (request.result as RecordRow[]).filter(row => sites.includes(row.item.site))
        .sort((a, b) => b.created - a.created).map(row => ({ ...row.item, keyword }))
    })
  },
  save(query: string, items: SearchItem[]) {
    const term = key(query)
    const now = Date.now()
    return transaction('readwrite', store => {
      for (const incoming of items) {
        const id = sourceKey(incoming)
        const request = store.get(id)
        request.onsuccess = () => {
          const old = request.result as RecordRow | undefined
          const item = metadata(mergeSource(old?.item, incoming))
          const searches = [...new Set([...(old?.searches ?? []), term])]
          if (old && old.searches.length === searches.length && JSON.stringify(old.item) === JSON.stringify(item)) return
          store.put({ id, searches, created: old?.created ?? now, item })
        }
      }
      return () => undefined
    })
  },
  clear(search?: RecentSearch) {
    return transaction('readwrite', store => {
      if (!search) store.clear()
      else {
        const term = key(search.query)
        const request = store.index('searches').openCursor(term)
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) return
          const row = cursor.value as RecordRow
          if (search.sites.includes(row.item.site)) {
            row.searches = row.searches.filter(q => q !== term)
            if (row.searches.length) cursor.update(row)
            else cursor.delete()
          }
          cursor.continue()
        }
      }
      return () => undefined
    })
  },
}
