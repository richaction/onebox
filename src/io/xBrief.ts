import { isTauri } from '@tauri-apps/api/core'
import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { accountWeights, candidates, editAccounts, fitTexts, followed, mergeAccounts, originalItems, readItems, readSince, type Account, type FoundAccount, type Timeline, type XBrief, type XItem } from '../core/xBrief'
import { newsSlot } from '../core/dailyNews'
import { activeLead, adjustWeights, brokenAccounts, findLeads, freshPlaces, judgeInput, pickFresh, readJudgements, record, recordsKept, reviewDue, scoreAccounts, trialPeriod, weakAccounts, type XRecord, type XReview } from '../core/xReview'
import { createAiSession } from './aiSession'
import { invoke } from './invoke'
import { onRestore } from './newsBackup'
import { preferredModel, structuredTurn } from './structuredTurn'

const accountsKey = 'onebox.x-accounts'
const readKey = 'onebox.x-brief.read'
const retryDelay = 15 * 60000
const maximumTries = 3
const parallel = 5
// Two days of briefs, to recognize what was already shown.
const remembered = 6

export type XFound = { slot: number; items: XItem[] }
type Snapshot = { slots: number[]; recent: XBrief[]; accounts: Account[]; records?: XRecord[]; reviews?: XReview[] }
export type Profile = { handle: string; name?: string; followers?: number; description?: string }
// Only the public service. A daily routine in the reader's own X session could get the account restricted.
export const xSource = {
  timeline: (handle: string) => invoke<string>('x_timeline', { handle }),
  profile: (account: FoundAccount) => invoke<string>('x_profile', { handle: account.handle, post: account.post }),
}
export const xStore = {
  enabled: isTauri,
  open: () => invoke<Snapshot>('news_store', { request: { action: 'xOpen' } }),
  load: (slot: number) => invoke<XBrief>('news_store', { request: { action: 'xLoad', slot } }),
  search: (query: string) => invoke<XFound[]>('news_store', { request: { action: 'xSearch', query } }),
  accounts: (accounts: Account[]) => invoke<void>('news_store', { request: { action: 'xAccounts', accounts } }),
  record: (record: XRecord) => invoke<void>('news_store', { request: { action: 'xRecord', record } }),
  review: (review: XReview) => invoke<void>('news_store', { request: { action: 'xReview', review } }),
  save: (brief: XBrief) => invoke<void>('news_store', { request: { action: 'xSave', brief } }),
}

type Status = 'idle' | 'working' | 'failed'
export type XBriefs = ReturnType<typeof createXBriefs>

// Accounts of a window without the native database, or saved before they moved into it.
function localAccounts(): Account[] {
  try {
    const value = JSON.parse(localStorage.getItem(accountsKey) ?? '[]')
    if (Array.isArray(value)) return value.filter(row => typeof row?.handle === 'string' && Number.isFinite(row.updated))
    const rows = (list: unknown, following: boolean) => (Array.isArray(list) ? list : []).filter(row => typeof row === 'string')
      .map(handle => ({ handle, following, updated: 1 }))
    return mergeAccounts([...rows(value?.added, true), ...rows(value?.removed, false)],
      Object.entries(value?.weights ?? {}).filter((row): row is [string, number] => Number.isFinite(row[1]))
        .map(([handle, weight]) => ({ handle, weight, updated: 1 })))
  } catch { return [] }
}

/** Who an account is. The public service often misses an account that exists, so failing proves nothing. */
export const lookUpAccount = async (account: FoundAccount): Promise<Profile> => JSON.parse(await xSource.profile(account))

