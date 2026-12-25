// The reader's own X accounts: how each did over the past week, and their posts in full.
import { clean, chinese, engagement, isAd, median, words, type Timeline, type XPost } from './xBrief'

const day = 86400000
export const week = 7 * day
const inactive = 45 * day

/** `read` is when its posts were last looked at. `keep` is the reader's word against any score. */
export type Followed = { handle: string; name?: string; description?: string; followers?: number; read?: number; keep?: boolean }
/** What an account did in seven days. Without a score it was quiet, or could not be read. `tried` is a later look that failed. */
export type WeekScore = { handle: string; at: number; state: 'scored' | 'quiet' | 'unreadable'; score?: number
  posts?: number; typical?: number; ads?: number; latest?: number; quality?: number; reason?: string; tried?: number
  best?: { url: string; likes: number }
  /** While GPT was not available: the measured part, and what it needs to judge the rest later. */
  open?: { measured: number; name?: string; followers?: number; posts: string[] } }
export type Following = { me: string; at: number; total?: number; accounts: Followed[]; scores: WeekScore[] }
export type Advice = 'keep' | 'consider' | 'remove' | 'quiet' | 'unknown'
export type MineItem = { post: XPost; summary?: string; points?: string[] }
/** `done` once every post was offered to GPT. */
export type MineBrief = { accounts: number; read: number; items: MineItem[]; done?: true }

const key = (handle: string) => handle.toLowerCase()
const limit = (value: number) => Math.max(0, Math.min(1, value))

/** Takes over a fresh list from X. Only a list read to its end may drop accounts. */
export function updateFollowing(old: Following | undefined, fresh: { me: string; total?: number; accounts: Followed[] }, now: number): Following {
  const same = old && key(old.me) === key(fresh.me) ? old : undefined
  const before = new Map(same?.accounts.map(row => [key(row.handle), row]))
  const accounts = fresh.accounts.map(row => ({ ...before.get(key(row.handle)), ...row }))
  // X leaves suspended accounts out of the list but not always out of the number.
  if (fresh.total !== undefined && accounts.length < fresh.total * 0.95) {
    const listed = new Set(accounts.map(row => key(row.handle)))
    accounts.push(...(same?.accounts ?? []).filter(row => !listed.has(key(row.handle))))
  }
  const listed = new Set(accounts.map(row => key(row.handle)))
  return { me: fresh.me, at: now, ...(fresh.total !== undefined && { total: fresh.total }), accounts,
    scores: (same?.scores ?? []).filter(row => listed.has(key(row.handle))) }
}

/**
 * 45 for quality as GPT sees it, 25 for the response compared with what is usual at that size,
 * 20 for posting regularly, 10 for substance rather than ads and one-liners.
 * Without GPT the other three count alone. `sample` keeps the posts for it to judge later.
 */
export function scoreWeek(timeline: Timeline, now: number, judged?: Judged, sample?: string[]): WeekScore {
  const { handle, followers } = timeline
  const own = timeline.posts.filter(post => !post.parent && post.at <= now)
  const latest = Math.max(timeline.active ?? 0, ...timeline.posts.map(post => post.at))
  const recent = own.filter(post => post.at > now - week)
  if (!recent.length) return { handle, at: now, state: 'quiet', posts: 0, ...(latest && { latest }) }
  const typical = median(recent.map(engagement))
  // A larger audience answers in larger numbers, but not in proportion.
  const usual = Math.max(2, 0.02 * Math.max(100, followers ?? 0) ** 0.75)
  const response = followers ? limit((Math.log2(Math.max(typical, 0.1) / usual) + 2) / 4) : 0.5
  const ads = recent.filter(post => isAd(post.text)).length
  const solid = recent.filter(post => !isAd(post.text) && words(post.text + (post.quote?.text ?? '')).length >= 20).length / recent.length
  const rest = 25 * response + 20 * limit(recent.length / 5) + 10 * solid
  const score = judged ? withQuality(rest, judged) : Math.round(rest / 55 * 100)
  const best = recent.reduce((a, b) => engagement(b) > engagement(a) ? b : a)
  return { handle, at: now, state: 'scored', score, posts: recent.length, typical: Math.round(typical), latest,
    best: { url: `https://x.com/${handle}/status/${best.id}`, likes: best.likes ?? 0 },
    ...(!judged && sample?.length && { open: { measured: rest, name: timeline.name, followers, posts: sample } }),
    ...(ads && { ads }), ...(judged && { quality: judged.quality, ...(judged.reason && { reason: judged.reason }) }) }
}

