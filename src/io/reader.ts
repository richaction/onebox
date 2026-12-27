import { isTauri } from '@tauri-apps/api/core'
import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { cleanup, cleanupEvery, dueSources, feedUrl, followedOf, needsSummary, postsOf, readSummaries, sourcesOf, summaryInput, timelineOf, xAuthor, xId, type NewPost, type Post, type SourceRow, type Summary } from '../core/reader'
import type { Timeline } from '../core/xBrief'
import { scoreWeek, type Following, type WeekScore } from '../core/xFollowing'
import { judgeInput, readJudgements } from '../core/xReview'
import type { createAiSession } from './aiSession'
import { invoke } from './invoke'
import { onRestore } from './newsBackup'
import { preferredModel, structuredTurn } from './structuredTurn'
import { xSource, xStore } from './xBrief'
import { createXFollowing } from './xFollowing'

const cleanupKey = 'onebox.reader.cleanup'
const summarizeKey = 'onebox.reader.summarize'
const parallel = 4
/** Sources looked at per minute. */
const perTick = 16
const fresh = 15 * 60000
/** Blogs write less often than people post. */
const feedSpan = 30 * 86400000
const batch = 12

export type Feed = { url: string; title: string; site?: string | null; posts: NewPost[] }
export const readerSource = {
  feed: (url: string) => invoke<Feed>('reader_feed', { url }),
}
const send = <T = void>(request: { action: string } & Record<string, unknown>) => invoke<T>('reader_store', { request })
export const readerStore = {
  enabled: isTauri,
  open: () => send<{ sources: SourceRow[]; following: Following | null }>({ action: 'open' }),
  posts: (query: { source?: string; unread: boolean; before?: number; limit: number }) => send<Post[]>({ action: 'posts', ...query }),
  put: (source: string, posts: NewPost[], at: number) => send<number>({ action: 'put', source, posts, at }),
  failed: (source: string, at: number) => send({ action: 'failed', source, at }),
  read: (ids: number[]) => send({ action: 'read', ids }),
  readAll: (source: string | undefined, until: number) => send({ action: 'readAll', source, until }),
  visit: (source: string, at: number) => send({ action: 'visit', source, at }),
  summaries: (rows: { id: number; summary: Summary }[]) => send({ action: 'summaries', rows }),
  subscribe: (feed: { url: string; title: string; site?: string | null }, at: number) => send<boolean>({ action: 'subscribe', ...feed, at }),
  remove: (sources: string[]) => send({ action: 'remove', sources }),
  keep: (source: string, keep: boolean) => send({ action: 'keep', source, keep }),
  score: (source: string, score: WeekScore) => send({ action: 'score', source, score }),
}

const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string) => { try { localStorage.setItem(key, value) } catch { /* Session only. */ } }

export type Reader = ReturnType<typeof createReader>

