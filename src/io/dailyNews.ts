import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { allowedStory, brief, feeds, minimumStories, newsSlot, quoteSite, rankStories, readFeed, validDigest, type Edition, type Feed, type Quote, type Topic } from '../core/dailyNews'
import { invoke } from './invoke'
import { createNewsDigest } from './newsDigest'

const key = 'onebox.daily-news.v2'
const readKey = key + '.read'
const week = 7 * 86400000
const retryDelay = 15 * 60000

function restore(): Edition[] {
  try {
    const data: Edition[] = JSON.parse(localStorage.getItem(key) ?? '[]')
    return data.filter(e => e.slot > Date.now() - week && e.slot <= Date.now() && Array.isArray(e.missing)
      && e.missing.every(feed => feeds.includes(feed))
      && e.stories.every(story => (!story.quote || (quoteSite(story.quote.url) && typeof story.quote.text === 'string'))
        && story.listings.length && story.listings.every(row =>
        feeds.includes(row.feed) && allowedStory(row.feed, row.url) && Number.isInteger(row.rank)
        && typeof row.title === 'string' && typeof row.summary === 'string'))).slice(0, 21)
      .map(e => ({ ...e, stories: rankStories(e.stories.map(story =>
        story.digest && !validDigest(story.digest, story) ? { ...story, digest: undefined } : story)) }))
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
  function persist(updated: Edition[]) {
    setEditions(updated)
    try { localStorage.setItem(key, JSON.stringify(updated)) } catch { /* Keep the edition in memory. */ }
  }
  const digest = createNewsDigest(() => editions()[0], edition => {
    persist([edition, ...editions().slice(1)])
  })
  function addQuote(topic: Topic, quote: Quote) {
    const edition = editions().find(e => e.slot === topic.slot)
    const story = edition?.stories.find(s => s.listings.some(row => row.url === topic.row.url))
    if (!edition || !story || story.quote || story.listings.some(row => row.summary) || !quoteSite(quote.url)) return
    const stories = edition.stories.map(s => s === story ? { ...s, quote } : s)
    persist(editions().map(e => e === edition ? { ...e, stories } : e))
  }
  function removeQuote(url: string) {
    const link = url.split(/[?#]/)[0]
    if (!editions().some(e => e.stories.some(s => s.quote?.url === link))) return
    persist(editions().map(e => ({
      ...e, stories: e.stories.map(s => s.quote?.url === link ? { ...s, quote: undefined } : s),
    })))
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
    // Upgrade the current ten-per-board edition once, retaining older briefs.
    const topUp = current && current.stories.length < minimumStories && !current.missing.length
      && now - current.fetched >= retryDelay
    const sources = refresh || topUp || !current?.candidates ? feeds : current.missing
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
      const candidates = { ...current?.candidates }
      sources.forEach((feed, i) => {
        if (batches[i].length) candidates[feed] = batches[i].length
        else candidates[feed] ??= retained.filter(row => row.feed === feed).length
      })
      const latest = editions()
      // A thin edition can grow on a later poll. Keep topics that just
      // dropped out of the rankings, and mark their original snapshot time.
      if (topUp) {
        const incoming = new Set(rows.map(row => row.url))
        for (const row of current.stories.flatMap(story => story.listings)) {
          if (!incoming.has(row.url) && !missing.includes(row.feed)) {
            retained.push({ ...row, earlier: row.earlier ?? current.fetched })
            candidates[row.feed] = (candidates[row.feed] ?? 0) + 1
          }
        }
      }
      const stories = brief([...retained, ...rows], latest, now)
      const added = !current || stories.some(story => !current.stories.some(old =>
        old.listings.some(row => row.url === story.listings[0].url)))
      const edition = { slot, fetched: now, stories, missing, candidates }
      if (!added && current.fetched <= read()) markRead(now)
      persist([edition, ...latest.filter(e => e.slot !== slot && e.slot > now - week)].slice(0, 21))
    } finally {
      retryAt = Date.now() + retryDelay
      running = false
      if (!disposed) setBusy(false)
    }
  }
  onSettled(() => {
    const tick = () => void check().then(() => { if (!running) void digest.start() })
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
  const update = (refresh: boolean) => void check(true, refresh).then(() => digest.start())
  return { editions, unread, markRead, busy, failed, addQuote, removeQuote, digest,
    retry: () => update(failed()), refresh: () => update(true) }
}
