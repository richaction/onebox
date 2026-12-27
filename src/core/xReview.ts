// Scores the followed X accounts by what they contributed, every three days, and renews the ones the app manages.
// Accounts the reader once added by hand are scored like the others, but never removed.
import { defaultAccounts, followed, type Account, type Timeline, type XItem, type XPost } from './xBrief'

const day = 86400000
/** How many accounts the app keeps on its own. */
export const managedTarget = 100
const managedLimit = 110
// Per review. Two reviews make up most of a week, so each changes only a few accounts.
const alwaysFresh = 2
const mostChanges = 5
export const trialPeriod = 14 * day
const reviewEvery = 2.9 * day
const enoughBriefs = 6
export const recordsKept = 35 * day
const unreadableBriefs = 9
const unreadableDays = 3
const inactiveDays = 45
/** A removed account is not proposed again for this long. */
const rest = 90 * day
const goodQuality = 65

/** What one account gave to one brief. `latest` is its newest post, whether or not it was new to the brief. */
export type Yield = { posts?: number; offered?: number; chosen?: number; lead?: number; latest?: number; failed?: true }
/** `leads` names who else the followed accounts quoted or reposted, and which of them did. */
export type XRecord = { slot: number; fetched: number; accounts: Record<string, Yield>; leads: Record<string, string[]> }
export type Score = { handle: string; score: number; chosen: number; offered: number; posts: number; quality?: number; reason?: string }
type Removal = { handle: string; why: 'unreadable' | 'inactive' | 'score' | 'trial'; score?: number }
export type XReview = { at: number; scores: Score[]; removed: Removal[]
  added: { handle: string; name?: string; reason: string; by: string[] }[]
  raised: string[]; lowered: string[] }
export type Judgement = { quality: number; reason: string }

const key = (handle: string) => handle.toLowerCase()
const rowOf = (rows: readonly Account[], handle: string) => rows.find(row => key(row.handle) === key(handle))
const isDefault = (handle: string) => defaultAccounts.some(name => key(name) === key(handle))

/** Added by the reader's own hand, now or before the app told the two apart. */
export function isManual(rows: readonly Account[], handle: string) {
  const row = rowOf(rows, handle)
  return row?.following === true && row.by !== 'ai'
}

export function record(slot: number, now: number, since: number, handles: readonly string[], timelines: readonly Timeline[], posts: readonly XPost[], items: readonly XItem[]): XRecord {
  const accounts: XRecord['accounts'] = {}
  const leads: XRecord['leads'] = {}
  for (const handle of handles) accounts[key(handle)] = { failed: true }
  for (const timeline of timelines) {
    const name = key(timeline.handle)
    const own = timeline.posts.filter(post => !post.parent)
    const entry: Yield = {}
    const count = own.filter(post => post.at > since && post.at <= now).length
    if (count) entry.posts = count
    const latest = Math.max(0, ...timeline.posts.map(post => post.at))
    if (latest) entry.latest = latest
    accounts[name] = entry
    const named = [...timeline.shared ?? [], ...timeline.posts.flatMap(post => post.at > since && post.quote?.handle ? [post.quote.handle] : [])]
    for (const handle of new Set(named.map(key))) if (handle !== name) (leads[handle] ??= []).push(name)
  }
  const add = (handle: string, field: 'offered' | 'chosen' | 'lead') => {
    const entry = accounts[key(handle)]
    if (entry) entry[field] = (entry[field] ?? 0) + 1
  }
  for (const post of posts) add(post.handle, 'offered')
  for (const item of items) item.posts.forEach((post, i) => { add(post.handle, 'chosen'); if (!i) add(post.handle, 'lead') })
  return { slot, fetched: now, accounts, leads }
}

const scored = (reviews: readonly XReview[]) => reviews.filter(review => review.scores.length).sort((a, b) => b.at - a.at)

/** Whether three days of briefs are there that no review has looked at. */
export function reviewDue(records: readonly XRecord[], reviews: readonly XReview[], now: number) {
  const last = scored(reviews)[0]?.at
  const fresh = records.filter(row => row.fetched > (last ?? 0))
  return fresh.length >= enoughBriefs && now - (last ?? Math.min(...fresh.map(row => row.fetched))) >= reviewEvery
}

