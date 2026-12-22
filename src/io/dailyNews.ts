import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { allStories, allowedStory, boardExtras, brief, feeds, minimumStories, newsSlot, quoteSite, rankStories, readFeed, validDigest, type Edition, type Feed, type Quote, type Topic } from '../core/dailyNews'
import { invoke } from './invoke'
import { createNewsDigest } from './newsDigest'

const key = 'onebox.daily-news.v3'
const readKey = key + '.read'
const week = 7 * 86400000
const retryDelay = 15 * 60000

export const defaultAccounts = 'OpenAI AnthropicAI GoogleDeepMind xai karpathy sama simonw GitHub huggingface vercel levelsio swyx Reuters AP BBCWorld TechCrunch Tanghulu188 elonmusk'
const accountsKey = key + '.accounts'

export function parseAccounts(text: string) {
  const unique = new Map<string, string>()
  for (const entry of text.trim().split(/[\s,，]+/)) {
    const name = entry.replace(/^@/, '')
    if (!/^\w{1,15}$/.test(name)) return
    unique.set(name.toLowerCase(), name)
  }
  if (unique.size <= 24) return [...unique.values()]
}

function savedAccounts() {
  try { return parseAccounts(localStorage.getItem(accountsKey) ?? '') ?? defaultAccounts.split(' ') }
  catch { return defaultAccounts.split(' ') }
}

function restore(): Edition[] {
  try {
    const data: Edition[] = JSON.parse(localStorage.getItem(key) ?? '[]')
    return data.filter(e => e.slot > Date.now() - week && e.slot <= Date.now() && Array.isArray(e.missing)
      && e.missing.every(feed => feeds.includes(feed))
      && allStories(e).every(story => (!story.quote || (quoteSite(story.quote.url) && typeof story.quote.text === 'string'))
        && story.listings.length && story.listings.every(row =>
        feeds.includes(row.feed) && allowedStory(row.feed, row.url) && Number.isInteger(row.rank)
        && typeof row.title === 'string' && typeof row.summary === 'string'))).slice(0, 21)
      .map(e => {
        for (const story of allStories(e)) if (story.digest && !validDigest(story.digest, story)) delete story.digest
        return { ...e, stories: rankStories(e.stories) }
      })
  } catch { return [] }
}

export const newsFeed = { load: (feed: Feed, accounts?: string[]) => invoke<string>('daily_news_feed', { feed, accounts }) }
export type DailyNews = ReturnType<typeof createDailyNews>

// One scheduler for the desktop window, independent of opening/closing Research.
// Keep only the displayed summaries. No feed payloads enter the search index.
export function createDailyNews() {
  const [accounts, setAccounts] = createSignal(savedAccounts())
  const [editions, setEditions] = createSignal(restore())
  const [busy, setBusy] = createSignal(false)
  const [needsXLogin, setNeedsXLogin] = createSignal(false)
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
    // Prefer recent snapshots if the browser's storage quota is nearly full.
    for (let n = updated.length; n; n = Math.floor(n / 2)) {
      try { localStorage.setItem(key, JSON.stringify(updated.slice(0, n))); break }
      catch { /* Keep all editions in memory. */ }
    }
  }
  const digest = createNewsDigest(() => editions()[0], edition => {
    persist([edition, ...editions().slice(1)])
  })
  function addQuote(topic: Topic, quote: Quote) {
    const edition = editions().find(e => e.slot === topic.slot)
    const story = allStories(edition).find(s => s.listings.some(row => row.url === topic.row.url))
    if (!edition || !story || story.quote || story.listings.some(row => row.summary) || !quoteSite(quote.url)) return
    const replace = (s: typeof story) => s === story ? { ...s, quote } : s
    persist(editions().map(e => e === edition ? { ...e, stories: e.stories.map(replace), extra: e.extra?.map(replace) } : e))
  }
  function removeQuote(url: string) {
    const link = url.split(/[?#]/)[0]
    if (!editions().some(e => allStories(e).some(s => s.quote?.url === link))) return
    persist(editions().map(e => ({
      ...e, extra: e.extra?.map(s => s.quote?.url === link ? { ...s, quote: undefined } : s),
      stories: e.stories.map(s => s.quote?.url === link ? { ...s, quote: undefined } : s),
    })))
  }
  async function check(force = false, refresh = false, changeAccounts?: string[]) {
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
    const topUp = !changeAccounts && current && current.stories.length < minimumStories && !current.missing.length
      && now - current.fetched >= retryDelay
    const sources: readonly Feed[] = changeAccounts && current ? ['x'] : refresh || topUp || !current?.candidates ? feeds : current.missing
    if (!sources.length || (!force && (attempts >= 3 || now < retryAt))) return
    running = true
    attempts++
    setBusy(true)
    setFailed(false)
    try {
      const batches = await Promise.all(sources.map(async feed => {
        try {
          const raw = await newsFeed.load(feed, feed === 'x' ? changeAccounts ?? untrack(accounts) : undefined)
          if (feed === 'x') setNeedsXLogin(false)
          return readFeed(feed, raw, now)
        } catch (error) {
          if (feed === 'x') setNeedsXLogin(error === 'site-login')
          return []
        }
      }))
      if (disposed || slot !== newsSlot(Date.now())) return
      const missing = feeds.filter(feed => sources.includes(feed)
        ? !batches[sources.indexOf(feed)].length : current?.missing.includes(feed))
      const rows = batches.flat()
      if (!rows.length && !(changeAccounts && current)) {
        setFailed(!current || refresh)
        return
      }
      // Retain the other platforms on partial retries, regrouping shared topics.
      const retained = allStories(current).flatMap(s => s.listings).filter(row =>
        !sources.includes(row.feed) || (!changeAccounts && missing.includes(row.feed)))
      const candidates = { ...current?.candidates }
      sources.forEach((feed, i) => {
        if (changeAccounts || batches[i].length) candidates[feed] = batches[i].length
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
      const pool = [...retained, ...rows]
      const stories = brief(pool, latest, now)
      const extra = boardExtras(pool, stories, latest)
      const added = !current || stories.some(story => !current.stories.some(old =>
        old.listings.some(row => row.url === story.listings[0].url)))
      const edition = { slot, fetched: now, stories, extra, missing, candidates }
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
  function saveAccounts(text: string) {
    const names = parseAccounts(text)
    if (!names || running) return false
    try { localStorage.setItem(accountsKey, names.join(' ')) } catch { return false }
    setAccounts(names)
    void check(true, true, names).then(() => digest.start())
    return true
  }
  return { accounts, saveAccounts, editions, unread, markRead, busy, failed, needsXLogin, addQuote, removeQuote, digest,
    retry: () => update(failed()), refresh: () => update(true) }
}
