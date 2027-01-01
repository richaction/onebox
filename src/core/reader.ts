// Subscriptions, read account by account: feeds, and X accounts the reader chose.
import type { Reply } from './dailyNews'
import { newsProviders } from './providers'
import { chinese, clean, type Timeline, type XMedia } from './xBrief'
import { advise, type Advice, type Following, type WeekScore } from './xFollowing'

const day = 86400000
const hour = 3600000
/** How long an X account and a feed wait for their next look. */
const turn = { x: 6 * hour, feed: hour }
/** Someone who has not opened an account for so long does not read it. */
const neglected = 30 * day
export const cleanupEvery = 7 * day

export type PostData = { media?: XMedia[]; quote?: { handle?: string; text: string }; likes?: number; reposts?: number
  /** Where the post is discussed, when the feed gives nothing else. */
  comments?: string
  author?: string }
/** `html` is the text with its structure, for posts that have one. */
export type NewPost = { html?: string; key: string; url: string; title: string; text: string; at: number; data: PostData }
export type Summary = { text: string; points?: string[] }
export type Post = NewPost & { id: number; source: string; read: boolean; summary?: Summary | null
  /** The text was read from the article itself, not from the feed. */
  whole?: boolean
  /** The feed gave it with links or pictures, as it does with whole posts and not with teasers. */
  rich?: boolean
  /** Where it was saved as a note. */
  note?: string | null }
/** What is stored about a source. X accounts are named `x:<handle>`, feeds by their address. */
export type SourceRow = { id: string; url: string; title?: string | null; site?: string | null; added: number; checked: number; failed: number
  opened?: number | null; visits: number; keep: boolean; score?: WeekScore | null; total: number; unread: number; latest?: number | null
  /** The address of a picture, or empty when there is none. */
  icon?: string | null
  /** Where the reader put it by hand. */
  position?: number | null
  /** What the reader calls it. */
  alias?: string | null }
export type Source = SourceRow & { name: string; handle?: string; description?: string; followers?: number; page: string; advice: Advice; ignored: boolean }