const limit = (value: number) => Math.max(0, Math.min(1, value))

/** 40 for posts that made it into a brief, 25 for quality, 20 for the reader's ratings, 15 for being the main source. */
export function scoreAccounts(records: readonly XRecord[], rows: readonly Account[], judged: ReadonlyMap<string, Judgement>, previous?: XReview): Score[] {
  return followed(rows).map(handle => {
    const sum = { posts: 0, offered: 0, chosen: 0, lead: 0 }
    for (const { accounts } of records) {
      const entry = accounts[key(handle)]
      for (const field of ['posts', 'offered', 'chosen', 'lead'] as const) sum[field] += entry?.[field] ?? 0
    }
    // Few posts prove little either way, so they count towards the middle. Being passed over counts a quarter.
    const tried = sum.offered + Math.max(0, sum.posts - sum.offered) / 4
    const hits = limit((sum.chosen + 1) / (tried + 4) / 0.5)
    const known = judged.get(key(handle))
    const quality = known?.quality ?? previous?.scores.find(row => key(row.handle) === key(handle))?.quality
    const liked = (Math.max(-3, Math.min(3, rowOf(rows, handle)?.weight ?? 0)) + 3) / 6
    const score = Math.round(40 * hits + 25 * limit((quality ?? 50) / 100) + 20 * liked + 15 * (sum.lead + 1) / (sum.chosen + 2))
    return { handle, score, posts: sum.posts, offered: sum.offered, chosen: sum.chosen, ...(quality !== undefined && { quality }), ...(known?.reason && { reason: known.reason }) }
  }).sort((a, b) => b.score - a.score)
}

/** Managed accounts that do not work any more. Checked after every brief, not only with a review. */
export function brokenAccounts(records: readonly XRecord[], rows: readonly Account[], now: number): Removal[] {
  const newest = [...records].sort((a, b) => b.fetched - a.fetched)
  return followed(rows).filter(handle => !isManual(rows, handle)).flatMap((handle): Removal[] => {
    const seen = newest.flatMap(row => row.accounts[key(handle)] ? [{ at: row.fetched, ...row.accounts[key(handle)] }] : [])
    // The public service often misses an account for a while. Only a long unbroken row of failures counts.
    const working = seen.findIndex(row => !row.failed)
    const failures = working < 0 ? seen : seen.slice(0, working)
    if (failures.length >= unreadableBriefs && failures[0].at - failures.at(-1)!.at >= unreadableDays * day) return [{ handle, why: 'unreadable' }]
    const reads = seen.filter(row => row.latest).slice(0, 3)
    if (reads.length === 3 && reads.every(row => now - row.latest! > inactiveDays * day)) return [{ handle, why: 'inactive' }]
    return []
  }).slice(0, mostChanges)
}

/** Managed accounts that did not earn their place: a failed trial, or a low score twice in a row. */
export function weakAccounts(scores: readonly Score[], rows: readonly Account[], previous: XReview | undefined, now: number): Removal[] {
  return [...scores].reverse().flatMap(({ handle, score, posts }): Removal[] => {
    if (isManual(rows, handle)) return []
    const trial = rowOf(rows, handle)?.trial
    if (trial) return trial <= now && score < 50 ? [{ handle, why: 'trial', score }] : []
    const before = previous?.scores.find(row => key(row.handle) === key(handle))?.score
    // Someone who posts rarely is not judged by a few quiet days.
    return posts >= 5 && score < 35 && before !== undefined && before < 35 ? [{ handle, why: 'score', score }] : []
  }).slice(0, mostChanges)
}

