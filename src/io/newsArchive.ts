import { isTauri } from '@tauri-apps/api/core'
import { createMemo, createSignal, untrack } from 'solid-js'
import { allStories, allowedStory, quoteSite, validDigest, type Edition } from '../core/dailyNews'
import { knownFeed, newsProviders } from '../core/providers'
import { invoke } from './invoke'

export const newsKey = 'onebox.daily-news.v3'
export const week = 7 * 86400000

type Write =
  | { action: 'save'; edition: Edition }
  | { action: 'annotate'; slot: number; fetched: number; changes: { position: number; metadata: Omit<Edition['stories'][number], 'listings'> }[] }
  | { action: 'removeQuote'; url: string }

type Snapshot = { slots: number[]; recent: Edition[] }
export const newsArchive = {
  enabled: isTauri,
  open: (legacy: Edition[]) => invoke<Snapshot>('news_store', { request: { action: 'open', legacy, since: Date.now() - week } }),
  load: (slot: number) => invoke<Edition>('news_store', { request: { action: 'load', slot } }),
  search: (query: string) => invoke<number[]>('news_store', { request: { action: 'search', query } }),
  write: (request: Write) => invoke<void>('news_store', { request }),
}

function validEdition(e: Edition) {
  if (!Number.isSafeInteger(e?.slot) || !Number.isSafeInteger(e.fetched) || !Array.isArray(e.missing)
    || !e.missing.every(knownFeed) || !Array.isArray(e.stories)
    || (e.extra !== undefined && !Array.isArray(e.extra))) return false
  if (e.links && !(Array.isArray(e.links) && e.links.every(keys => Array.isArray(keys) && keys.length > 1
    && keys.every(key => typeof key === 'string')))) delete e.links
  for (const story of allStories(e)) {
    if (story.translation !== undefined && typeof story.translation !== 'string') delete story.translation
    if (!Array.isArray(story?.listings) || !story.listings.length || !story.listings.every(row =>
      knownFeed(row?.feed) && typeof row.url === 'string' && allowedStory(row.feed, row.url)
      && Number.isInteger(row.rank) && typeof row.title === 'string' && typeof row.summary === 'string')) return false
    for (const row of story.listings) row.externalId = newsProviders[row.feed](row.url)
    if (story.analysis && !(typeof story.analysis.overview === 'string' && Array.isArray(story.analysis.points) && Array.isArray(story.analysis.views))) delete story.analysis
    if (story.trend && !Array.isArray(story.trend.path)) delete story.trend
    if (story.quote && (!quoteSite(story.quote.url) || typeof story.quote.text !== 'string')) delete story.quote
    if (story.digest && !validDigest(story.digest, story)) delete story.digest
  }
  return true
}

function legacyCache(): Edition[] {
  try {
    const rows: Edition[] = JSON.parse(localStorage.getItem(newsKey) ?? '[]')
    return rows.filter(validEdition)
  } catch { return [] }
}

