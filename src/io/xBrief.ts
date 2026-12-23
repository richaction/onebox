import { isTauri } from '@tauri-apps/api/core'
import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js'
import { candidates, editAccounts, fitTexts, followed, readItems, xSlot, type Accounts, type Timeline, type XBrief, type XItem } from '../core/xBrief'
import { ai } from './ai'
import { invoke } from './invoke'
import { preferredModel, structuredTurn } from './structuredTurn'

const accountsKey = 'onebox.x-accounts'
const readKey = 'onebox.x-brief.read'
const retryDelay = 15 * 60000
const maximumTries = 3
const parallel = 5

type Snapshot = { slots: number[]; recent: XBrief[] }
// Only the public service. A daily routine in the reader's own X session could get the account restricted.
export const xSource = {
  timeline: (handle: string) => invoke<string>('x_timeline', { handle }),
}
export const xStore = {
  enabled: isTauri,
  open: () => invoke<Snapshot>('news_store', { request: { action: 'xOpen' } }),
  load: (slot: number) => invoke<XBrief>('news_store', { request: { action: 'xLoad', slot } }),
  save: (brief: XBrief) => invoke<void>('news_store', { request: { action: 'xSave', brief } }),
}

type Status = 'idle' | 'working' | 'signedOut' | 'failed'
export type XBriefs = ReturnType<typeof createXBriefs>

function savedAccounts(): Accounts {
  try {
    const value = JSON.parse(localStorage.getItem(accountsKey) ?? '{}')
    const list = (rows: unknown) => Array.isArray(rows) ? rows.filter(row => typeof row === 'string') : []
    const weights = Object.entries(value?.weights ?? {}).filter((row): row is [string, number] => Number.isFinite(row[1]))
    return { added: list(value?.added), removed: list(value?.removed), weights: Object.fromEntries(weights) }
  } catch { return { added: [], removed: [], weights: {} } }
}

// One brief every morning, made in the background whether or not the panel is open.
export function createXBriefs() {
  const [recent, setRecent] = createSignal<XBrief[]>([])
  const [older, setOlder] = createSignal<XBrief>()
  const [index, setIndex] = createSignal<number[]>([])
  const [status, setStatus] = createSignal<Status>('idle')
  const [storageError, setStorageError] = createSignal(false)
  const [accounts, setAccounts] = createSignal(savedAccounts())
  let seen = 0
  try { seen = Number(localStorage.getItem(readKey)) || 0 } catch { /* Session only. */ }
  const [read, setRead] = createSignal(seen)
  const latest = () => recent()[0] as XBrief | undefined
  const briefs = createMemo(() => older() && !recent().some(brief => brief.slot === older()!.slot) ? [...recent(), older()!] : recent())
  let ready = !xStore.enabled()
  let running = false
  let disposed = false
  let tries = { slot: 0, count: 0, at: 0 }

  async function open() {
    if (ready) return true
    try {
      const saved = await xStore.open()
      setIndex(saved.slots)
      setRecent(saved.recent)
      setStorageError(false)
      ready = true
    } catch { setStorageError(true) }
    flush()
    return ready
  }

  function keep(accounts: Accounts) {
    setAccounts(accounts)
    try { localStorage.setItem(accountsKey, JSON.stringify(accounts)) } catch { /* Session only. */ }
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
    const shown = new Set(untrack(recent).filter(brief => brief.slot !== slot).flatMap(brief => brief.items.flatMap(item => item.posts.map(post => post.id))))
    const posts = candidates(timelines, now, untrack(accounts).weights, shown)
    let items: XItem[] | undefined = []
    if (posts.length) {
      // Only public posts are sent, never the account list or what the reader opened.
      const texts = fitTexts(posts)
      const input = posts.map((post, i) => ({ id: i + 1, author: '@' + post.handle, followers: post.followers, likes: post.likes, boost: post.boost,
        text: texts[i], ...(post.quote && { quoted: post.quote.text.slice(0, 160) }) }))
      const output = await structuredTurn('posts', JSON.stringify({ posts: input }), await preferredModel(), AbortSignal.timeout(240000))
      items = readItems(output, posts)
      if (!items) return 'failed'
    }
    const brief: XBrief = { slot, fetched: now, ...counts, posts: posts.length, items }
    if (disposed) return 'idle'
    setRecent(rows => [brief, ...rows.filter(row => row.slot !== slot)].slice(0, 3))
    setIndex(slots => slots.includes(slot) ? slots : [slot, ...slots])
    if (xStore.enabled()) await xStore.save(brief).catch(() => { setStorageError(true) })
    return 'idle'
  }

  async function check(force = false) {
    if (running || disposed) return
    running = true
    try {
      if (!await open()) return
      const now = Date.now()
      const slot = xSlot(now)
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
    return () => {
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
    follow: (handles: string[]) => keep(editAccounts(untrack(accounts), handles)),
    /** Shifts how often an account's posts are chosen, from the next brief on. */
    rate(item: XItem, step: 1 | -1) {
      const current = untrack(accounts)
      const weights = { ...current.weights }
      for (const handle of new Set(item.posts.map(post => post.handle.toLowerCase()))) weights[handle] = Math.max(-3, Math.min(3, (weights[handle] ?? 0) + step))
      keep({ ...current, weights })
    },
    refresh: () => void check(true) }
}
