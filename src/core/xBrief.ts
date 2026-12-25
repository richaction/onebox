// Chooses which posts of the followed X accounts are worth a summary.
import { accountGroups } from './xAccounts'
import type { MineBrief, MineItem } from './xFollowing'

const hour = 3600000
// Later posts and ones still gaining attention are seen again; shown ones are not.
const overlap = 6 * hour
const longest = 24 * hour
const maximumCandidates = 60
const perAccount = 3
export const maximumItems = 20

export type Timeline = {
  handle: string
  name?: string
  followers?: number
  posts: { id: string; text: string; at: number; likes?: number; reposts?: number; replies?: number
    sensitive?: boolean; parent?: string | null; quote?: { handle?: string; text: string } | null; media?: XMedia[] }[]
  // Whom it reposted.
  shared?: string[]
  // Its latest post, answers to other people included.
  active?: number | null
}
/** A picture, or the still of a video. */
export type XMedia = { image: string; video?: true }
export type XPost = { id: string; url: string; handle: string; name: string; text: string; at: number
  likes: number; reposts: number; followers?: number
  // Engagement compared with the account's own usual post.
  boost?: number
  quote?: { handle?: string; text: string }
  media?: XMedia[] }
export const kinds = ['ai', 'tool', 'money', 'free', 'insight', 'news'] as const
export type Kind = typeof kinds[number]
export type XItem = { original?: boolean; kind: Kind; title: string; overview: string; points: string[]; reason: string; action: string; posts: XPost[] }
// `hours` is how far back it looked. `read` of `accounts` answered. `mine` has the posts of the accounts the reader follows on X.
export type XBrief = { slot: number; fetched: number; hours?: number; accounts: number; read: number; posts: number; items: XItem[]; mine?: MineBrief }
export type XFound = { slot: number; items: XItem[]; mine?: MineItem[] }

/** Where a brief starts reading: a little before the previous one, and at most a day back. */
export function readSince(now: number, previous?: XBrief) {
  return Math.max(now - longest, previous ? previous.fetched - overlap : 0)
}

// One row for every account that was added, removed or rated. A removal stays as a row, and the
// newer row wins, so that two copies of the list can later be merged.
// `by` tells the reader's changes from the app's own. `auto` is the app's share of the weight, `trial` when a new account has to have proved itself.
export type Account = { handle: string; following?: boolean; weight?: number; name?: string; followers?: number; updated: number
  by?: 'manual' | 'ai'; auto?: number; trial?: number }
export const defaultAccounts: readonly string[] = Object.values(accountGroups).flat()
const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase()

export function followed(rows: readonly Account[]) {
  const kept = defaultAccounts.filter(handle => !rows.some(row => row.following === false && same(handle)(row.handle)))
  return [...kept, ...rows.filter(row => row.following && !kept.some(same(row.handle))).map(row => row.handle)]
}

export function mergeAccounts(rows: readonly Account[], changes: readonly Account[]) {
  const merged = new Map(rows.map(row => [row.handle.toLowerCase(), row]))
  for (const row of changes) {
    const old = merged.get(row.handle.toLowerCase())
    if (!old || row.updated >= old.updated) merged.set(row.handle.toLowerCase(), { ...old, ...row })
  }
  return [...merged.values()]
}

export const accountWeights = (rows: readonly Account[]) =>
  Object.fromEntries(rows.flatMap(row => {
    // A new account gets a better chance to show what it is worth.
    const weight = Math.max(-3, Math.min(3, (row.weight ?? 0) + (row.auto ?? 0) + (row.trial ? 1 : 0)))
    return weight ? [[row.handle.toLowerCase(), weight]] : []
  }))

const ad = /\b(?:giveaway|promo code|discount code|use code|sponsored|presale|whitelist|airdrop|dm me|link in bio)\b|#ad\b|抽奖|优惠码|返佣|空投|带单|私信领取|限时优惠|加微信/i
export const isAd = (text: string) => ad.test(text)
export const words = (text: string) => text.replace(/https?:\/\/\S+|@\w+/g, '').trim()
export const engagement = (post: { likes?: number; reposts?: number; replies?: number }) =>
  (post.likes ?? 0) + 2 * (post.reposts ?? 0) + (post.replies ?? 0) / 2

export function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const pairs = (text: string) => {
  const value = words(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 400)
  return new Set(Array.from({ length: Math.max(0, value.length - 2) }, (_, i) => value.slice(i, i + 3)))
}
function repeats(a: Set<string>, b: Set<string>) {
  const [small, large] = a.size < b.size ? [a, b] : [b, a]
  if (small.size < 12) return false
  let shared = 0
  for (const part of small) if (large.has(part)) shared++
  return shared / small.size > 0.8
}