// Only the current deduplication window and one older issue need to be resident.
export function createArchive() {
  const native = newsArchive.enabled()
  let legacy = legacyCache()
  const [recent, setRecent] = createSignal<Edition[]>(native ? [] : legacy)
  const [older, setOlder] = createSignal<Edition>()
  const [index, setIndex] = createSignal<number[]>([])
  const [storageError, setStorageError] = createSignal(false)
  const editions = createMemo(() => older() && !recent().some(e => e.slot === older()?.slot)
    ? [...recent(), older()!] : recent())
  const slots = createMemo(() => [...new Set([...recent().map(e => e.slot), ...index()])].sort((a, b) => b - a))
  let ready = !native
  let opening: Promise<boolean> | undefined
  let selected = 0
  let pinned: number | undefined
  const pending: Write[] = []
  let writing: Promise<void> | undefined

  function open(): Promise<boolean> {
    if (ready) return Promise.resolve(true)
    if (!opening) opening = newsArchive.open(legacy).then(snapshot => {
      if (!snapshot.recent.every(validEdition)) throw new Error('Invalid news archive')
      setIndex(snapshot.slots)
      setRecent(snapshot.recent)
      ready = true
      setStorageError(false)
      // Only retire the WebView copy after the SQLite transaction committed.
      if (legacy.length) {
        try { localStorage.removeItem(newsKey) } catch { /* Replaying an import is safe. */ }
        legacy = []
      }
      return true
    }).catch(() => {
      setStorageError(true)
      return false
    }).finally(() => { opening = undefined })
    return opening
  }

  /** Reads the database again after a backup was restored into it. */
  async function reload() {
    if (!native) return
    await flush()
    await opening
    ready = false
    await open()
  }

  // Keep writes in order across background GPT batches and manual refreshes.
  function flush(): Promise<void> {
    if (!pending.length) return Promise.resolve()
    if (!writing) writing = (async () => {
      try {
        while (pending.length) {
          await newsArchive.write(pending[0])
          pending.shift()
        }
        setStorageError(false)
      } catch {
        // Leave the failed request at the front for the next scheduler tick.
        setStorageError(true)
      } finally { writing = undefined }
    })()
    return writing
  }

  function updateRecent(rows: Edition[]) {
    setRecent(rows)
    if (!native) {
      try { localStorage.setItem(newsKey, JSON.stringify(rows)) } catch { setStorageError(true) }
    }
  }

  function write(request: Write) {
    if (!native) return
    pending.push(request)
    void flush()
  }

  function save(edition: Edition) {
    if (native) setIndex(values => values.includes(edition.slot) ? values : [edition.slot, ...values])
    const previous = untrack(recent).filter(e => e.slot !== edition.slot)
    const next = [edition, ...previous.filter(e => e.slot > edition.fetched - week)].slice(0, 21)
    if (native) {
      const reading = previous.find(e => e.slot === pinned)
      if (reading && !next.includes(reading)) setOlder(reading)
    }
    updateRecent(next)
    write({ action: 'save', edition })
  }

  function annotate(edition: Edition) {
    const previous = untrack(editions).find(e => e.slot === edition.slot)
    if (!previous || previous.fetched !== edition.fetched) return
    const before = allStories(previous)
    const changes = allStories(edition).flatMap((story, position) => {
      if (story === before[position]) return []
      const { listings, ...metadata } = story
      return [{ position, metadata }]
    })
    if (!changes.length) return
    if (previous === untrack(older)) setOlder(edition)
    else updateRecent(untrack(recent).map(e => e === previous ? edition : e))
    write({ action: 'annotate', slot: edition.slot, fetched: edition.fetched, changes })
  }

  function removeQuote(url: string) {
    const clean = (e: Edition) => {
      const drop = (s: Edition['stories'][number]) => s.quote?.url === url ? { ...s, quote: undefined } : s
      return { ...e, stories: e.stories.map(drop), extra: e.extra?.map(drop) }
    }
    updateRecent(untrack(recent).map(clean))
    setOlder(row => row && clean(row))
    write({ action: 'removeQuote', url })
  }

  function pin(slot: number) { pinned = slot }

  async function select(slot: number) {
    const token = ++selected
    if (untrack(editions).some(e => e.slot === slot)) return true
    await flush()
    if (pending.length) throw new Error('News archive write pending')
    const edition = await newsArchive.load(slot)
    if (token !== selected) return false
    if (!validEdition(edition) || edition.slot !== slot) throw new Error('Invalid news edition')
    setOlder(edition)
    return true
  }

  async function search(query: string) {
    if (!await open()) throw new Error('News archive unavailable')
    await flush()
    if (pending.length) throw new Error('News archive write pending')
    return newsArchive.search(query)
  }

  return { open, reload, save, annotate, removeQuote, recent, editions, slots, select, pin, search, storageError, flush }
}