export const xId = (handle: string) => 'x:' + handle.toLowerCase()
/** Names in the first place of an X address that are pages of X, not people. */
const xPages = /^(?:i|home|explore|search|notifications|messages|settings|compose|jobs|login|signup|tos|privacy|about|hashtag|intent|share)$/i
export type XAuthor = { handle?: string; post?: { id: string; article: boolean } }
/** Whom `@name` or an X address is about: a profile, or a post or article, whose author still has to be looked up. */
export function xAuthor(text: string): XAuthor | undefined {
  const named = /^@(\w{1,15})$/.exec(text.trim())?.[1]
  if (named) return { handle: named }
  // What X shares can have words around the address.
  const path = /(?:^|\s|\/\/)(?:(?:www|mobile)\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx)\.com\/([^\s?#]+)/i.exec(text)?.[1]
  if (!path) return
  const [first, second, third, fourth] = path.split('/')
  const id = (value?: string) => /^\d{1,19}/.exec(value ?? '')?.[0]
  if (first === 'i') {
    const post = second === 'web' && third === 'status' ? id(fourth) : second === 'status' || second === 'article' ? id(third) : undefined
    return post ? { post: { id: post, article: second === 'article' } } : undefined
  }
  const handle = /^@?(\w{1,15})$/.exec(first)?.[1]
  if (!handle || xPages.test(handle)) return
  // With a name in front, the number of an article is that of its post.
  const post = second === 'status' || second === 'article' ? id(third) : undefined
  return { handle, ...(post && { post: { id: post, article: false } }) }
}

/** Followed accounts for what is typed after `@`, or for a plain name: the closest first, then the best. */
export function mentions(text: string, accounts: readonly Source[], most = 8) {
  const typed = text.trim()
  if (!/^@?[^\s@.:/]*$/u.test(typed) || !typed) return
  const words = typed.replace(/^@/, '').toLowerCase()
  const rank = (row: Source) => {
    const handle = row.handle!.toLowerCase()
    const name = row.name.toLowerCase()
    return handle === words ? 0 : handle.startsWith(words) ? 1 : name.startsWith(words) ? 2 : handle.includes(words) || name.includes(words) ? 3 : 4
  }
  return accounts.map(row => ({ row, rank: rank(row) })).filter(item => item.rank < 4)
    .sort((a, b) => a.rank - b.rank || (b.row.score?.score ?? -1) - (a.row.score?.score ?? -1) || a.row.name.localeCompare(b.row.name)).slice(0, most).map(item => item.row)
}

/** Servers of RSSHub. An address on one of them stands for the route, because any of them may be gone tomorrow. */
const hubs = /^https?:\/\/(?:rsshub\.app|rsshub-balancer\.virworks\.moe|rsshub\.rssforever\.com|rsshub2?\.asailor\.org|hub\.slarker\.me)\/(?=\S)/i
export const feedUrl = (text: string) => {
  const route = /rsshub:\/\/\/?([^\s?#]\S*)/i.exec(text)?.[1] ?? (hubs.test(text.trim()) ? text.trim().replace(hubs, '') : undefined)
  if (route) return 'rsshub://' + route.replace(/\/+$/, '')
  // An article is often shared with its title in front.
  const url = /https?:\/\/\S+/i.exec(text)?.[0] ?? text
  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : 'https://' + url.trim())
    return /^https?:$/.test(parsed.protocol) && parsed.hostname.includes('.') ? parsed.href : undefined
  } catch { return undefined }
}

/** What an address will be taken for, to show while it is typed. */
export function recognize(text: string): { kind: 'x' | 'post' | 'rsshub' | 'web'; name: string } | undefined {
  const author = xAuthor(text)
  if (author) return author.post ? { kind: 'post', name: author.handle ? '@' + author.handle : '' } : { kind: 'x', name: '@' + author.handle }
  const url = feedUrl(text)
  if (!url) return
  return url.startsWith('rsshub://') ? { kind: 'rsshub', name: url.slice(9) } : { kind: 'web', name: new URL(url).hostname }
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

const none = { checked: 0, failed: 0, visits: 0, keep: false, total: 0, unread: 0 }

/** The subscriptions, with a suggestion for each. */
export function sourcesOf(rows: readonly SourceRow[], now: number): Source[] {
  return rows.map(row => {
    const handle = row.id.startsWith('x:') ? row.url.split('/')[3] : undefined
    const ignored = row.total > 9 && now - row.added > neglected && now - (row.opened ?? 0) > neglected
    let advice = advise({ handle: row.id, keep: row.keep }, row.score ?? undefined, now)
    // Good posts that nobody opens are worth a question, and weak ones an answer.
    if (ignored && !row.keep) advice = advice === 'keep' ? 'consider' : advice === 'remove' || (row.score?.score ?? 100) < 60 ? 'remove' : advice
    return { ...row, ...(handle && { handle }), name: row.alias || row.title || handle || new URL(row.url).hostname, page: row.site || row.url, advice, ignored }
  })
}

/** Whom the reader follows on X. They are candidates for a subscription, and nothing of theirs is read. */
export const followedOf = (list: Following | undefined, now: number): Source[] => {
  const scores = new Map(list?.scores.map(row => [row.handle.toLowerCase(), row]))
  return (list?.accounts ?? []).map(account => {
    const score = scores.get(account.handle.toLowerCase())
    const page = 'https://x.com/' + account.handle
    return { ...none, id: xId(account.handle), url: page, page, added: now, keep: !!account.keep, score, handle: account.handle, name: account.name || account.handle,
      description: account.description, followers: account.followers, advice: advise(account, score, now), ignored: false }
  })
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

/** In the order the reader made. What has no place in it, like a new subscription, follows at the end, the oldest first,
 *  so that nothing in the list moves by itself. Without such an order, the latest updated comes first. */
export function arrange(sources: readonly Source[]) {
  const made = sources.some(source => source.position != null)
  const place = (source: Source) => source.position ?? Number.MAX_SAFE_INTEGER
  return [...sources].sort((a, b) => (made ? place(a) - place(b) || a.added - b.added : (b.latest ?? 0) - (a.latest ?? 0)) || a.name.localeCompare(b.name))
}
/** The whole order after one source was put before another, or at the end. */
export function moved(sources: readonly Source[], id: string, before?: string) {
  const ids = arrange(sources).map(row => row.id).filter(other => other !== id)
  const at = before === undefined ? -1 : ids.indexOf(before)
  ids.splice(at < 0 ? ids.length : at, 0, id)
  return ids
}

/** What was stored of a source, in the shape the scores are made from. */
export const timelineOf = (row: Source, posts: readonly Post[]): Timeline => ({ handle: row.handle ?? row.id, name: row.name, followers: row.followers,
  posts: posts.map(post => ({ id: post.key, at: post.at, text: [post.title, post.text].filter(Boolean).join('. '), likes: post.data.likes, reposts: post.data.reposts, quote: post.data.quote })) })

/** The accounts to ask about in the regular clean-up. */
export const cleanup = (sources: readonly Source[]) => sources.filter(row => row.advice === 'remove')

/** The line WeChat puts above an article: 原创 name 2026-12-26 11:30 place. */
export const byline = /^(?:原创\s+)?\S.{0,30}?\s\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?:\s+\p{Script=Han}{2,4}(?=\s|$))?\s*/u
/** A line that only leads to the original. Feeds made from WeChat end with one. */
export const leadsAway = /^(?:跳转微信打开|阅读原文|查看原文|原文链接|阅读完整话题|\d+ 个帖子 - \d+ 位参与者)$/
export type Comment = { number: number; name: string; avatar?: string | null; at: string; likes: number; to?: number | null; html: string
  /** Where it is, when it has a page of its own. */
  url?: string }
/** `total` can be more than were read, `read` is when. */
export type Comments = { total: number; rows: Comment[]; read: number
  /** Answers that were read with their layout. The first ones were plain text. */
  layout?: boolean }
/** Whether an address is a topic of a Discourse forum, such as LINUX DO. */
export const isTopic = (url: string) => /^https?:\/\/[^/]+(?:\/[^/]+)*\/t\/(?:[^/]+\/)?\d{1,11}(?:[/?#]|$)/.test(url)

/** Whether an address is a question on Zhihu. Its description and top answers are read from its own page. */
export const isQuestion = (url: string) => !!newsProviders.zhihu(url)
/** The description of a question as its feed gives it, until its own page could be read: one long line, where spaces
 *  behind the end of a sentence are all that is left of the paragraphs, and links stick to the text. */
export function flatQuestion({ url, text, whole }: Pick<Post, 'url' | 'text' | 'whole'>) {
  if (!isQuestion(url) || whole) return
  const escaped = (part: string) => part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  return text.replace(/(?<=[。！？…：；][”’」』）)]*)[ \u3000]+(?=\S)/gu, '\n').split(/\n+/).filter(line => line.trim())
    .map(line => '<p>' + line.trim().split(/(https?:\/\/[\w\-./?=&%#~:+@!$,;*]*[\w\-/=&%#~+@*])/u)
      .map((part, i) => i % 2 ? `<a href="${escaped(part)}">${escaped(part)}</a>` : escaped(part)).join('') + '</p>').join('')
}
/** Answers to a question in the shape of comments, in the order they were ranked. */
export function answersOf(replies: readonly Reply[], read: number): Comments {
  const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return { total: replies.length, read, layout: true, rows: replies.map((reply, i) => ({ number: i + 1, name: reply.author, avatar: reply.avatar, at: reply.at ?? '', likes: reply.votes ?? 0, url: reply.url,
    html: reply.html || reply.text.split(/\n+/).filter(line => line.trim()).map(line => `<p>${escaped(line)}</p>`).join('') })) }
}
const hotLists = /^rsshub:\/\/zhihu\/hot$/
/** A hot list is about when something got there. A question on it can be years old, and would never be seen. */
export const arrived = <T extends NewPost>(source: string, posts: readonly T[], now: number): T[] =>
  hotLists.test(source) ? posts.map((post, i) => ({ ...post, at: now - i * 1000 })) : [...posts]

/** The beginning of a post for a list, without its title and marks. */
export function opening(post: Post, most = 160) {
  const text = (post.summary?.text ?? post.text).replace(/^#{1,6} /gm, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().replace(byline, '').replace(/^[（(]本文作者为[^）)]{1,60}[）)]\s*/, '')
  return (post.title && text.startsWith(post.title) ? text.slice(post.title.length).trim() : text).slice(0, most)
}
/** Minutes to read a text: 400 Chinese characters or 220 words each. */
export function readingTime(text: string) {
  const characters = text.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = text.replace(/\p{Script=Han}/gu, ' ').match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  return Math.max(1, Math.round(characters / 400 + words / 220))
}

/** Ends a text that goes on elsewhere. */
const cutOff = /(?:…|\.{3}|\[(?:…|\.{3})\]|read more|continue reading|阅读全文|阅读原文|查看全文|查看原文)\s*[>»→]*\s*$/i
/** The same as a line of its own, which some feeds follow with related articles and links of the site. */
const goesOn = /(?:^|\n|…)[「【[(（\s]*(?:请|前往|点击|点此|继续)*(?:阅读|查看)(?:全文|原文)[\s.…>»→]*(?:[」】\])）]|\n|$)/
/** Whether a feed gave only a title or the beginning, and the article itself has more. */
export const thin = (post: Post) => !post.whole && !post.source.startsWith('x:') && !isQuestion(post.url)
  && ((post.text.length < 200 && !post.rich) || (post.text.length < 1500 && (cutOff.test(post.text) || goesOn.test(post.text))))

/** Up to three articles from the beginning, middle and end of the time looked at. */
export function sampleOf(posts: readonly Post[], since: number) {
  const recent = posts.filter(post => post.at > since).sort((a, b) => b.at - a.at)
  return [...new Set([0, Math.floor((recent.length - 1) / 2), recent.length - 1])].flatMap(i => recent[i] ?? [])
}
/** A long text by its beginning, middle and end. */
export function excerpt(text: string, most: number) {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= most) return flat
  const part = Math.floor(most / 4)
  const middle = Math.floor((flat.length - part) / 2)
  return [flat.slice(0, most - 2 * part), flat.slice(middle, middle + part), flat.slice(-part)].join(' […] ')
}
const feedBudget = 24000
/** What GPT sees of the feeds: their titles, and excerpts long enough to judge an article by. */
export function feedInput(feeds: readonly { name: string; titles: readonly string[]; sample: readonly Post[] }[]) {
  const each = Math.min(1500, Math.floor(feedBudget / Math.max(1, feeds.length * 3)))
  return feeds.map(({ name, titles, sample }, i) => ({ id: i + 1, name, titles: titles.filter(Boolean).slice(0, 10).map(title => title.slice(0, 100)),
    articles: sample.map(post => excerpt([post.title, post.text].filter(Boolean).join('. '), each)) }))
}

/** Whether a summary says more than the post itself at a glance. */
export const needsSummary = (post: Post) => !post.summary && (thin(post) || post.text.length > 280 || (post.text.length > 60 && !chinese(post.text)))

/** A topic with the answers most people liked, for GPT: they often say more than the question. */
export function withComments(post: Post, comments: Comments | null): Post {
  if (!comments?.rows.length) return post
  const best = [...comments.rows].sort((a, b) => b.likes - a.likes || a.number - b.number).slice(0, 25).sort((a, b) => a.number - b.number)
  const plain = (html: string) => html.replace(/<blockquote>[^]*?<\/blockquote>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
  return { ...post, text: post.text + '\n\n回复（按楼层，括号内为点赞数）：\n' + best.map(row => `${row.number}. (${row.likes}) ${plain(row.html)}`).join('\n') }
}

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
  { title: '知乎热榜', url: 'rsshub://zhihu/hot' },
  { title: '财联社 - 头条', url: 'rsshub://cls/depth/1000' },
  { title: '36氪 - 24小时热榜', url: 'rsshub://36kr/hot-list/24' },
  { title: '华尔街见闻 - 最热文章', url: 'rsshub://wallstreetcn/hot' },
  { title: 'Hacker News', url: 'https://news.ycombinator.com/rss' },
  { title: "Simon Willison's Weblog", url: 'https://simonwillison.net/atom/everything/' },
  { title: '量子位', url: 'https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml' },
  { title: '新智元', url: 'https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml' },
  { title: 'AIHOT 日报', url: 'https://aihot.news/feed/daily.xml' },
] as const
