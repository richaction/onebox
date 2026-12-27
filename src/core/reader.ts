// Subscriptions, read account by account: feeds, and the accounts the reader follows on X.
import { chinese, clean, type Timeline, type XMedia } from './xBrief'
import { advise, type Advice, type Following, type WeekScore } from './xFollowing'

const day = 86400000
const hour = 3600000
/** How long an X account and a feed wait for their next look. */
const turn = { x: 6 * hour, feed: hour }
/** Someone who has not opened an account for so long does not read it. */
const neglected = 30 * day
export const cleanupEvery = 7 * day

export type PostData = { media?: XMedia[]; quote?: { handle?: string; text: string }; likes?: number; reposts?: number }
export type NewPost = { key: string; url: string; title: string; text: string; at: number; data: PostData }
export type Summary = { text: string; points?: string[] }
export type Post = NewPost & { id: number; source: string; read: boolean; summary?: Summary | null }
/** What is stored about a source. X accounts are named `x:<handle>`, feeds by their address. */
export type SourceRow = { id: string; url?: string | null; title?: string | null; site?: string | null; added: number; checked: number; failed: number
  opened?: number | null; visits: number; keep: boolean; score?: WeekScore | null; total: number; unread: number; latest?: number | null }
export type Source = SourceRow & { name: string; handle?: string; description?: string; followers?: number; page: string; advice: Advice; ignored: boolean }

export const xId = (handle: string) => 'x:' + handle.toLowerCase()
export const feedUrl = (url: string) => {
  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : 'https://' + url.trim())
    return /^https?:$/.test(parsed.protocol) && parsed.hostname.includes('.') ? parsed.href : undefined
  } catch { return undefined }
}

/** The posts of an X account as they are kept: whole, with the rest of a thread below. */
export function postsOf({ handle, posts }: Timeline): NewPost[] {
  return posts.filter(post => !post.parent && !post.sensitive).map(post => {
    let text = post.text
    let last = post.id
    for (let next; text.length < 20000 && (next = posts.find(item => item.parent === last)); last = next.id) text += '\n\n' + next.text
    return { key: post.id, url: `https://x.com/${handle}/status/${post.id}`, title: '', text, at: post.at,
      data: { ...(post.media?.length && { media: post.media }), ...(post.quote && { quote: post.quote }), ...(post.likes && { likes: post.likes }), ...(post.reposts && { reposts: post.reposts }) } }
  })
}

/** Joins what is stored with the X following list. Accounts no longer followed are left out. */
export function sourcesOf(rows: readonly SourceRow[], following: Following | undefined, now: number): Source[] {
  const known = new Map(rows.map(row => [row.id, row]))
  const scores = new Map(following?.scores.map(row => [row.handle.toLowerCase(), row]))
  const none = { added: now, checked: 0, failed: 0, visits: 0, keep: false, total: 0, unread: 0 }
  const settle = (row: SourceRow, more: Pick<Source, 'name' | 'page'> & Partial<Source>): Source => {
    const ignored = row.total > 9 && now - row.added > neglected && now - (row.opened ?? 0) > neglected
    let advice = advise({ handle: row.id, keep: row.keep }, row.score ?? undefined, now)
    // Good posts that nobody opens are worth a question, and weak ones an answer.
    if (ignored && !row.keep) advice = advice === 'keep' ? 'consider' : advice === 'remove' || (row.score?.score ?? 100) < 60 ? 'remove' : advice
    return { ...row, ...more, advice, ignored }
  }
  return [
    ...(following?.accounts ?? []).map(account => {
      const id = xId(account.handle)
      const row = known.get(id)
      return settle({ ...none, ...row, id, keep: !!account.keep, score: scores.get(account.handle.toLowerCase()) },
        { name: account.name || account.handle, handle: account.handle, description: account.description, followers: account.followers, page: 'https://x.com/' + account.handle })
    }),
    ...rows.filter(row => row.url).map(row => settle(row, { name: row.title || new URL(row.url!).hostname, page: row.site || row.url! })),
  ]
}

/** What to look at next, the longest waiting first. Sources that keep failing are asked less and less often. */
export function dueSources(sources: readonly Source[], now: number, most: number) {
  const wait = (row: Source) => {
    const base = row.handle ? turn.x : turn.feed
    // The weekly score knows who has gone silent for good.
    if (row.handle && row.score?.state === 'quiet' && row.score.latest && now - row.score.latest > 45 * day) return 4 * day
    return Math.min(4 * day, base * 2 ** Math.min(6, row.failed))
  }
  return sources.filter(row => now - row.checked >= wait(row)).sort((a, b) => a.checked - b.checked).slice(0, most)
}

export type Order = 'score' | 'latest'
/** Accounts with something new first, then by what they are worth or by time. */
export function arrange(sources: readonly Source[], order: Order, words: string, onlyUnread: boolean, open?: string) {
  const needle = words.trim().toLowerCase()
  return sources.filter(row => needle ? (row.name + ' @' + (row.handle ?? '') + ' ' + (row.url ?? '')).toLowerCase().includes(needle) : !onlyUnread || row.unread || row.id === open)
    .sort((a, b) => (order === 'score' ? +!!b.unread - +!!a.unread || (b.score?.score ?? 50) - (a.score?.score ?? 50) : 0) || (b.latest ?? 0) - (a.latest ?? 0) || a.name.localeCompare(b.name))
}

/** The accounts to ask about in the regular clean-up. */
export const cleanup = (sources: readonly Source[]) => sources.filter(row => row.advice === 'remove')

/** Whether a summary says more than the post itself at a glance. */
export const needsSummary = (post: Post) => !post.summary && (post.text.length > 280 || (post.text.length > 60 && !chinese(post.text)))

const inputBudget = 26000
/** Posts for one request, whole where they fit. */
export function summaryInput(posts: readonly Post[]) {
  const each = Math.floor(inputBudget / Math.max(1, posts.length))
  return posts.map((post, i) => ({ id: i + 1, author: post.source.startsWith('x:') ? '@' + post.source.slice(2) : new URL(post.url).hostname,
    ...(post.title && { title: post.title }), text: post.text.length > each ? post.text.slice(0, each) + ' [cut by Onebox]' : post.text,
    ...(post.data.quote && { quoted: post.data.quote.text.slice(0, 400) }) }))
}

export function readSummaries(output: unknown, posts: readonly Post[]) {
  const rows = (output as { posts?: unknown } | undefined)?.posts
  if (!Array.isArray(rows)) return
  const found = new Map<number, Summary>()
  for (const row of rows) {
    const post = posts[row?.id - 1]
    const text = clean(row?.summary, 400)
    if (!post || found.has(post.id) || !chinese(text)) continue
    const points = (Array.isArray(row.points) ? row.points : []).map((point: unknown) => clean(point, 180)).filter(Boolean).slice(0, 5)
    found.set(post.id, { text, ...(points.length && { points }) })
  }
  return found
}

/** Places worth subscribing to, offered but never added by themselves. */
export const suggestedFeeds = [
  { title: 'Hacker News', url: 'https://news.ycombinator.com/rss' },
  { title: "Simon Willison's Weblog", url: 'https://simonwillison.net/atom/everything/' },
  { title: '量子位', url: 'https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml' },
  { title: '新智元', url: 'https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml' },
  { title: 'AIHOT 日报', url: 'https://aihot.news/feed/daily.xml' },
] as const
