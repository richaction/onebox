import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { allStories, boardExtras, compose, feeds, headlineKey, minimumStories, newsSlot, quoteSite, readFeed, type Feed, type Quote, type Topic } from '../core/dailyNews'
import { invoke } from './invoke'
import { createNewsDigest } from './newsDigest'
import { createArchive, newsKey as key } from './newsArchive'

const readKey = key + '.read'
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

export const newsFeed = { load: (feed: Feed, accounts?: string[]) => invoke<string>('daily_news_feed', { feed, accounts }) }
export type DailyNews = ReturnType<typeof createDailyNews>

// One scheduler for the desktop window, independent of opening/closing Research.
// Keep only the displayed summaries. No feed payloads enter the search index.
export function createDailyNews() {
  const [accounts, setAccounts] = createSignal(savedAccounts())
  const archive = createArchive()
  const { editions, slots, storageError, select, search } = archive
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
  const digest = createNewsDigest(() => archive.recent()[0], archive.annotate, archive.save, archive.recent)
  function addQuote(topic: Topic, quote: Quote) {
    const edition = editions().find(e => e.slot === topic.slot)
    const story = allStories(edition).find(s => s.listings.some(row => headlineKey(row) === headlineKey(topic.row)))
    if (!edition || !story || story.quote || story.listings.some(row => row.summary) || !quoteSite(quote.url)) return
    const replace = (s: typeof story) => s === story ? { ...s, quote } : s
    archive.annotate({ ...edition, stories: edition.stories.map(replace), extra: edition.extra?.map(replace) })
  }
  function removeQuote(url: string) {
    archive.removeQuote(url.split(/[?#]/)[0])
  }
  async function check(force = false, refresh = false, changeAccounts?: string[], only?: Feed) {
    if (!await archive.open()) return
    void archive.flush()
    const now = Date.now()
    const slot = newsSlot(now)
    if (disposed || running) return
    if (lastSlot !== slot) {
      lastSlot = slot
      attempts = 0
      retryAt = 0
    }
    const history = archive.recent()
    const current = history.find(entry => entry.slot === slot)
    if (only && !current) return
    const topUp = !only && !changeAccounts && current && current.stories.length < minimumStories && !current.missing.length
      && now - current.fetched >= retryDelay
    // Include newly registered boards once for the current edition, without replaying existing searches.
    const sources: readonly Feed[] = only ? [only] : changeAccounts && current ? ['x']
      : refresh || topUp || !current?.candidates ? feeds
      : feeds.filter(feed => current.missing.includes(feed) || current.candidates?.[feed] === undefined)
    if (!sources.length || (!force && (attempts >= 3 || now < retryAt))) return
    running = true
    if (!only) attempts++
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
        setFailed(!current || refresh || !!only)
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
      const latest = archive.recent()
      // A thin edition can grow on a later poll. Keep topics that just
      // dropped out of the rankings, and mark their original snapshot time.
      if (topUp) {
        const incoming = new Set(rows.map(headlineKey))
        for (const row of current.stories.flatMap(story => story.listings)) {
          if (!incoming.has(headlineKey(row)) && !missing.includes(row.feed)) {
            retained.push({ ...row, earlier: row.earlier ?? current.fetched })
            candidates[row.feed] = (candidates[row.feed] ?? 0) + 1
          }
        }
      }
      const pool = [...retained, ...rows]
      const { stories, ongoing } = compose(pool, latest, now)
      const extra = [...ongoing, ...boardExtras(pool, [...stories, ...ongoing], latest)]
      const added = !current || stories.some(story => !current.stories.some(old =>
        old.listings.some(row => headlineKey(row) === headlineKey(story.listings[0]))))
      const links = latest.find(entry => entry.slot === slot)?.links
      const edition = { slot, fetched: now, stories, extra, missing, candidates, ...(links && { links }) }
      if (!added && current.fetched <= read()) markRead(now)
      archive.save(edition)
    } finally {
      if (!only) retryAt = Date.now() + retryDelay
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
  return { accounts, saveAccounts, editions, slots, select, pin: archive.pin, search, storageError, unread, markRead, busy, failed, needsXLogin, addQuote, removeQuote, digest,
    retry: () => update(failed()), refresh: () => update(true),
    refreshFeed: (feed: Feed) => void check(true, false, undefined, feed).then(() => digest.start()) }
}
