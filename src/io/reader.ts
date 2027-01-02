import { isTauri } from '@tauri-apps/api/core'
import { createEffect, createMemo, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { answersOf, arrived, cleanup, cleanupEvery, isQuestion, isTopic, withComments, dueSources, feedInput, feedUrl, needsSummary, postsOf, readSummaries, sampleOf, sourcesOf, summaryInput, thin, timelineOf, xAuthor, xId, type NewPost, type Post, type SourceRow, type Summary, type Comments } from '../core/reader'
import { fromOpml, toOpml } from '../core/opml'
import type { Timeline } from '../core/xBrief'
import { feedRules, scoreFeed, scoreWeek, type WeekScore } from '../core/xFollowing'
import { judgeInput, readJudgements } from '../core/xReview'
import type { createAiSession } from './aiSession'
import { invoke } from './invoke'
import { readQuestion } from './newsAnalysis'
import { onRestore } from './newsBackup'
import { readerSync } from './readerSync'
import { preferredModel, structuredTurn } from './structuredTurn'
import { xSource } from './xBrief'

const cleanupKey = 'onebox.reader.cleanup'
/** Set while there are posts that came after the subscriptions were last open. */
const arrivedKey = 'onebox.reader.arrived'
/** The reader's own RSSHub server. */
const hubKey = 'onebox.reader.rsshub'
const parallel = 4
/** Sources looked at per minute. */
const perTick = 16
const fresh = 15 * 60000
/** Blogs write less often than people post. */
const feedSpan = 30 * 86400000
const batch = 12
/** Feeds scored with one request, so that each gets enough text. The others follow an hour later. */
const feedsAtOnce = 8

export type Feed = { url: string; title: string; site?: string | null; icon?: string | null; posts: NewPost[] }
/** A feed somebody could mean by a name. `subscribers` and `weekly` are what Feedly counts. */
export type FeedOffer = { url: string; title: string; description?: string; icon?: string | null; subscribers?: number | null; weekly?: number | null }
/** What an address leads to, with its latest posts. Nothing is stored of it. */
export type FeedFound = { id: string; url: string; title: string; site?: string | null; icon?: string | null; posts: NewPost[] }
export const readerSource = {
  search: (query: string) => invoke<FeedOffer[]>('feed_search', { query }),
  feed: (url: string, icon: boolean, hub?: string) => invoke<Feed>('reader_feed', { url, icon, hub }),
  comments: (url: string) => invoke<Omit<Comments, 'read'>>('reader_comments', { url }),
  question: readQuestion,
  article: (url: string) => invoke<{ text: string; html: string }>('reader_article', { url }),
}
const send = <T = void>(request: { action: string } & Record<string, unknown>) => invoke<T>('reader_store', { request })
export const readerStore = {
  enabled: isTauri,
  open: () => send<{ sources: SourceRow[] }>({ action: 'open' }),
  posts: (query: { source?: string; unread: boolean; before?: number; limit: number }) => send<Post[]>({ action: 'posts', ...query }),
  put: (source: string, posts: NewPost[], at: number, icon?: string | null) => send<number>({ action: 'put', source, posts, at, icon }),
  failed: (source: string, at: number) => send({ action: 'failed', source, at }),
  read: (ids: number[]) => send({ action: 'read', ids }),
  readAll: (source: string | undefined, until: number) => send({ action: 'readAll', source, until }),
  visit: (source: string, at: number) => send({ action: 'visit', source, at }),
  summaries: (rows: { id: number; summary: Summary }[]) => send({ action: 'summaries', rows }),
  full: (id: number, text: string, html: string) => send({ action: 'full', id, text, html }),
  discard: (ids: number[], gone: boolean) => send({ action: 'discard', ids, gone }),
  comments: (id: number) => send<Comments | null>({ action: 'comments', id }),
  saveComments: (id: number, comments: Comments) => send({ action: 'saveComments', id, comments }),
  html: (id: number) => send<string>({ action: 'html', id }),
  note: (id: number, path: string | null) => send({ action: 'note', id, path }),
  subscribe: (feed: { url: string; title: string; site?: string | null }, at: number) => send<boolean>({ action: 'subscribe', ...feed, at }),
  rename: (source: string, name: string) => send({ action: 'rename', source, name }),
  order: (sources: string[]) => send({ action: 'order', sources }),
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
  const [hub, setHub] = createSignal(stored(hubKey) ?? '')
  const [asked, setAsked] = createSignal(Number(stored(cleanupKey)) || 0)
  const [now, setNow] = createSignal(Date.now())
  const [news, setNews] = createSignal(stored(arrivedKey) === '1')
  let shown = false
  function announce(on: boolean) {
    setNews(on)
    store(arrivedKey, on ? '1' : '')
  }
  /** Counts what was stored, so that an open account shows new posts. */
  const [changes, setChanges] = createSignal(0)
  /** Articles being read, and those that could not be. The latter are tried again after a restart or by hand. */
  const [fetching, setFetching] = createSignal<ReadonlySet<number>>(new Set())
  const visits = new Map<number, Promise<Comments>>()
  const pictured = new Set<string>()
  // Zhihu wants to see a person first. Until then, no other question is tried.
  let refused = 0
  /** Reads the page of a question: the description as it is laid out, and the top answers. */
  function visitQuestion({ id, url }: Pick<Post, 'id' | 'url'>) {
    const going = visits.get(id)
    if (going) return going
    const visit = (async () => {
      setFetching(ids => new Set([...ids, id]))
      flush()
      try {
        const needed = (error: unknown) => error instanceof Error && /^site-/.test(error.message)
        // A page that did not load gets a second chance, one that needs the reader does not.
        const { detail, replies } = await readerSource.question(url).catch(error => { if (!needed(error)) return readerSource.question(url)
          if (error.message === 'site-verify') refused = Date.now()
          throw error
        })
        refused = 0
        const answers = answersOf(replies, Date.now())
        // A page without answers does not take back those that were there.
        const before = answers.rows.length ? null : await readerStore.comments(id).catch(() => null)
        if (before?.rows.length) return before
        await readerStore.saveComments(id, answers).catch(() => {})
        if (detail) {
          await readerStore.full(id, detail.text, detail.html).catch(() => {})
          changed()
        }
        return answers
      } finally {
        visits.delete(id)
        if (!disposed) { setFetching(ids => without(ids, id)); flush() }
      }
    })()
    visits.set(id, visit)
    return visit
  }
  const [closed, setClosed] = createSignal<ReadonlySet<number>>(new Set())
  let ready = false
  let running = false
  let disposed = false
  const sources = createMemo(() => sourcesOf(rows(), now()))

  /** An order on its way to the store. What is read meanwhile must not bring the one before it back. */
  let placing: string[] | undefined
  let placings = 0
  let placed: Promise<void> = Promise.resolve()
  const inPlace = (list: SourceRow[], ids: string[]) => list.map(row => { const at = ids.indexOf(row.id); return { ...row, position: at < 0 ? null : at } })
  async function reload() {
    try {
      let saved, before
      do {
        before = placings
        saved = await readerStore.open()
        if (disposed) return
      } while (before !== placings && !placing)
      // A source that keeps only its newest posts can have new ones without having more.
      const last = new Map(untrack(rows).map(row => [row.id, row]))
      if (ready && !shown && saved.sources.some(row => row.unread && (row.unread > (last.get(row.id)?.unread ?? 0) || (row.latest ?? 0) > (last.get(row.id)?.latest ?? 0)))) announce(true)
      setRows(placing ? inPlace(saved.sources, placing) : saved.sources)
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
    share()
  }
  /** Waits for the other computers' part only when there are any. */
  const synced = async () => {
    const done = readerSync.now()
    if (readerSync.state().last) await done
  }
  /** Tells the other computers soon, with whatever else is done until then. */
  let sharing: ReturnType<typeof setTimeout> | undefined
  function share() {
    clearTimeout(sharing)
    sharing = setTimeout(() => { if (!disposed) void readerSync.now() }, 3000)
  }

  /** Whether a source is still subscribed to. It may have been removed while its posts were on their way. */
  const wanted = (id: string) => untrack(rows).some(row => row.id === id)

  /** Looks at one source now. Resolves to how many posts are new, or to nothing when that failed. */
  async function look(id: string) {
    if (untrack(refreshing).has(id)) return 0
    setRefreshing(ids => new Set([...ids, id]))
    flush()
    try {
      const handle = id.startsWith('x:') ? id.slice(2) : undefined
      const known = untrack(rows).find(row => row.id === id)?.icon
      // Sites change their icons, and one that could not be had may be there now. Once after every start is enough.
      const anew = !pictured.has(id)
      pictured.add(id)
      const timeline: Timeline | undefined = handle ? JSON.parse(await xSource.timeline(handle)) : undefined
      const feed = timeline ? { posts: postsOf(timeline), icon: timeline.avatar } : await readerSource.feed(id, known == null || anew, untrack(hub) || undefined)
      return wanted(id) ? await readerStore.put(id, arrived(id, feed.posts, Date.now()), Date.now(), feed.icon || (known == null ? feed.icon : undefined)) || 0 : 0
    } catch {
      if (wanted(id)) await readerStore.failed(id, Date.now()).catch(() => {})
      return
    } finally {
      if (!disposed) { setRefreshing(ids => new Set([...ids].filter(other => other !== id))); flush() }
    }
  }

  async function lookAt(ids: string[]) {
    const waiting = [...ids]
    const found: (number | undefined)[] = []
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let id; !disposed && (id = waiting.shift());) found.push(await look(id))
    }))
    // What was read on another computer may have arrived only now.
    await synced()
    await reload()
    changed()
    // Nothing when none of them could be read.
    return found.some(count => count !== undefined) ? found.reduce<number>((sum, count) => sum + (count ?? 0), 0) : undefined
  }

  const without = <T,>(ids: ReadonlySet<T>, id: T) => new Set([...ids].filter(other => other !== id))
  /** Reads the articles themselves where a feed gave little more than a title. No GPT is involved. */
  async function complete(posts: readonly Post[]): Promise<Post[]> {
    const done = [...posts]
    const waiting = [...posts.entries()].filter(([, post]) => thin(post) && !untrack(fetching).has(post.id))
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let next; !disposed && (next = waiting.shift());) {
        const [i, post] = next
        setFetching(ids => new Set([...ids, post.id]))
        flush()
        try {
          const page = await readerSource.article(post.url)
          const text = page.text.trim()
          // A sign-in page or a cookie notice says less than an article.
          if (text.length < Math.max(200, post.text.length)) throw new Error('No article')
          await readerStore.full(post.id, text, page.html)
          done[i] = { ...post, text, whole: true }
          setClosed(ids => without(ids, post.id))
        } catch { if (!disposed) setClosed(ids => new Set([...ids, post.id])) }
        if (!disposed) { setFetching(ids => without(ids, post.id)); flush() }
      }
    }))
    return done
  }

  /** Scores the subscriptions once a week from their stored posts. Many share one request: accounts by the past week, feeds by a month, because they publish less often. */
  async function scoreSources(signal: AbortSignal) {
    const at = Date.now()
    const due = untrack(sources).filter(row => row.checked && row.total && (at - (row.score?.at ?? 0) >= cleanupEvery || (!row.handle && row.score?.rules !== feedRules)))
    if (!due.length || !await session.check() || signal.aborted) return
    const stored = (row: { id: string }) => readerStore.posts({ source: row.id, unread: false, limit: 60 })
    const accounts = await Promise.all(due.filter(row => row.handle).slice(0, 40).map(async row => ({ row, timeline: timelineOf(row, await stored(row)) })))
    const feeds = await Promise.all(due.filter(row => !row.handle).slice(0, feedsAtOnce).map(async row => {
      const posts = await stored(row)
      const sample = await complete(sampleOf(posts, at - feedSpan))
      return { row, posts: posts.map(post => sample.find(read => read.id === post.id) ?? post), sample }
    }))
    if (signal.aborted) return
    // Public posts only. Neither who subscribes to them nor what was read is sent.
    try {
      const asked = judgeInput(accounts.map(item => item.timeline), at, cleanupEvery / 86400000, Math.max(150, Math.min(280, Math.floor(24000 / (3 * Math.max(1, accounts.length))))))
      const judged = asked.length ? readJudgements(await structuredTurn('accounts', JSON.stringify({ accounts: asked.map(({ handle, followers, posts }, i) => ({ id: i + 1, handle: '@' + handle, followers, posts })) }),
        await preferredModel(), AbortSignal.any([signal, AbortSignal.timeout(240000)])), asked) : new Map()
      for (const { row, timeline } of accounts) {
        if (signal.aborted) return
        const { best: _, ...score } = scoreWeek(timeline, at, judged.get(timeline.handle.toLowerCase()))
        await readerStore.score(row.id, score)
      }
      if (signal.aborted) return
      const shown = feeds.filter(feed => feed.sample.length)
      const rated = shown.length ? readJudgements(await structuredTurn('feeds', JSON.stringify({ feeds: feedInput(shown.map(({ row, posts, sample }) => ({ name: row.title || row.name, titles: posts.map(post => post.title), sample }))) }),
        await preferredModel(), AbortSignal.any([signal, AbortSignal.timeout(240000)])), shown.map(({ row }) => ({ handle: row.id }))) : new Map()
      for (const { row, posts } of feeds) {
        if (signal.aborted) return
        await readerStore.score(row.id, scoreFeed(timelineOf(row, posts), at, feedSpan, rated.get(row.id.toLowerCase())))
      }
    } catch (error) { if (!signal.aborted) session.report(error) }
    if (!signal.aborted) await reload()
  }
  let scoredAt = 0
  let scoring: AbortController | undefined
  createEffect(session.automatic, enabled => {
    if (!enabled) {
      scoredAt = 0
      scoring?.abort()
    } else if (ready) void tick()
  })

  async function tick() {
    if (running || disposed || !readerStore.enabled()) return
    running = true
    try {
      if (!ready && !await reload()) return
      await synced()
      if (disposed) return
      setNow(Date.now())
      flush()
      const due = dueSources(untrack(sources), Date.now(), perTick)
      if (due.length) await lookAt(due.map(row => row.id))
      if (disposed) return
      if (session.automatic() && Date.now() - scoredAt >= 3600000) {
        scoredAt = Date.now()
        scoring = new AbortController()
        try { await scoreSources(scoring.signal) } finally { scoring = undefined }
      }
    } finally { running = false }
  }

  /** Writes the missing summaries of the given posts with one request, and keeps them for good. */
  async function summarize(posts: readonly Post[]) {
    const open = posts.filter(post => !post.summary && !untrack(summarizing).has(post.id)).slice(0, batch)
    if (!open.length) return
    if (!await session.check()) return session.state() === 'signedOut' || session.state() === 'expired' ? 'signedOut' as const : 'failed' as const
    const ids = new Set(open.map(post => post.id))
    setSummarizing(old => new Set([...old, ...ids]))
    flush()
    try {
      // A title alone is nothing to summarize.
      const ready = (await complete(open)).filter(post => !thin(post) || post.text.length > 60)
      if (!ready.length) return 'closed' as const
      const found = readSummaries(await structuredTurn('digest', JSON.stringify({ posts: summaryInput(await Promise.all(ready.map(async post => isTopic(post.url) || isQuestion(post.url) ? withComments(post, await readerStore.comments(post.id).catch(() => null)) : post))) }), await preferredModel(), AbortSignal.timeout(240000)), ready)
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
    const offRestore = onRestore(() => { ready = false; void reload().then(changed) })
    return () => {
      offRestore()
      clearTimeout(sharing)
      clearInterval(timer)
      window.removeEventListener('focus', run)
    }
  })
  onCleanup(() => { disposed = true; scoring?.abort() })

  /** An X account, the author of a post or article on X, or the feed behind an address, with the latest posts. */
  async function lookUp(address: string): Promise<FeedFound> {
    const author = xAuthor(address)
    let handle = author?.handle
    // The name in the address can be an old one, so the post itself is asked. It is good enough when nobody knows the post.
    if (author?.post) {
      // /i/article carries an article ID, not a public status ID.
      if (!author.post.article) handle = await xSource.author(author.post.id).catch(() => handle)
      if (!handle) throw new Error('x-author')
    }
    if (handle) {
      // Posts come from FxTwitter, without an account.
      const timeline: Timeline = JSON.parse(await xSource.timeline(handle))
      return { id: xId(handle), url: 'https://x.com/' + (timeline.handle ?? handle), title: timeline.name ?? handle, icon: timeline.avatar, posts: postsOf(timeline) }
    }
    const url = feedUrl(address)
    if (!url) throw new Error('no-feed')
    const feed = await readerSource.feed(url, true, untrack(hub) || undefined)
    return { ...feed, id: feed.url }
  }

  const weak = createMemo(() => cleanup(sources()))
  return {
    sources, changes, failed, refreshing, summarizing, gpt: session.state,
    hub, setHub: (address: string) => { setHub(address); store(hubKey, address) },
    unread: () => sources().reduce((sum, row) => sum + row.unread, 0),
    /** Whether something came since the subscriptions were last open. */
    news,
    /** Tells whether the subscriptions are on screen. Opening them is enough, nothing has to be read. */
    show(open: boolean) {
      shown = open
      if (open) announce(false)
    },
    /** Accounts to clean up, once a week. */
    cleanupDue: () => now() - asked() >= cleanupEvery ? weak().length : 0,
    cleanupSeen: () => { const at = Date.now(); setAsked(at); store(cleanupKey, String(at)) },
    posts: readerStore.posts,
    /** Whether a summary would help and can be had. */
    needsSummary: (post: Post) => needsSummary(post) && !(thin(post) && closed().has(post.id)), summarize,
    fetching, closed,
    /** The text of a post with its structure, or nothing when only plain text is there. */
    html: (id: number) => readerStore.html(id).catch(() => ''),
    /** What others answered to a topic of a forum: at once what is stored, and what is new when that is some minutes old. */
    async comments(post: Pick<Post, 'id' | 'url'>, show: (comments: Comments) => void) {
      const question = isQuestion(post.url)
      if (!question && !isTopic(post.url)) return
      const known = await readerStore.comments(post.id).catch(() => null)
      // Answers from before their layout was kept are read again.
      if (known && (!question || known.layout)) show(known)
      // Its own page is read by `question`.
      if (question) return
      if (known && Date.now() - known.read < 10 * 60000) return
      const read = await readerSource.comments(post.url)
      const comments = { ...read, read: Date.now() }
      // A shorter answer means that later pages were refused this time.
      if (known && known.rows.length > comments.rows.length) return
      show(comments)
      await readerStore.saveComments(post.id, comments).catch(() => {})
    },
    /** Reads a question from its own page, once, or `again` when the reader wants that. Resolves to its answers, or to nothing when all of it is here. */
    async question(post: Pick<Post, 'id' | 'url' | 'whole'>, again = false) {
      if (!isQuestion(post.url)) return
      if (again) return visitQuestion(post)
      const known = await readerStore.comments(post.id).catch(() => null)
      // Somebody may have answered meanwhile where nobody had.
      if (post.whole && known?.layout && (known.rows.length || Date.now() - known.read < 30 * 60000)) return
      if (Date.now() - refused < 30 * 60000) throw new Error('site-verify')
      return visitQuestion(post)
    },
    /** Throws a post away for good, or brings it back. */
    async discard(id: number, gone = true) {
      await readerStore.discard([id], gone)
      await reload()
      changed()
      share()
    },
    /** Remembers where a post was saved, or that the note is gone. */
    async noted(id: number, path: string | null) {
      await readerStore.note(id, path)
      changed()
    },
    /** Reads one article from its own page. */
    async readWhole(post: Post) {
      await complete([post])
      changed()
    },
    /** Opens an account: counts the visit and looks for new posts when the last look was a while ago. */
    async visit(id: string) {
      await readerStore.visit(id, Date.now()).catch(() => {})
      const row = untrack(sources).find(row => row.id === id)
      if (row && Date.now() - row.checked >= fresh) await lookAt([id])
      else await reload()
    },
    refresh: (id: string) => lookAt([id]),
    refreshAll: () => lookAt(untrack(rows).map(row => row.id)),
    async markRead(posts: readonly Post[]) {
      const ids = posts.filter(post => !post.read).map(post => post.id)
      if (!ids.length) return
      await readerStore.read(ids)
      await reload()
      share()
    },
    async markAll(source?: string) {
      await readerStore.readAll(source, Date.now())
      await reload()
      changed()
      share()
    },
    /** Looks for feeds by their name. */
    search: (query: string) => readerSource.search(query),
    /** An article from its own page, without storing it. */
    article: (url: string) => readerSource.article(url),
    /** What an address leads to, without storing anything. */
    lookUp,
    /** Subscribes to what an address leads to, which may have been looked at already. */
    async subscribe(address: string, seen?: FeedFound) {
      const { id, url, title, site, icon, posts } = seen ?? await lookUp(address)
      const added = await readerStore.subscribe({ url, title, site: site ?? null }, Date.now())
      if (added) await readerStore.put(id, arrived(id, posts, Date.now()), Date.now(), icon)
      await reload()
      changed()
      share()
      return { id, title, added }
    },
    /** Gives a source a name of the reader's own, or with an empty one its own name back. */
    async rename(id: string, name: string) {
      await readerStore.rename(id, name)
      await reload()
      share()
    },
    /** Keeps the order made by hand. An empty one goes by the latest update again. */
    async order(ids: string[]) {
      placing = ids
      placings++
      setRows(old => inPlace(old, ids))
      flush()
      // One after the other, so that the last one made is the last one noted.
      await (placed = placed.then(() => readerStore.order(ids)).catch(() => { setFailed(true) }))
      if (placing === ids) { placing = undefined; placings++ }
      await reload()
      share()
    },
    /** The list of subscriptions as a file for another computer or reader. */
    list: () => toOpml(untrack(sources), new Date()),
    /** Subscribes to everything in such a file. What is here already stays as it is. */
    async take(text: string) {
      const listed = fromOpml(text)
      if (!listed) throw new Error('no-opml')
      const first = !untrack(rows).length
      let added = 0
      for (const { url, title, site } of listed) if (await readerStore.subscribe({ url, title, site: site ?? null }, Date.now()).catch(() => false)) added++
      await reload()
      // The order comes along, too, unless there is one here already.
      if (first && added) {
        const ids = new Map(untrack(rows).map(row => [row.url.toLowerCase(), row.id]))
        await readerStore.order(listed.flatMap(row => ids.get(row.url.toLowerCase()) ?? [])).catch(() => {})
        await reload()
      }
      changed()
      void tick()
      return { added, all: listed.length }
    },
    /** Ends subscriptions in Onebox. Nothing changes on X. */
    unsubscribe: forget,
    async keep(id: string, keep: boolean) {
      await readerStore.keep(id, keep)
      await reload()
      share()
    },
  }
}