// The picks keep a short passage for GPT to work from. The reader's own accounts keep the whole post.
type Room = { text: number; each: number; most: number }
const picks: Room = { text: 1200, each: perAccount, most: maximumCandidates }
export const whole: Room = { text: 8000, each: 2, most: 30 }
export function candidates(timelines: Timeline[], now: number, weights: Record<string, number> = {}, seen: ReadonlySet<string> = new Set(), since = now - longest, room = picks): XPost[] {
  const rows: { post: XPost; score: number }[] = []
  for (const { handle, name, followers, posts } of timelines) {
    const openings = posts.filter(post => !post.parent)
    const typical = openings.length > 4 ? Math.max(5, median(openings.map(engagement))) : undefined
    const own = openings.filter(post => post.at <= now && post.at > since && !post.sensitive && !seen.has(post.id)).map(post => {
      let text = post.text
      let last = post.id
      // A thread often puts the substance in the posts that follow.
      for (let next; text.length < room.text * 0.75 && (next = posts.find(item => item.parent === last)); last = next.id) text += '\n' + next.text
      const strength = engagement(post)
      const boost = typical && strength / typical
      const score = Math.log10(1 + strength) + (boost ? 0.5 * Math.log2(Math.min(16, Math.max(0.5, boost))) : 0)
        // A small account's breakout is easy to miss elsewhere.
        + (boost && boost >= 3 && (followers ?? Infinity) < 50000 ? 1 : 0)
        + 0.6 * Math.max(-3, Math.min(3, weights[handle.toLowerCase()] ?? 0))
      const row: XPost = { id: post.id, url: `https://x.com/${handle}/status/${post.id}`, handle, name: name || handle, text: text.slice(0, room.text),
        at: post.at, likes: post.likes ?? 0, reposts: post.reposts ?? 0 }
      if (followers) row.followers = followers
      if (boost) row.boost = Math.round(boost * 10) / 10
      if (post.quote) row.quote = { handle: post.quote.handle, text: post.quote.text.slice(0, room.text / 3) }
      if (room !== picks && post.media?.length) row.media = post.media
      return { post: row, score }
    }).filter(({ post }) => !ad.test(post.text) && words(post.text + (post.quote?.text ?? '')).length >= 20)
    rows.push(...own.sort((a, b) => b.score - a.score).slice(0, room.each))
  }
  const kept: { post: XPost; key: Set<string> }[] = []
  for (const { post } of rows.sort((a, b) => b.score - a.score)) {
    const key = pairs(post.text)
    if (kept.some(other => repeats(other.key, key))) continue
    kept.push({ post, key })
    if (kept.length === room.most) break
  }
  return kept.map(row => row.post)
}

// The native bridge accepts about 40,000 characters per turn. Short posts leave room for long ones.
const inputBudget = 26000
/** The text of each post for GPT, cut only when the whole set would be too long. */
export function fitTexts(posts: XPost[], budget = inputBudget) {
  let limit = budget
  let left = budget
  const lengths = posts.map(post => post.text.length).sort((a, b) => a - b)
  for (const [i, length] of lengths.entries()) {
    limit = Math.floor(left / (lengths.length - i))
    if (length > limit) break
    left -= length
    limit = Infinity
  }
  return posts.map(({ text }) => text.length > limit ? text.slice(0, limit) + ' [cut by Onebox]' : text)
}

export const clean = (value: unknown, limit: number) => typeof value === 'string'
  ? value.replace(/https?:\/\/\S+|[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, limit) : ''
export const chinese = (text: string) => /\p{Script=Han}/u.test(text)

// Keep the ranked candidates as ordinary searchable archive entries. A later
// sign-in can enrich this edition directly from its posts, without another fetch.
export function originalItems(posts: XPost[]): XItem[] {
  return posts.map(post => {
    const text = clean(post.text, 1200) || clean(post.quote?.text, 400)
    const title = text.split(/(?<=[。！？!?])|(?<=\.) /u, 1)[0]
    const split = title.length <= 80 ? title.length : 0
    return { original: true, kind: 'news', title: split ? title : '@' + post.handle,
      overview: text.slice(split).trim(), points: [], reason: '', action: '', posts: [post] }
  })
}

/** Accepts only items that cite posts GPT was given, each post once. */
export function readItems(output: unknown, posts: XPost[]): XItem[] | undefined {
  const rows = (output as { items?: unknown } | undefined)?.items
  if (!Array.isArray(rows)) return
  const used = new Set<number>()
  return rows.slice(0, maximumItems).flatMap(row => {
    const ids = [...new Set<number>(Array.isArray(row?.ids) ? row.ids : [])].filter(id => posts[id - 1] && !used.has(id)).slice(0, 3)
    const title = clean(row?.title, 80)
    const overview = clean(row?.overview, 500)
    if (!ids.length || !chinese(title) || !chinese(overview)) return []
    for (const id of ids) used.add(id)
    return [{ kind: kinds.includes(row.kind) ? row.kind : 'news', title, overview,
      points: (Array.isArray(row.points) ? row.points : []).map((point: unknown) => clean(point, 180)).filter(Boolean).slice(0, 5),
      reason: clean(row.reason, 200), action: clean(row.action, 200), posts: ids.map(id => posts[id - 1]) }]
  })
}
