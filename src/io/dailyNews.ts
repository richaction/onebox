import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { allowedStory, brief, feeds, newsSlot, readFeed, type Edition, type Feed } from '../core/dailyNews'
import { invoke } from './invoke'

const key = 'onebox.daily-news.v2'
const readKey = key + '.read'
const week = 7 * 86400000
const retryDelay = 15 * 60000

function restore(): Edition[] {
  try {
    const data: Edition[] = JSON.parse(localStorage.getItem(key) ?? '[]')
    return data.filter(e => e.slot > Date.now() - week && e.slot <= Date.now() && Array.isArray(e.missing)
      && e.missing.every(feed => feeds.includes(feed))
      && e.stories.every(story => story.listings.length && story.listings.every(row =>
        feeds.includes(row.feed) && allowedStory(row.feed, row.url) && Number.isInteger(row.rank)
        && typeof row.title === 'string' && typeof row.summary === 'string'))).slice(0, 21)
  } catch { return [] }
}

export const newsFeed = { load: (feed: Feed) => invoke<string>('daily_news_feed', { feed }) }
export type DailyNews = ReturnType<typeof createDailyNews>

// One scheduler for the desktop window, independent of opening/closing Research.
// Keep only the displayed summaries. No feed payloads enter the search index.
export function createDailyNews() {
  const [editions, setEditions] = createSignal(restore())
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let lastRead = 0
  try { lastRead = Number(localStorage.getItem(readKey)) || 0 } catch { /* Session only. */ }
  const [read, setRead] = createSignal(lastRead)
  let running = false
  let disposed = false
  let retryAt = 0
  let lastSlot = 0
  let attempts = 0
  const unread = () => editions().some(e => e.fetched > read() && e.stories.length)
  function markRead(fetched: number) {
    if (fetched <= untrack(read)) return
    setRead(fetched)
    try { localStorage.setItem(readKey, String(fetched)) } catch { /* Session only. */ }
  }
  async function check(force = false, refresh = false) {
    const now = Date.now()
    const slot = newsSlot(now)
    if (disposed || running) return
    if (lastSlot !== slot) {
      lastSlot = slot
      attempts = 0
      retryAt = 0
    }
    const history = editions()
    const current = history.find(entry => entry.slot === slot)
    const sources = refresh ? feeds : current?.missing ?? feeds
    if (!sources.length || (!force && (attempts >= 3 || now < retryAt))) return
    running = true
    attempts++
    setBusy(true)
    setFailed(false)
    try {
      const batches = await Promise.all(sources.map(async feed => {
        try { return readFeed(feed, await newsFeed.load(feed), now) }
        catch { return [] }
      }))
      if (disposed || slot !== newsSlot(Date.now())) return
      const missing = sources.filter((_, index) => !batches[index].length)
      const rows = batches.flat()
      if (!rows.length) {
        setFailed(!current || refresh)
        return
      }
      // Retain the other platforms on partial retries, regrouping shared topics.
      const retained = current?.stories.flatMap(s => s.listings).filter(row =>
        !sources.includes(row.feed) || missing.includes(row.feed)) ?? []
      const stories = brief([...retained, ...rows], history, now)
      const edition = { slot, fetched: now, stories, missing }
      const updated = [edition, ...history.filter(e => e.slot !== slot && e.slot > now - week)].slice(0, 21)
      setEditions(updated)
      try { localStorage.setItem(key, JSON.stringify(updated)) } catch { /* Keep the edition in memory. */ }
    } finally {
      retryAt = Date.now() + retryDelay
      running = false
      if (!disposed) setBusy(false)
    }
  }
  onSettled(() => {
    const tick = () => void check()
    queueMicrotask(tick)
    const timer = setInterval(tick, 60000)
    window.addEventListener('focus', tick)
    const online = () => { retryAt = 0; tick() }
    window.addEventListener('online', online)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', tick)
      window.removeEventListener('online', online)
    }
  })
  onCleanup(() => { disposed = true })
  return { editions, unread, markRead, busy, failed, retry: () => void check(true, failed()), refresh: () => void check(true, true) }
}
