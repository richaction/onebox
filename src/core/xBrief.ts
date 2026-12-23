// Chooses which posts of the followed X accounts are worth a summary.
import { accountGroups } from './xAccounts'

const hour = 3600000
const briefHour = 8
const maximumCandidates = 60
const perAccount = 3
export const maximumItems = 20

export type Timeline = {
  handle: string
  name?: string
  followers?: number
  posts: { id: string; text: string; at: number; likes?: number; reposts?: number; replies?: number
    sensitive?: boolean; parent?: string | null; quote?: { handle?: string; text: string } | null }[]
}
export type XPost = { id: string; url: string; handle: string; name: string; text: string; at: number
  likes: number; reposts: number; followers?: number
  // Engagement compared with the account's own usual post.
  boost?: number
  quote?: { handle?: string; text: string } }
export const kinds = ['ai', 'tool', 'money', 'free', 'insight', 'news'] as const
export type Kind = typeof kinds[number]
export type XItem = { kind: Kind; title: string; overview: string; points: string[]; reason: string; action: string; posts: XPost[] }
// One brief a day covers the 24 hours before it was fetched. `read` of `accounts` answered.
export type XBrief = { slot: number; fetched: number; accounts: number; read: number; posts: number; items: XItem[] }

/** The start of the current brief: eight in the morning, local time. */
export function xSlot(now: number) {
  const date = new Date(now)
  if (date.getHours() < briefHour) date.setDate(date.getDate() - 1)
  return date.setHours(briefHour, 0, 0, 0)
}

export type Accounts = { added: string[]; removed: string[]; weights: Record<string, number> }
export const defaultAccounts: readonly string[] = Object.values(accountGroups).flat()
const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase()

export function followed({ added, removed }: Accounts) {
  const kept = defaultAccounts.filter(handle => !removed.some(same(handle)))
  return [...kept, ...added.filter(handle => !kept.some(same(handle)))]
}

/** Reads one account per line: a handle, @handle or profile link. */
export function parseAccounts(text: string) {
  const handles: string[] = []
  const invalid: string[] = []
  for (const line of text.split(/[\s,，;；]+/).filter(Boolean)) {
    const handle = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/)?@?(\w{1,15})\/?$/i.exec(line)?.[1]
    if (!handle) invalid.push(line)
    else if (!handles.some(same(handle))) handles.push(handle)
  }
  return { handles, invalid }
}

/** Keeps only the difference from the built-in list, so that later improvements to it arrive. */
export function editAccounts(accounts: Accounts, handles: string[]): Accounts {
  return { weights: accounts.weights, added: handles.filter(handle => !defaultAccounts.some(same(handle))),
    removed: defaultAccounts.filter(handle => !handles.some(same(handle))) }
}

const ad = /\b(?:giveaway|promo code|discount code|use code|sponsored|presale|whitelist|airdrop|dm me|link in bio)\b|#ad\b|抽奖|优惠码|返佣|空投|带单|私信领取|限时优惠|加微信/i
const words = (text: string) => text.replace(/https?:\/\/\S+|@\w+/g, '').trim()
const engagement = (post: { likes?: number; reposts?: number; replies?: number }) =>
  (post.likes ?? 0) + 2 * (post.reposts ?? 0) + (post.replies ?? 0) / 2

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b)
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

export function candidates(timelines: Timeline[], now: number, weights: Accounts['weights'] = {}, seen: ReadonlySet<string> = new Set()): XPost[] {
  const rows: { post: XPost; score: number }[] = []
  for (const { handle, name, followers, posts } of timelines) {
    const openings = posts.filter(post => !post.parent)
    const typical = openings.length > 4 ? Math.max(5, median(openings.map(engagement))) : undefined
    const own = openings.filter(post => post.at <= now && post.at > now - 24 * hour && !post.sensitive && !seen.has(post.id)).map(post => {
      let text = post.text
      let last = post.id
      // A thread often puts the substance in the posts that follow.
      for (let next; text.length < 900 && (next = posts.find(item => item.parent === last)); last = next.id) text += '\n' + next.text
      const strength = engagement(post)
      const boost = typical && strength / typical
      const score = Math.log10(1 + strength) + (boost ? 0.5 * Math.log2(Math.min(16, Math.max(0.5, boost))) : 0)
        // A small account's breakout is easy to miss elsewhere.
        + (boost && boost >= 3 && (followers ?? Infinity) < 50000 ? 1 : 0)
        + 0.6 * Math.max(-3, Math.min(3, weights[handle.toLowerCase()] ?? 0))
      const row: XPost = { id: post.id, url: `https://x.com/${handle}/status/${post.id}`, handle, name: name || handle, text: text.slice(0, 1200),
        at: post.at, likes: post.likes ?? 0, reposts: post.reposts ?? 0 }
      if (followers) row.followers = followers
      if (boost) row.boost = Math.round(boost * 10) / 10
      if (post.quote) row.quote = { handle: post.quote.handle, text: post.quote.text.slice(0, 400) }
      return { post: row, score }
    }).filter(({ post }) => !ad.test(post.text) && words(post.text + (post.quote?.text ?? '')).length >= 20)
    rows.push(...own.sort((a, b) => b.score - a.score).slice(0, perAccount))
  }
  const kept: { post: XPost; key: Set<string> }[] = []
  for (const { post } of rows.sort((a, b) => b.score - a.score)) {
    const key = pairs(post.text)
    if (kept.some(other => repeats(other.key, key))) continue
    kept.push({ post, key })
    if (kept.length === maximumCandidates) break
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

const clean = (value: unknown, limit: number) => typeof value === 'string'
  ? value.replace(/https?:\/\/\S+|[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, limit) : ''
const chinese = (text: string) => /\p{Script=Han}/u.test(text)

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