// Three briefs a day, on the same schedule as the Zhihu trends, made in the background whether or not the panel is open.
export function createXBriefs(session = createAiSession()) {
  const [recent, setRecent] = createSignal<XBrief[]>([])
  const [older, setOlder] = createSignal<XBrief>()
  const [index, setIndex] = createSignal<number[]>([])
  const [status, setStatus] = createSignal<Status>('idle')
  const [storageError, setStorageError] = createSignal(false)
  const [accounts, setAccounts] = createSignal(localAccounts())
  const [records, setRecords] = createSignal<XRecord[]>([])
  const [reviews, setReviews] = createSignal<XReview[]>([])
  const [reviewing, setReviewing] = createSignal(false)
  let seen = 0
  try { seen = Number(localStorage.getItem(readKey)) || 0 } catch { /* Session only. */ }
  const [read, setRead] = createSignal(seen)
  const latest = () => recent()[0] as XBrief | undefined
  const briefs = createMemo(() => older() && !recent().some(brief => brief.slot === older()!.slot) ? [...recent(), older()!] : recent())
  let ready = !xStore.enabled()
  let running = false
  let disposed = false
  let tries = { slot: 0, count: 0, at: 0 }
  const unsaved: Account[] = []

  async function open() {
    if (ready) return true
    try {
      const saved = await xStore.open()
      setIndex(saved.slots)
      setRecent(saved.recent)
      setRecords(saved.records ?? [])
      setReviews(saved.reviews ?? [])
      setStorageError(false)
      ready = true
      // Accounts used to live in the web view's storage. Move them over once.
      const legacy = untrack(accounts).filter(row => !unsaved.includes(row))
      if (legacy.length) unsaved.unshift(...legacy)
      setAccounts(rows => mergeAccounts(saved.accounts, rows))
      await storeAccounts()
    } catch { setStorageError(true) }
    flush()
    return ready
  }

  async function storeAccounts() {
    const batch = [...unsaved]
    try {
      await xStore.accounts(batch)
      for (const row of batch) unsaved.splice(unsaved.indexOf(row), 1)
      if (!unsaved.length) localStorage.removeItem(accountsKey)
      // Unsaved rows stay queued for the next tick.
    } catch { setStorageError(true) }
  }

  function change(rows: Account[]) {
    if (!rows.length) return
    const merged = mergeAccounts(untrack(accounts), rows)
    setAccounts(merged)
    flush()
    if (!xStore.enabled()) {
      try { localStorage.setItem(accountsKey, JSON.stringify(merged)) } catch { /* Session only. */ }
      return
    }
    // Save complete rows, so that a rating never drops a name or the other way round.
    unsaved.push(...merged.filter(row => rows.some(changed => changed.handle.toLowerCase() === row.handle.toLowerCase())))
    if (ready) void storeAccounts()
  }

  async function collect() {
    const handles = followed(untrack(accounts))
    const timelines: Timeline[] = []
    const waiting = [...handles]
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let handle; !disposed && (handle = waiting.shift());) {
        try { timelines.push(JSON.parse(await xSource.timeline(handle))) } catch { /* Counted as unread in the brief. */ }
      }
    }))
    return { timelines, accounts: handles.length, read: timelines.length }
  }

  // Kept for the review that may follow, which judges the same posts.
  let gathered: Timeline[] = []

  async function saveReview(review: XReview) {
    setReviews(rows => [review, ...rows])
    if (xStore.enabled()) await xStore.review(review).catch(() => { setStorageError(true) })
  }

  /** Drops what stopped working after every brief, and every three days rates all accounts and tries new ones. */
  async function maintain() {
    const now = Date.now()
    const rows = untrack(accounts)
    const broken = brokenAccounts(untrack(records), rows, now)
    if (broken.length) {
      change(broken.map(({ handle }) => ({ handle, following: false, by: 'ai', trial: 0, updated: now })))
      await saveReview({ at: now, scores: [], removed: broken, added: [], raised: [], lowered: [] })
    }
    flush()
    if (!reviewDue(untrack(records), untrack(reviews), now)) return
    setReviewing(true)
    try { await review(now) } finally { setReviewing(false) }
  }

  async function review(now: number) {
    const rows = untrack(accounts)
    const previous = untrack(reviews).find(row => row.scores.length)
    // A whole week counts each time. Three days alone would be too few posts to go by.
    const span = untrack(records).filter(row => now - row.fetched < 7.5 * 86400000)
    const timelines = gathered.filter(row => followed(rows).some(handle => handle.toLowerCase() === row.handle.toLowerCase()))
    const leads: (ReturnType<typeof findLeads>[number] & { timeline: Timeline })[] = []
    for (const lead of findLeads(untrack(records).filter(row => now - row.fetched < 14 * 86400000), rows, previous?.scores ?? [], now)) {
      if (disposed) return
      try {
        const timeline: Timeline = JSON.parse(await xSource.timeline(lead.handle))
        if (activeLead(timeline, now)) leads.push({ ...lead, handle: timeline.handle, timeline })
      } catch { /* Not available this time. */ }
    }
    const asked = judgeInput([...timelines, ...leads.map(row => row.timeline)], now)
    // Only public posts are sent. Neither the ratings nor who is followed by hand are.
    const judged = readJudgements(await structuredTurn('accounts', JSON.stringify({ accounts: asked.map((row, i) => ({ id: i + 1, ...row, handle: '@' + row.handle })) }),
      await preferredModel(), AbortSignal.timeout(240000)), asked)
    // Without a judgement of most accounts the review waits for the next brief instead.
    if (disposed || judged.size < asked.length / 2) return
    const scores = scoreAccounts(span, rows, judged, previous)
    const removed = weakAccounts(scores, rows, previous, now)
    const gone = new Set(removed.map(row => row.handle.toLowerCase()))
    const added = pickFresh(leads, judged, freshPlaces(rows, removed.length))
    const moved = adjustWeights(scores, rows).filter(row => !gone.has(row.handle.toLowerCase()))
    const passed = rows.filter(row => row.following !== false && row.trial && row.trial <= now && !gone.has(row.handle.toLowerCase()))
    const changes = new Map<string, Account>()
    const set = (row: Account) => changes.set(row.handle.toLowerCase(), { ...changes.get(row.handle.toLowerCase()), ...row })
    for (const { handle, auto } of moved) set({ handle, auto, updated: now })
    for (const { handle } of passed) set({ handle, trial: 0, updated: now })
    for (const { handle } of removed) set({ handle, following: false, by: 'ai', trial: 0, auto: 0, updated: now })
    for (const { handle, timeline } of added) {
      set({ handle, following: true, by: 'ai', trial: now + trialPeriod, updated: now, ...(timeline.name && { name: timeline.name }), ...(timeline.followers && { followers: timeline.followers }) })
    }
    change([...changes.values()])
    await saveReview({ at: now, scores, removed, added: added.map(({ handle, timeline, reason, by }) => ({ handle, name: timeline.name, reason, by })),
      raised: moved.filter(row => row.step > 0).map(row => row.handle), lowered: moved.filter(row => row.step < 0).map(row => row.handle) })
  }

  async function save(brief: XBrief) {
    if (disposed) return
    setRecent(rows => [brief, ...rows.filter(row => row.slot !== brief.slot)].slice(0, remembered))
    setIndex(slots => slots.includes(brief.slot) ? slots : [brief.slot, ...slots])
    if (xStore.enabled()) await xStore.save(brief).catch(() => { setStorageError(true) })
    flush()
  }

  let controller: AbortController | undefined
  session.onPause(() => controller?.abort())
  async function make(slot: number, cached?: XBrief) {
    const earlier = untrack(recent).filter(brief => brief.slot < slot)
    const now = Date.now()
    const since = readSince(now, earlier[0])
    let raw = cached
    if (!raw) {
      const { timelines, ...counts } = await collect()
      if (disposed || counts.read < counts.accounts / 3) return 'failed'
      gathered = timelines
      const shown = new Set(earlier.flatMap(brief => brief.items.flatMap(item => item.posts.map(post => post.id))))
      const posts = candidates(timelines, now, accountWeights(untrack(accounts)), shown, since)
      raw = { slot, fetched: now, hours: Math.round((now - since) / 3600000), ...counts, posts: posts.length, items: originalItems(posts) }
      await save(raw)
    }
    if (!await session.check() || disposed) return 'idle'
    const posts = raw.items.flatMap(item => item.posts)
    let items: XItem[] = []
    if (posts.length) {
      controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240000)])
      try {
        // Only public posts are sent, never the account list or what the reader opened.
        const texts = fitTexts(posts)
        const input = posts.map((post, i) => ({ id: i + 1, author: '@' + post.handle, followers: post.followers, likes: post.likes, boost: post.boost,
          text: texts[i], ...(post.quote && { quoted: post.quote.text.slice(0, 160) }) }))
        const output = await structuredTurn('posts', JSON.stringify({ covered: earlier.flatMap(brief => brief.items.map(item => item.title)), posts: input }), await preferredModel(), signal)
        const summaries = readItems(output, posts)
        if (disposed || signal.aborted || !summaries) return 'idle'
        items = summaries
        if (items.length) {
          // A published original may already be bookmarked or found in history.
          const cited = new Set(items.flatMap(item => item.posts.map(post => post.id)))
          const remaining = cached?.items.filter(item => !cited.has(item.posts[0].id)) ?? []
          await save({ ...raw, items: [...items, ...remaining] })
        }
      } catch (error) {
        if (!signal.aborted) session.report(error)
        // The original edition remains readable if GPT is unavailable.
        return 'idle'
      } finally { controller = undefined }
    }
    // Only AI selections over a fresh collection count toward account scores.
    if (cached || disposed) return 'idle'
    const gave = record(slot, now, since, followed(untrack(accounts)), gathered, posts, items)
    setRecords(rows => [gave, ...rows.filter(row => row.slot !== slot && now - row.fetched < recordsKept)])
    if (xStore.enabled()) await xStore.record(gave).catch(() => { setStorageError(true) })
    flush()
    return 'idle'
  }

  async function check(force = false) {
    if (running || disposed) return
    running = true
    try {
      if (!await open()) return
      if (unsaved.length) await storeAccounts()
      const now = Date.now()
      const slot = newsSlot(now)
      if (tries.slot !== slot) tries = { slot, count: 0, at: 0 }
      const current = untrack(latest)
      const cached = !force && current?.slot === slot ? current : undefined
      if (cached && (!cached.items[0]?.original || !await session.check())) return
      if (!force && (tries.count >= maximumTries || now - tries.at < retryDelay)) return
      setStatus('working')
      const result = await make(slot, cached).catch(() => 'failed' as const)
      if (disposed) return
      setStatus(result)
      tries = { slot, count: tries.count + 1, at: Date.now() }
      if (result === 'idle' && !cached && untrack(records)[0]?.slot === slot && session.state() === 'ready') await maintain().catch(() => {})
      gathered = []
    } finally { running = false }
  }

  session.onReady(() => {
    tries = { slot: 0, count: 0, at: 0 }
    void check()
  })
  onSettled(() => {
    const tick = () => void check()
    queueMicrotask(tick)
    const timer = setInterval(tick, 60000)
    window.addEventListener('focus', tick)
    const offRestore = onRestore(() => {
      ready = !xStore.enabled()
      void open()
    })
    return () => {
      offRestore()
      clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  })
  onCleanup(() => { disposed = true; controller?.abort() })

  return { briefs, latest, slots: index, status, storageError, accounts, records, reviews, reviewing,
    /** Keeps an account from now on, as one the reader chose. */
    keep: (handle: string) => change([{ handle, following: true, by: 'manual', trial: 0, updated: Date.now() }]),
    drop: (handle: string) => change([{ handle, following: false, by: 'manual', trial: 0, updated: Date.now() }]),
    unread: () => status() !== 'working' && (latest()?.fetched ?? 0) > read() && !!latest()?.items.length,
    markRead(fetched: number) {
      if (fetched <= untrack(read)) return
      setRead(fetched)
      try { localStorage.setItem(readKey, String(fetched)) } catch { /* Session only. */ }
    },
    async select(slot: number) {
      if (untrack(briefs).some(brief => brief.slot === slot)) return
      setOlder(await xStore.load(slot))
    },
    /** Finds the words in every saved brief, newest first. */
    async search(query: string) {
      if (!await open()) throw new Error('News archive unavailable')
      return xStore.search(query)
    },
    follow: (handles: string[]) => change(editAccounts(untrack(accounts), handles, Date.now())),
    /** Follows accounts besides the current ones, and returns how many were new. */
    add(profiles: Profile[]) {
      const before = followed(untrack(accounts)).map(handle => handle.toLowerCase())
      const fresh = profiles.filter(({ handle }, i) => !before.includes(handle.toLowerCase())
        && profiles.findIndex(other => other.handle.toLowerCase() === handle.toLowerCase()) === i)
      change(fresh.map(({ handle, name, followers }) => ({ handle, following: true, by: 'manual' as const, trial: 0, updated: Date.now(), ...(name && { name }), ...(followers && { followers }) })))
      return fresh.length
    },
    /** Shifts how often an account's posts are chosen, from the next brief on. */
    rate(item: XItem, step: 1 | -1) {
      const weights = Object.fromEntries(untrack(accounts).map(row => [row.handle.toLowerCase(), row.weight ?? 0]))
      change([...new Set(item.posts.map(post => post.handle.toLowerCase()))].map(handle => ({ handle: item.posts.find(post => post.handle.toLowerCase() === handle)!.handle,
        weight: Math.max(-3, Math.min(3, (weights[handle] ?? 0) + step)), updated: Date.now() })))
    },
    refresh: () => void check(true) }
}