type Judged = { quality: number; reason: string }
const withQuality = (measured: number, judged: Judged) => Math.round(45 * judged.quality / 100 + measured)

/** Adds GPT's part to a score made without it. An account GPT passed over keeps the measured score. */
export function judgeLater(row: WeekScore, judged?: Judged): WeekScore {
  const { open, ...rest } = row
  if (!open || !judged) return rest
  return { ...rest, score: withQuality(open.measured, judged), quality: judged.quality, ...(judged.reason && { reason: judged.reason }) }
}

/** One failed look does not erase the week before. After two weeks the old score says nothing any more. */
export const unread = (handle: string, now: number, old?: WeekScore): WeekScore =>
  old && old.state !== 'unreadable' && now - old.at < 2 * week ? { ...old, tried: now } : { handle, at: now, state: 'unreadable' }

/** A suggestion only. The reader decides, and `keep` settles it. */
export function advise(account: Followed, score: WeekScore | undefined, now: number): Advice {
  if (account.keep) return 'keep'
  if (!score || score.state === 'unreadable') return 'unknown'
  if (score.state === 'quiet') return score.latest && now - score.latest > inactive ? 'remove' : 'quiet'
  // One or two posts are too few to condemn an account, and numbers alone say nothing about its content.
  return score.score! >= 60 ? 'keep' : score.score! >= 40 || (score.posts ?? 0) < 3 || score.quality === undefined ? 'consider' : 'remove'
}

/** Accounts whose score is missing, a week old, or that could not be read last time. */
export function scoresDue(list: Following, now: number, retry: number) {
  const known = new Map(list.scores.map(row => [key(row.handle), row]))
  return list.accounts.filter(({ handle }) => {
    const row = known.get(key(handle))
    return !row || (now - (row.tried ?? 0) >= retry && now - row.at >= (row.state === 'unreadable' ? retry : week))
  }).map(row => row.handle)
}

/** Every account gets its turn, the one waiting longest first. Long silent ones wait for the weekly look. */
export function nextToRead(list: Following, now: number, most: number) {
  const silent = new Set(list.scores.filter(row => row.state === 'quiet' && row.latest && now - row.latest > inactive).map(row => key(row.handle)))
  return list.accounts.filter(row => !silent.has(key(row.handle))).sort((a, b) => (a.read ?? 0) - (b.read ?? 0)).slice(0, most).map(row => row.handle)
}

/** Fits GPT's summaries to the posts. The post itself is never touched. */
export function readDigest(output: unknown, items: readonly MineItem[]): MineItem[] | undefined {
  const rows = (output as { posts?: unknown } | undefined)?.posts
  if (!Array.isArray(rows)) return
  const found = new Map<number, MineItem>()
  for (const row of rows) {
    const item = items[row?.id - 1]
    const summary = clean(row?.summary, 400)
    if (!item || found.has(row.id) || !chinese(summary)) continue
    const points = (Array.isArray(row.points) ? row.points : []).map((point: unknown) => clean(point, 180)).filter(Boolean).slice(0, 5)
    found.set(row.id, { post: item.post, summary, ...(points.length && { points }) })
  }
  return items.map((item, i) => found.get(i + 1) ?? item)
}
