import { createEffect, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { allStories, boardExtras, compose, feeds, headlineKey, isBoard, minimumStories, mostlySummarized, newsSlot, quoteSite, readFeed, type Board, type Edition, type Quote, type Topic } from '../core/dailyNews'
import { invoke } from './invoke'
import { signedInEvent } from './siteSearch'
import { onRestore } from './newsBackup'
import { createAiSession } from './aiSession'
import { createNewsAnalysis } from './newsAnalysis'
import { createNewsDigest } from './newsDigest'
import { createArchive, newsKey as key } from './newsArchive'

const readKey = key + '.read'
const retryDelay = 15 * 60000
// Leave out the summaries that take longer than their retries.
const longestWait = 45 * 60000

export const newsFeed = { load: (feed: Board) => invoke<string>('daily_news_feed', { feed }) }
export type DailyNews = ReturnType<typeof createDailyNews>

// One scheduler for the desktop window, independent of opening/closing Research.
// Keep only the displayed summaries. No feed payloads enter the search index.
export function createDailyNews() {
  const archive = createArchive()
  const { editions, slots, storageError, select, search } = archive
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
  const [clock, setClock] = createSignal(Date.now())
  // When this window first saw the latest brief. Later additions to it do not start the wait again.
  const [since, setSince] = createSignal({ slot: 0, at: 0 })
  const [finished, setFinished] = createSignal(0)
  const complete = (e: Edition) => !analysis.pending(e)
    || (since().slot === e.slot && clock() - since().at >= longestWait && mostlySummarized(e))
  // A brief is announced once its summaries are there, so that it can be read in one go.
  // It stays finished when topics are added later: they appear with their own summaries.
  const done = (e: Edition) => e.slot !== latest()?.slot || finished() === e.slot || complete(e)
  // Without an account that answers there is nothing to wait for: the headlines are there to read, but not announced.
  const ready = (e: Edition) => done(e) || read() >= e.slot || !['unknown', 'ready'].includes(session.state())
    || digest.status() === 'failed' || clock() - e.fetched >= longestWait
  // One alert per brief, and none for an earlier one that never got finished.
  const unread = () => {
    const e = latest()
    return !!e && read() < e.slot && e.stories.length > 0 && done(e)
  }
  function markRead(fetched: number) {
    if (fetched <= untrack(read)) return
    setRead(fetched)
    try { localStorage.setItem(readKey, String(fetched)) } catch { /* Session only. */ }
  }
  const latest = () => archive.recent()[0]
  const session = createAiSession()
  const analysis = createNewsAnalysis(latest, archive.annotate, session)
  const digest = createNewsDigest(latest, archive.annotate, edition => {
    archive.save(edition)
    queueMicrotask(() => { flush(); void analysis.start() })
  }, archive.recent, session)
  session.onReady(() => {
    void digest.start(true)
    void analysis.start(true)
  })
  createEffect(() => latest()?.slot, slot => { if (slot) setSince({ slot, at: Date.now() }) })
  createEffect(() => {
    const e = latest()
    return e?.stories.length && complete(e) ? e.slot : 0
  }, slot => { if (slot) setFinished(slot) })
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
  async function check(force = false, refresh = false) {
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
    const topUp = current && current.stories.length < minimumStories && !current.missing.length
      && now - current.fetched >= retryDelay
    // Include newly registered boards once for the current edition, without replaying existing searches.
    const sources: readonly Board[] = refresh || topUp || !current?.candidates ? feeds
      : feeds.filter(feed => current.missing.includes(feed) || current.candidates?.[feed] === undefined)
    if (!sources.length || (!force && (attempts >= 3 || now < retryAt))) return
    running = true
    attempts++
    setBusy(true)
    setFailed(false)
    try {
      const batches = await Promise.all(sources.map(async feed => {
        try {
          return readFeed(feed, await newsFeed.load(feed))
        } catch { return [] }
      }))
      if (disposed || slot !== newsSlot(Date.now())) return
      const missing = feeds.filter(feed => sources.includes(feed)
        ? !batches[sources.indexOf(feed)].length : current?.missing.includes(feed))
      const rows = batches.flat()
      if (!rows.length) {
        setFailed(!current || refresh)
        return
      }
      // Retain the other platforms on partial retries, regrouping shared topics.
      const retained = allStories(current).flatMap(s => s.listings).filter(row => isBoard(row.feed) &&
        (!sources.includes(row.feed) || missing.includes(row.feed)))
      const candidates = { ...current?.candidates }
      delete candidates.x
      sources.forEach((feed, i) => {
        if (batches[i].length) candidates[feed] = batches[i].length
        else candidates[feed] ??= retained.filter(row => row.feed === feed).length
      })
      const latest = archive.recent()
      // A thin edition can grow on a later poll. Keep topics that just
      // dropped out of the rankings, and mark their original snapshot time.
      if (topUp) {
        const incoming = new Set(rows.map(headlineKey))
        for (const row of current.stories.flatMap(story => story.listings)) {
          if (isBoard(row.feed) && !incoming.has(headlineKey(row)) && !missing.includes(row.feed)) {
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
      retryAt = Date.now() + retryDelay
      running = false
      if (!disposed) setBusy(false)
    }
  }
  // Summaries that failed are tried again later, a few times per brief, without asking the reader.
  const tries = { slot: 0, digest: { count: 0, at: 0 }, analysis: { count: 0, at: 0 } }
  function work() {
    const slot = latest()?.slot ?? 0
    if (tries.slot !== slot) Object.assign(tries, { slot, digest: { count: 0, at: 0 }, analysis: { count: 0, at: 0 } })
    if (latest() && session.state() !== 'ready' && session.state() !== 'unknown') { void session.check(); return }
    for (const [name, job] of [['digest', digest], ['analysis', analysis]] as const) {
      const last = tries[name]
      if (job.status() !== 'failed') {
        last.at = 0
        void job.start()
      } else if (!last.at) last.at = Date.now()
      else if (last.count < 2 && Date.now() - last.at >= retryDelay) {
        last.count++
        last.at = 0
        void job.start(true)
      }
    }
  }
  onSettled(() => {
    const tick = () => {
      setClock(Date.now())
      void check().then(() => { if (!running) work() })
    }
    queueMicrotask(tick)
    const timer = setInterval(tick, 60000)
    window.addEventListener('focus', tick)
    const online = () => { retryAt = 0; tick() }
    window.addEventListener('online', online)
    const signedIn = (event: Event) => {
      if ((event as CustomEvent).detail === 'zhihu' && ['login', 'blocked'].includes(untrack(analysis.status))) analysis.retry()
    }
    window.addEventListener(signedInEvent, signedIn)
    const offRestore = onRestore(() => void archive.reload())
    return () => {
      offRestore()
      clearInterval(timer)
      window.removeEventListener('focus', tick)
      window.removeEventListener('online', online)
      window.removeEventListener(signedInEvent, signedIn)
    }
  })
  onCleanup(() => { disposed = true })
  const update = (refresh: boolean) => void check(true, refresh).then(() => digest.start())
  return { session, editions, slots, select, pin: archive.pin, search, storageError, unread, ready, done, markRead, busy, failed, addQuote, removeQuote, digest, analysis,
    retry: () => update(failed()), refresh: () => update(true) }
}