export type Lead = { handle: string; by: string[] }
/** Who the followed accounts point to, the best endorsed first. Two of them must agree. */
export function findLeads(records: readonly XRecord[], rows: readonly Account[], scores: readonly Score[], now: number): Lead[] {
  const known = new Set(followed(rows).map(key))
  for (const row of rows) if (row.following === false && (row.by !== 'ai' || now - row.updated < rest)) known.add(key(row.handle))
  const worth = new Map(scores.map(row => [key(row.handle), row.score / 100]))
  const found = new Map<string, Set<string>>()
  for (const { leads } of records) {
    for (const [handle, by] of Object.entries(leads)) {
      if (known.has(handle)) continue
      const names = found.get(handle) ?? new Set()
      for (const name of by) names.add(name)
      found.set(handle, names)
    }
  }
  const weight = (by: ReadonlySet<string>) => [...by].reduce((sum, name) => sum + 0.5 + (worth.get(name) ?? 0.5), 0)
  return [...found].filter(([, by]) => by.size >= 2).sort((a, b) => weight(b[1]) - weight(a[1])).slice(0, 12)
    .map(([handle, by]) => ({ handle, by: [...by] }))
}

/** Still posting, and not only now and then. */
export const activeLead = (timeline: Timeline, now: number) => {
  const recent = timeline.posts.filter(post => !post.parent && now - post.at < 14 * day)
  return recent.length >= 3 && recent.some(post => now - post.at < 7 * day)
}

/** How many new accounts to try: enough to fill the gaps, and a few with every review in any case. */
export function freshPlaces(rows: readonly Account[], leaving: number) {
  const managed = followed(rows).filter(handle => !isManual(rows, handle)).length - leaving
  return Math.max(0, Math.min(mostChanges, Math.max(alwaysFresh, managedTarget - managed), managedLimit - managed))
}

export function pickFresh<T extends { handle: string }>(leads: readonly T[], judged: ReadonlyMap<string, Judgement>, places: number) {
  return leads.flatMap(lead => {
    const known = judged.get(key(lead.handle))
    return known && known.quality >= goodQuality ? [{ ...lead, ...known }] : []
  }).sort((a, b) => b.quality - a.quality).slice(0, places)
}

/** One step per review at most, so that one odd day does not turn the list over. */
export function adjustWeights(scores: readonly Score[], rows: readonly Account[]) {
  return scores.flatMap(({ handle, score, posts }) => {
    const before = rowOf(rows, handle)?.auto ?? 0
    const step = score >= 65 ? 1 : score < 40 && posts >= 3 ? -1 : 0
    const auto = Math.max(-2, Math.min(2, before + step))
    return auto === before ? [] : [{ handle, auto, step }]
  })
}

/** A few recent posts of each account for GPT to judge: the most liked one, and the newest as what is usual. */
export function judgeInput(timelines: readonly Timeline[], now: number, days = 30, length = 150) {
  return timelines.flatMap(({ handle, name, followers, posts }) => {
    const recent = posts.filter(post => !post.parent && now - post.at < days * day && post.text.trim())
      .sort((a, b) => b.at - a.at)
    if (!recent.length) return []
    const best = recent.reduce((a, b) => (b.likes ?? 0) > (a.likes ?? 0) ? b : a)
    const sample = [best, ...recent.filter(post => post !== best).slice(0, 2)]
    return [{ handle, name, followers, posts: sample.map(post => post.text.replace(/\s+/g, ' ').slice(0, length)) }]
  })
}

export function readJudgements(output: unknown, asked: readonly { handle: string }[]) {
  const rows = (output as { accounts?: unknown } | undefined)?.accounts
  const judged = new Map<string, Judgement>()
  if (!Array.isArray(rows)) return judged
  for (const row of rows) {
    const handle = asked[row?.id - 1]?.handle
    if (!handle || !Number.isFinite(row.quality)) continue
    judged.set(key(handle), { quality: Math.max(0, Math.min(100, Math.round(row.quality))),
      reason: typeof row.reason === 'string' ? row.reason.replace(/https?:\/\/\S+|[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '' })
  }
  return judged
}

/** Managed accounts are the built-in ones and those the app found. */
export const accountSource = (rows: readonly Account[], handle: string) =>
  isManual(rows, handle) ? 'manual' as const : rowOf(rows, handle)?.trial ? 'trial' as const : isDefault(handle) ? 'builtin' as const : 'found' as const