/** Fetches the subscriptions a few at a time, whether or not the reader is open. GPT is only asked for summaries on request, and once a week for the scores. */
export function createReader(session: ReturnType<typeof createAiSession>) {
  const [rows, setRows] = createSignal<SourceRow[]>([])
  const [failed, setFailed] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal<ReadonlySet<string>>(new Set())
  const [summarizing, setSummarizing] = createSignal<ReadonlySet<number>>(new Set())
  const [auto, setAuto] = createSignal(stored(summarizeKey) === '1')
  const [asked, setAsked] = createSignal(Number(stored(cleanupKey)) || 0)
  const [now, setNow] = createSignal(Date.now())
  /** Counts what was stored, so that an open account shows new posts. */
  const [changes, setChanges] = createSignal(0)
  let ready = false
  let running = false
  let disposed = false
  const x = createXFollowing(session, {
    timeline: xSource.timeline,
    store: async list => { if (xStore.enabled()) await xStore.following(list).catch(() => { setFailed(true) }) },
  })
  const sources = createMemo(() => sourcesOf(rows(), now()))
  const followed = createMemo(() => followedOf(x.list(), now()))

  async function reload() {
    try {
      const saved = await readerStore.open()
      if (disposed) return
      setRows(saved.sources)
      if (!ready) x.load(saved.following)
      ready = true
      setFailed(false)
      setNow(Date.now())
    } catch { setFailed(true) }
    flush()
    return ready
  }
  const changed = () => { if (!disposed) { setChanges(count => count + 1); flush() } }
  async function forget(ids: string[]) {
    setRows(old => old.filter(row => !ids.includes(row.id)))
    flush()
    await readerStore.remove(ids).catch(() => { setFailed(true) })
    await reload()
    changed()
  }

  /** Whether a source is still subscribed to. It may have been removed while its posts were on their way. */
  const wanted = (id: string) => untrack(rows).some(row => row.id === id)

  /** Looks at one source now. Resolves to whether that worked. */
  async function look(id: string) {
    if (untrack(refreshing).has(id)) return false
    setRefreshing(ids => new Set([...ids, id]))
    flush()
    try {
      const handle = id.startsWith('x:') ? id.slice(2) : undefined
      const posts = handle ? postsOf(JSON.parse(await xSource.timeline(handle))) : (await readerSource.feed(id)).posts
      if (wanted(id)) await readerStore.put(id, posts, Date.now())
      return true
    } catch {
      if (wanted(id)) await readerStore.failed(id, Date.now()).catch(() => {})
      return false
    } finally {
      if (!disposed) { setRefreshing(ids => new Set([...ids].filter(other => other !== id))); flush() }
    }
  }

  async function lookAt(ids: string[]) {
    const waiting = [...ids]
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let id; !disposed && (id = waiting.shift());) await look(id)
    }))
    await reload()
    changed()
  }

  /** Scores the subscriptions once a week from their stored posts: accounts by the past week, feeds by a month, because they publish less often. */
  async function scoreSources() {
    const at = Date.now()
    const due = untrack(sources).filter(row => row.checked && row.total && at - (row.score?.at ?? 0) >= cleanupEvery).slice(0, 40)
    if (!due.length || !await session.check() || disposed) return
    const timelines = await Promise.all(due.map(async row => ({ row, timeline: timelineOf(row, await readerStore.posts({ source: row.id, unread: false, limit: 60 })) })))
    const span = (row: { handle?: string }) => row.handle ? cleanupEvery : feedSpan
    const asked = timelines.flatMap(({ row, timeline }) => judgeInput([timeline], at, span(row) / 86400000))
    try {
      // Public posts only. Neither who subscribes to them nor what was read is sent.
      const judged = asked.length ? readJudgements(await structuredTurn('accounts', JSON.stringify({ accounts: asked.map(({ handle, name, followers, posts }, i) => ({ id: i + 1, handle: handle.includes('/') ? name : '@' + handle, followers, posts })) }),
        await preferredModel(), AbortSignal.timeout(240000)), asked) : new Map()
      for (const { row, timeline } of timelines) {
        const { best: _, ...score } = scoreWeek(timeline, at, judged.get(timeline.handle.toLowerCase()), undefined, span(row))
        await readerStore.score(row.id, score)
      }
      await reload()
    } catch (error) { session.report(error) }
  }
  let scoredAt = 0

  async function tick() {
    if (running || disposed || !readerStore.enabled()) return
    running = true
    try {
      if (!ready && !await reload()) return
      setNow(Date.now())
      flush()
      const due = dueSources(untrack(sources), Date.now(), perTick)
      if (due.length) await lookAt(due.map(row => row.id))
      if (disposed) return
      x.tend()
      if (Date.now() - scoredAt >= 3600000) {
        scoredAt = Date.now()
        await scoreSources()
      }
    } finally { running = false }
  }

  /** Writes the missing summaries of the given posts, and keeps them for good. */
  async function summarize(posts: readonly Post[]) {
    const open = posts.filter(post => !post.summary && !untrack(summarizing).has(post.id)).slice(0, batch)
    if (!open.length) return
    if (!await session.check()) return 'signedOut' as const
    const ids = new Set(open.map(post => post.id))
    setSummarizing(old => new Set([...old, ...ids]))
    flush()
    try {
      const found = readSummaries(await structuredTurn('digest', JSON.stringify({ posts: summaryInput(open) }), await preferredModel(), AbortSignal.timeout(240000)), open)
      if (!found) throw new Error('Invalid summaries')
      await readerStore.summaries([...found].map(([id, summary]) => ({ id, summary })))
      changed()
    } catch (error) {
      session.report(error)
      return 'failed' as const
    } finally {
      if (!disposed) { setSummarizing(old => new Set([...old].filter(id => !ids.has(id)))); flush() }
    }
  }

  onSettled(() => {
    const run = () => void tick()
    queueMicrotask(run)
    const timer = setInterval(run, 60000)
    window.addEventListener('focus', run)
    const offRestore = onRestore(() => { ready = false; void reload() })
    return () => {
      offRestore()
      clearInterval(timer)
      window.removeEventListener('focus', run)
    }
  })
  onCleanup(() => { disposed = true })

  const weak = createMemo(() => cleanup(sources()))
  return {
    sources, followed, changes, failed, refreshing, summarizing, auto, gpt: session.state,
    x,
    unread: () => sources().reduce((sum, row) => sum + row.unread, 0),
    /** Accounts to clean up, once a week. */
    cleanupDue: () => now() - asked() >= cleanupEvery ? weak().length : 0,
    cleanupSeen: () => { const at = Date.now(); setAsked(at); store(cleanupKey, String(at)) },
    setAuto: (on: boolean) => { setAuto(on); store(summarizeKey, on ? '1' : '0') },
    posts: readerStore.posts,
    needsSummary, summarize,
    /** Opens an account: counts the visit and looks for new posts when the last look was a while ago. */
    async visit(id: string) {
      await readerStore.visit(id, Date.now()).catch(() => {})
      const row = untrack(sources).find(row => row.id === id)
      if (row && Date.now() - row.checked >= fresh) await lookAt([id])
      else await reload()
    },
    refresh: (id: string) => lookAt([id]),
    async markRead(posts: readonly Post[]) {
      const ids = posts.filter(post => !post.read).map(post => post.id)
      if (!ids.length) return
      await readerStore.read(ids)
      await reload()
    },
    async markAll(source?: string) {
      await readerStore.readAll(source, Date.now())
      await reload()
      changed()
    },
    /** Subscribes to an X account, to the author of a post or article on X, or to the feed behind an address. */
    async subscribe(address: string) {
      const author = xAuthor(address)
      let handle = author?.handle
      // The name in the address can be an old one, so the post itself is asked. It is good enough when nobody knows the post.
      if (author?.post) handle = await xSource.author({ ...author.post, session: !handle }).catch(error => { if (handle) return handle; throw error })
      if (handle) {
        const known = untrack(followed).find(row => row.id === xId(handle))
        const timeline: Timeline | undefined = known ? undefined : JSON.parse(await xSource.timeline(handle))
        const title = known?.name ?? timeline?.name ?? handle
        const added = await readerStore.subscribe({ url: 'https://x.com/' + (known?.handle ?? timeline?.handle ?? handle), title }, Date.now())
        if (added && timeline) await readerStore.put(xId(handle), postsOf(timeline), Date.now())
        // The score of the following list holds until the next weekly one.
        if (added && known?.score) await readerStore.score(xId(handle), known.score)
        await reload()
        if (added && known) void lookAt([xId(handle)])
        changed()
        return { id: xId(handle), title, added }
      }
      const url = feedUrl(address)
      if (!url) throw new Error('no-feed')
      const feed = await readerSource.feed(url)
      const added = await readerStore.subscribe({ url: feed.url, title: feed.title, site: feed.site ?? null }, Date.now())
      if (added) await readerStore.put(feed.url, feed.posts, Date.now())
      await reload()
      changed()
      return { id: feed.url, title: feed.title, added }
    },
    /** Ends subscriptions in Onebox. Nothing changes on X. */
    unsubscribe: forget,
    async keep(id: string, keep: boolean) {
      await readerStore.keep(id, keep)
      await reload()
    },
  }
}
