// How each subscription did over the past week, or a feed over the past month.
import { engagement, isAd, median, words, type Timeline } from './xBrief'

const day = 86400000
export const week = 7 * day
const inactive = 45 * day

/** What an account did in seven days. Without a score it was quiet, or could not be read. */
export type WeekScore = { handle: string; at: number; state: 'scored' | 'quiet' | 'unreadable'; score?: number
  posts?: number; typical?: number; ads?: number; latest?: number; quality?: number; reason?: string
  best?: { url: string; likes: number }
  /** Which rules a feed was scored by. Older scores are made again. */
  rules?: number }
export type Advice = 'keep' | 'consider' | 'remove' | 'quiet' | 'unknown'

const limit = (value: number) => Math.max(0, Math.min(1, value))

/**
 * 45 for quality as GPT sees it, 25 for the response compared with what is usual at that size,
 * 20 for posting regularly, 10 for substance rather than ads and one-liners.
 * Without GPT the other three count alone.
 */
export function scoreWeek(timeline: Timeline, now: number, judged?: Judged, span = week): WeekScore {
  const { handle, followers } = timeline
  const own = timeline.posts.filter(post => !post.parent && post.at <= now)
  const latest = Math.max(timeline.active ?? 0, ...timeline.posts.map(post => post.at))
  const recent = own.filter(post => post.at > now - span)
  if (!recent.length) return { handle, at: now, state: 'quiet', posts: 0, ...(latest && { latest }) }
  const typical = median(recent.map(engagement))
  // A larger audience answers in larger numbers, but not in proportion.
  const usual = Math.max(2, 0.02 * Math.max(100, followers ?? 0) ** 0.75)
  const response = followers ? limit((Math.log2(Math.max(typical, 0.1) / usual) + 2) / 4) : 0.5
  const ads = recent.filter(post => isAd(post.text)).length
  const solid = recent.filter(post => !isAd(post.text) && words(post.text + (post.quote?.text ?? '')).length >= 20).length / recent.length
  const rest = 25 * response + 20 * limit(recent.length / 5) + 10 * solid
  const score = judged ? Math.round(45 * judged.quality / 100 + rest) : Math.round(rest / 55 * 100)
  const best = recent.reduce((a, b) => engagement(b) > engagement(a) ? b : a)
  return { handle, at: now, state: 'scored', score, posts: recent.length, typical: Math.round(typical), latest,
    best: { url: `https://x.com/${handle}/status/${best.id}`, likes: best.likes ?? 0 },
    ...(ads && { ads }), ...(judged && { quality: judged.quality, ...(judged.reason && { reason: judged.reason }) }) }
}

/** The rules for feeds. Raise it when they change. */
export const feedRules = 1
/**
 * Feeds have neither likes nor followers: 70 for quality as GPT sees it, 20 for publishing regularly, 10 for substance.
 * Four articles a month are regular.
 */
export function scoreFeed(timeline: Timeline, now: number, span: number, judged?: Judged): WeekScore {
  const { best: _, typical: __, ads: ___, quality: ____, reason: _____, ...row } = scoreWeek(timeline, now, undefined, span)
  if (row.state !== 'scored') return { ...row, rules: feedRules }
  const recent = timeline.posts.filter(post => post.at <= now && post.at > now - span)
  const solid = recent.filter(post => !isAd(post.text) && words(post.text).length >= 20).length / recent.length
  const measured = 20 * limit(recent.length / 4) + 10 * solid
  return { ...row, rules: feedRules, score: Math.round(judged ? 70 * judged.quality / 100 + measured : measured / 30 * 100),
    ...(judged && { quality: judged.quality, ...(judged.reason && { reason: judged.reason }) }) }
}

type Judged = { quality: number; reason: string }

/** A suggestion only. The reader decides, and `keep` settles it. */
export function advise(account: { keep?: boolean }, score: WeekScore | undefined, now: number): Advice {
  if (account.keep) return 'keep'
  if (!score || score.state === 'unreadable') return 'unknown'
  if (score.state === 'quiet') return score.latest && now - score.latest > inactive ? 'remove' : 'quiet'
  // One or two posts are too few to condemn an account, and numbers alone say nothing about its content.
  return score.score! >= 60 ? 'keep' : score.score! >= 40 || (score.posts ?? 0) < 3 || score.quality === undefined ? 'consider' : 'remove'
}
