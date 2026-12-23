import { isTauri } from '@tauri-apps/api/core'
import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { accountWeights, candidates, editAccounts, fitTexts, followed, mergeAccounts, readItems, readSince, type Account, type FoundAccount, type Timeline, type XBrief, type XItem } from '../core/xBrief'
import { newsSlot } from '../core/dailyNews'
import { ai } from './ai'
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
type Snapshot = { slots: number[]; recent: XBrief[]; accounts: Account[] }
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
  save: (brief: XBrief) => invoke<void>('news_store', { request: { action: 'xSave', brief } }),
}

type Status = 'idle' | 'working' | 'signedOut' | 'failed'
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
export function createXBriefs() {
  const [recent, setRecent] = createSignal<XBrief[]>([])
  const [older, setOlder] = createSignal<XBrief>()
  const [index, setIndex] = createSignal<number[]>([])
  const [status, setStatus] = createSignal<Status>('idle')
  const [storageError, setStorageError] = createSignal(false)
  const [accounts, setAccounts] = createSignal(localAccounts())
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

  async function make(slot: number) {
    if (!await ai.account()) return 'signedOut'
    const now = Date.now()
    const { timelines, ...counts } = await collect()
    // A brief from a handful of accounts would pass for a quiet day.
    if (disposed || counts.read < counts.accounts / 3) return 'failed'
    const earlier = untrack(recent).filter(brief => brief.slot < slot)
    const shown = new Set(earlier.flatMap(brief => brief.items.flatMap(item => item.posts.map(post => post.id))))
    const since = readSince(now, earlier[0])
    const posts = candidates(timelines, now, accountWeights(untrack(accounts)), shown, since)
    let items: XItem[] | undefined = []
    if (posts.length) {
      // Only public posts are sent, never the account list or what the reader opened.
      const texts = fitTexts(posts)
      const input = posts.map((post, i) => ({ id: i + 1, author: '@' + post.handle, followers: post.followers, likes: post.likes, boost: post.boost,
        text: texts[i], ...(post.quote && { quoted: post.quote.text.slice(0, 160) }) }))
      const output = await structuredTurn('posts', JSON.stringify({ covered: earlier.flatMap(brief => brief.items.map(item => item.title)), posts: input }), await preferredModel(), AbortSignal.timeout(240000))
      items = readItems(output, posts)
      if (!items) return 'failed'
    }
    const brief: XBrief = { slot, fetched: now, hours: Math.round((now - since) / 3600000), ...counts, posts: posts.length, items }
    if (disposed) return 'idle'
    setRecent(rows => [brief, ...rows.filter(row => row.slot !== slot)].slice(0, remembered))
    setIndex(slots => slots.includes(slot) ? slots : [slot, ...slots])
    if (xStore.enabled()) await xStore.save(brief).catch(() => { setStorageError(true) })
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
      if (!force && (untrack(latest)?.slot === slot || tries.count >= maximumTries || now - tries.at < retryDelay)) return
      setStatus('working')
      const result = await make(slot).catch(() => 'failed' as const)
      if (disposed) return
      setStatus(result)
      // Signing in is noticed at the next tick. Anything else waits a while.
      if (result !== 'signedOut') tries = { slot, count: tries.count + 1, at: Date.now() }
    } finally { running = false }
  }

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
  onCleanup(() => { disposed = true })

  return { briefs, latest, slots: index, status, storageError, accounts,
    unread: () => (latest()?.fetched ?? 0) > read() && !!latest()?.items.length,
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
      change(fresh.map(({ handle, name, followers }) => ({ handle, following: true, updated: Date.now(), ...(name && { name }), ...(followers && { followers }) })))
      return fresh.length
    },
    /** Shifts how often an account's posts are chosen, from the next brief on. */
    rate(item: XItem, step: 1 | -1) {
      const weights = accountWeights(untrack(accounts))
      change([...new Set(item.posts.map(post => post.handle.toLowerCase()))].map(handle => ({ handle: item.posts.find(post => post.handle.toLowerCase() === handle)!.handle,
        weight: Math.max(-3, Math.min(3, (weights[handle] ?? 0) + step)), updated: Date.now() })))
    },
    refresh: () => void check(true) }
}
