import { feeds, isBoard, knownFeed, newsProviders, searchProviders, SITES, type Board, type Feed } from './providers'
export { feeds, isBoard, type Board, type Feed }
export const hours = [8, 12, 18] as const
export const minimumStories = 50
const targetStories = 100
const hour = 3600000
export type Headline = {
  feed: Feed
  externalId?: string
  url: string
  title: string
  summary: string
  rank: number
  heatLabel?: string
  searchHeat?: number
  tag?: 'hot' | 'new' | 'activity'
  likes?: number
  reposts?: number
  boost?: number
  published?: number
  answers?: number
  hourly?: boolean
  newViews?: number
  earlier?: number
}
export type Quote = { text: string; url: string }
export type Digest = { title: string; summary: string; source: string }
/** One answer as its author wrote it. */
export type Reply = { author: string; text: string; url: string; votes?: number
  /** For a question that was opened in the subscriptions: how the answer is laid out, who wrote it, and when. */
  html?: string; avatar?: string; at?: string }
// What people answered. Briefs from before version 4 hold a summary by GPT instead of the replies.
// Text may mark key phrases as **bold**.
export type Analysis = {
  version?: number
  title: string
  overview: string
  points: string[]
  views: { stance: string; detail: string; sources: string[]; quote?: Quote & { votes?: number } }[]
  answers: number
  replies?: Reply[]
}
// A topic keeps one place while it lasts. Ranks are board positions, by feed, oldest first.
export type Trend = {
  state: 'update' | 'hot'
  since: number
  editions: number
  // Editions since the last new fact.
  quiet: number
  path: { slot: number; ranks: Partial<Record<Feed, number>> }[]
  returned?: boolean
  // The last summary, so that the next one can lead with what changed.
  before?: string
}
export type Story = {
  trend?: Trend
  listings: Headline[]; heat: 1 | 2 | 3; update: boolean; quote?: Quote
  // null records that GPT found no verifiable context. Missing means not processed.
  digest?: Digest | null
  // Chinese text of a foreign post. Empty when there is nothing to translate, such as a name.
  translation?: string
  // null records that there was no discussion to read.
  analysis?: Analysis | null
}
export type Edition = {
  // Headlines that GPT recognized as one event despite different words or languages.
  links?: string[][]
  // The fetch these links were last checked for.
  matched?: number
  slot: number; fetched: number; stories: Story[]; missing: Feed[]
  extra?: Story[]
  candidates?: Partial<Record<Feed, number>>
}
export function allStories(edition?: Edition) {
  return edition ? edition.stories.concat(edition.extra ?? []) : []
}

// Topics that are still hot without news. Stored beside the board extras, so
// they never count as new stories or raise an unread alert.
export const ongoingStories = (edition?: Edition) => edition?.extra?.filter(story => story.trend?.state === 'hot') ?? []

// What a reader sees: new topics and those with news, each once a day. A topic
// that merely stays hot was already read, and one without any discussion gives
// way to the next.
const featuredStories = 25
export const featured = (edition?: Edition) => edition?.stories.filter(story => story.analysis !== null).slice(0, featuredStories) ?? []

const readable = (story: Story) => story.listings.some(row => row.feed !== 'x')
/** Whether at least half of what a reader would see is summarized. */
export function mostlySummarized(edition: Edition) {
  const shown = featured(edition).filter(readable)
  return shown.length > 0 && shown.filter(story => story.analysis).length * 2 >= shown.length
}
// Once most of a brief is summarized, a topic without a summary waits out of sight for its own.
export const shownStories = (edition?: Edition) => edition && mostlySummarized(edition)
  ? edition.stories.filter(story => story.analysis || story.quote || !readable(story)).slice(0, featuredStories) : featured(edition)

export type Topic = { slot: number; row: Headline; story: Story; scroll: number; offset?: number; keyword?: string; matchingSlots?: number[] }

// Interleave original sentences so one long introduction cannot bury the
// second source. Keep different figures and qualifications intact.
export function topicSummary(story: Story, row: Headline) {
  if (story.analysis?.overview) return story.analysis.overview.replaceAll('**', '')
  if (story.digest && !story.analysis?.replies) return story.digest.summary
  const sources = [row, ...story.listings.filter(item => item.url !== row.url)].map(item =>
    !foreign(item) ? item : { ...item, summary: story.translation || (item.url === row.url ? item.summary : '') })
  const parts = sources.map(item => item.summary.split(/(?<=[。！？!?])|(?<=\.)\s+/u))
  const seen = new Set([normalized(row.title), normalized(storyTitle(story, row))])
  const sentences: string[] = []
  for (let i = 0; i < Math.max(...parts.map(p => p.length)); i++) {
    for (const source of parts) {
      const sentence = source[i]?.trim()
      if (!sentence) continue
      const key = normalized(sentence)
      if (!key || seen.has(key)) continue
      seen.add(key)
      sentences.push(sentence)
    }
    if (sentences.join(' ').length >= 220) break
  }
  return sentences.length ? excerpt(sentences.join(' '), 220) : story.quote?.text
}

// Saved posts from X are the only headlines in other languages.
export function foreign(row: Headline) {
  if (row.feed !== 'x') return false
  const text = row.title + row.summary
  const letters = text.match(/\p{L}/gu)?.length ?? 0
  return letters > 0 && (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
    || (text.match(/\p{Script=Han}/gu)?.length ?? 0) / letters < 0.2)
}

export const needsTranslation = (story: Story) => !story.digest && story.translation === undefined && story.listings.some(foreign)

export function storyTitle(story: Story, row: Headline) {
  if (story.analysis?.replies) return story.analysis.title || row.title
  const title = story.digest?.title ?? story.analysis?.title
  if (title) return title
  if (!story.translation || !foreign(row)) return row.title
  return excerpt(story.translation.split(/(?<=[。！？])|(?<=[.!?])\s|\n/)[0].trim(), 72)
}

export function quoteSite(url: string) {
  return SITES.find(site => searchProviders[site].quote.test(url))
}

const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// Only excerpt a result that actually mentions a headline from this topic.
// Keep its attribution separate from the board's own description.
export function topicQuote(story: Story, url: string, text: string): Quote | undefined {
  const link = url.split(/[?#]/)[0]
  if (!quoteSite(link)) return
  const body = plain(text).replace(/https?:\/\/\S+/g, '').trim()
  const snippet = excerpt(body.replace(/(?:展开)?阅读全文$/, '').trim())
  const content = normalized(snippet)
  if (content.length < 20) return
  for (const row of story.listings) {
    const term = normalized(row.title)
    if (term.length < 2 || content.length < term.length + 10 || !content.includes(term)) continue
    if (/^[a-z0-9]+$/.test(term) && !snippet.toLowerCase().split(/[^a-z0-9]+/).includes(term) && !/\s/.test(row.title)) continue
    return { text: snippet, url: link }
  }
}

// Rank, post counts and listing order can change without changing the news.
export function digestKey(story: Story) {
  return JSON.stringify(story.listings.map(row => [row.url, row.title, row.summary]).sort((a, b) => a[0].localeCompare(b[0])))
}

export function validDigest(value: Digest, story: Story) {
  if (typeof value?.title !== 'string' || typeof value.summary !== 'string' || typeof value.source !== 'string') return false
  if (!value.title.trim() || value.title.length > 100 || value.summary.trim().length < 10 || value.summary.length > 320
    || /[<>\r\n]|https?:\/\//i.test(value.title + value.summary) || normalized(value.title) === normalized(value.summary)) return false
  if (!value.source) return story.listings.some(row => row.summary.length >= 10 || (row.feed === 'x' && row.title.length >= 10))
  if (value.source.length > 512 || /\s/.test(value.source)) return false
  return !!quoteSite(value.source) || /^https:\/\/www\.zhihu\.com\/question\/\d+\/?$/.test(value.source)
}

export function newsSlot(now: number) {
  const date = new Date(now)
  const h = date.getHours()
  if (h < hours[0]) date.setDate(date.getDate() - 1)
  return date.setHours(hours.findLast(start => h >= start) ?? hours[2], 0, 0, 0)
}

export function allowedStory(feed: Feed, link: string) {
  return knownFeed(feed) && !!newsProviders[feed](link)
}

export const headlineKey = (row: Headline) => row.feed + ':' + (row.externalId ?? newsProviders[row.feed](row.url) ?? row.url)

const plain = (value: unknown) => typeof value === 'string' ? value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
function excerpt(text: string, limit = 160) {
  if (text.length <= limit) return text
  const first = text.slice(0, limit)
  const end = first.lastIndexOf('。')
  return end >= 40 ? first.slice(0, end + 1) : first + '…'
}
function count(value: unknown) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

type FeedItem = Record<string, unknown>
type ParseHeadline = (item: FeedItem, detail: string) => Omit<Headline, 'feed' | 'url' | 'rank'> | undefined

const parsers: Record<Board, ParseHeadline> = {
  zhihu_search(item) {
    const tag = item.tag
    return { title: plain(item.title), summary: '', searchHeat: count(item.hot),
      heatLabel: plain(item.heat).slice(0, 24), tag: tag === 'hot' || tag === 'new' || tag === 'activity' ? tag : undefined }
  },
  zhihu(item, detail) {
    return { title: plain(item.title), summary: excerpt(detail, 200), answers: count(item.answer_cnt),
      heatLabel: plain(item.hot_value_desc).slice(0, 24), hourly: item.hourly === true, newViews: count(item.newViews) }
  },
}

// The aggregators supply topic metadata, never executable markup or arbitrary destinations.
export function readFeed(feed: Board, raw: string): Headline[] {
  const data = JSON.parse(raw)
  if (!Array.isArray(data?.data)) return []
  const rows: Headline[] = []
  const seen = new Set<string>()
  for (const item of data.data.slice(0, 150)) {
    if (typeof item?.link !== 'string') continue
    const url = feed === 'zhihu_search' ? item.link : item.link.split(/[?#]/)[0]
    const externalId = newsProviders[feed](url)
    if (!externalId || seen.has(externalId)) continue
    const detail = plain(item.detail)
    const result = parsers[feed](item, detail)
    if (!result?.title || result.title.length > 300) continue
    if (normalized(detail) === normalized(result.title)) result.summary = ''
    seen.add(externalId)
    const rank = feed === 'zhihu_search' ? count(item.rank) : undefined
    rows.push({ feed, externalId, url, ...result, rank: rank ?? rows.length + 1 })
  }
  return rows
}

function fingerprint(item: Headline) {
  const title = normalized(item.title)
  const pairs = new Set<string>()
  for (let i = 1; i < title.length; i++) pairs.add(title.slice(i - 1, i + 1))
  return { item, title, pairs }
}
type Fingerprint = ReturnType<typeof fingerprint>
function sameEvent(a: Fingerprint, b: Fingerprint) {
  if (headlineKey(a.item) === headlineKey(b.item) || (a.title && a.title === b.title)) return true
  // A short search term can be the subject of a much longer question.
  if ((a.item.feed === 'zhihu_search' && a.title.length >= 5 && b.title.includes(a.title))
    || (b.item.feed === 'zhihu_search' && b.title.length >= 5 && a.title.includes(b.title))) return true
  if (a.pairs.size > b.pairs.size) return sameEvent(b, a)
  // Short tags and names are only merged on an exact match.
  if (a.pairs.size < 6 || (a.item.title.startsWith('#') && b.item.title.startsWith('#'))) return false
  let count = 0
  for (const part of a.pairs) if (b.pairs.has(part)) count++
  // Search terms drop the connecting words that a question on the same event keeps.
  const mixed = (a.item.feed === 'zhihu_search') !== (b.item.feed === 'zhihu_search')
  return count / a.pairs.size >= (mixed && a.item.feed === 'zhihu_search' ? 0.6 : 0.72)
}

const figure = /(?:升至|增至|降至|减至|达到|上调至|下调至)(\d+(?:\.\d+)?)(万人|人|亿元|元|%|例|架|辆)/
const milestone = /官方通报|警方通报|回应|辟谣|否认|立案|刑拘|逮捕|起诉|宣判|判决|获刑|调查结果|调查报告|致歉|道歉|撤回|召回|身亡|遇难/g

// A jump in popularity is not a news update. Require a revised figure or a
// development that none of the earlier headlines on this event mentioned.
function changed(row: Headline, previous: Headline[]) {
  const after = row.title.match(figure)
  if (after) {
    const comparable = previous.map(old => old.title.match(figure)).filter(old => old?.[2] === after[2])
    if (comparable.length) return comparable.every(old => old![1] !== after[1])
  }
  const known = previous.map(old => old.title + old.summary).join(' ')
  return (row.title.match(milestone) ?? []).some(word => !known.includes(word))
}

const feedOrder: Feed[] = ['x', ...feeds]
export function boardOrder(a: Headline, b: Headline) {
  return (b.earlier ?? Number.MAX_SAFE_INTEGER) - (a.earlier ?? Number.MAX_SAFE_INTEGER)
    || a.rank - b.rank || feedOrder.indexOf(a.feed) - feedOrder.indexOf(b.feed)
}

// Use a bounded preference in the combined feed only. ASCII word boundaries
// keep "AI" in a Chinese headline while excluding names such as Shanghai.
const ai = /人工智能|大模型|生成式模型|智能体|深度学习|机器学习|算力|具身智能|通义千问|豆包模型|智谱|文心一言|大语言模型|\b(?:ai|agi|llms?|openai|chatgpt|gpt|anthropic|claude|deepseek|qwen|grok|gemini|copilot|codex|artificial intelligence|machine learning|generativeai)\b/i
const tech = /科技|芯片|半导体|光刻机|机器人|自动驾驶|新能源车|量子计算|航天|火箭|卫星|英伟达|新款手机|操作系统|开源|数据中心|网络安全|\b(?:nvidia|gpu|chipsets?|semiconductors?|robotics|iphone|spacex|starlink|cybersecurity|technology|quantum computing)\b/i

function preference(listings: Headline[]) {
  const text = listings.map(row => row.title + ' ' + row.summary).join(' ')
  return ai.test(text) ? 1.3 : tech.test(text) ? 1.15 : 1
}

// Two boards on Zhihu signal interest, but count as a single independent platform.
const platforms: Record<Feed, string> = { x: 'x', zhihu: 'zhihu', zhihu_search: 'zhihu' }
const platformCount = (rows: Headline[]) => new Set(rows.map(row => platforms[row.feed])).size

export function rankStories(stories: Story[]) {
  return stories.map(story => {
    const active = story.listings.filter(row => !row.earlier)
    const base = active.length ? Math.max(...active.map(row => 100 / (row.rank + 3))) + (platformCount(active) - 1) * 12 : 0
    // Trending searches show what people look up now. Campaigns are promoted, not searched for.
    const trending = active.some(row => row.feed === 'zhihu_search' && row.tag !== 'activity') ? 1.6 : 1
    const context = active.some(row => row.summary) ? 1.12 : 1
    return { story, score: base * preference(active) * context * trending }
  }).sort((a, b) => b.score - a.score).map(row => row.story)
}

const maximumOngoing = 5
const hotRank = 10
const risingRanks = 10
const quietEditions = 3

// Hourly questions follow the hot list in one feed, so their position is not a hot rank.
function boardRanks(listings: Headline[]) {
  const ranks: Trend['path'][number]['ranks'] = {}
  for (const row of listings) if (!row.earlier && !row.hourly) ranks[row.feed] = row.rank
  return ranks
}

// Links can overlap between briefs. Give every headline of one event the same root.
function linkRoots(history: Edition[]) {
  const roots = new Map<string, string>()
  for (const keys of history.flatMap(edition => edition.links ?? [])) {
    const root = roots.get(keys[0]) ?? keys[0]
    const joined = new Set(keys.map(key => roots.get(key)).filter(old => old !== undefined))
    for (const [key, old] of roots) if (joined.has(old)) roots.set(key, root)
    for (const key of keys) roots.set(key, root)
  }
  return roots
}

const rowKey = (row: Headline) => JSON.stringify([row.url, row.title, row.summary])

type Covered = { slot: number; story: Story }

function follow({ slot: last, story }: Covered, listings: Headline[], slot: number, newest: number, update: boolean): Trend | undefined {
  const old = story.trend
  const ranks = boardRanks(listings)
  const path = old?.path ?? [{ slot: last, ranks: boardRanks(story.listings) }]
  const quiet = update ? 0 : (old?.quiet ?? 0) + 1
  const returned = last !== newest || slot - last > 24 * hour
  const trend: Trend = { state: update ? 'update' : 'hot', since: old?.since ?? last,
    editions: returned ? 1 : (old?.editions ?? 1) + 1, quiet, path: [...path, { slot, ranks }].slice(-4) }
  if (returned) trend.returned = true
  const before = story.analysis?.overview || (story.digest?.summary ?? old?.before)
  if (before) trend.before = before
  if (update) return trend
  // Only a public board can show lasting interest. The same X post ranking twice does not.
  const best = Math.min(...feeds.map(feed => ranks[feed] ?? Infinity))
  const ranked = path[path.length - 1].ranks
  const rising = feeds.some(feed => (ranked[feed] ?? 0) - (ranks[feed] ?? Infinity) >= risingRanks)
  if (quiet >= quietEditions ? best <= 3 : best <= hotRank || rising) return trend
}

export function compose(rows: Headline[], history: Edition[], now: number): { stories: Story[]; ongoing: Story[] } {
  const slot = newsSlot(now)
  // Once a week holds thousands of headlines, compare only possible matches.
  // Full titles and URLs catch short tags, adjacent pairs catch rewordings.
  type Prior = Covered & { key: Fingerprint }
  const roots = linkRoots(history)
  const linked = (a: Fingerprint, b: Fingerprint) => {
    const root = roots.get(headlineKey(a.item))
    return root !== undefined && root === roots.get(headlineKey(b.item))
  }
  const same = (a: Fingerprint, b: Fingerprint) => linked(a, b) || sameEvent(a, b)
  const prior = new Map<string, Prior[]>()
  function keysFor(key: Fingerprint) {
    const ids = ['id:' + headlineKey(key.item), 'title:' + key.title]
    if (key.pairs.size >= 6 || key.item.feed === 'zhihu_search') ids.push(...key.pairs)
    const root = roots.get(headlineKey(key.item))
    if (root !== undefined) ids.push('link:' + root)
    return ids
  }
  const covered = history.filter(edition => edition.slot < slot && edition.slot > now - 7 * 86400000)
  const newest = Math.max(0, ...covered.map(edition => edition.slot))
  for (const edition of covered) {
    for (const story of [...edition.stories, ...ongoingStories(edition)]) for (const item of story.listings) {
      const entry = { key: fingerprint(item), slot: edition.slot, story }
      for (const id of keysFor(entry.key)) {
        const bucket = prior.get(id)
        if (bucket) bucket.push(entry)
        else prior.set(id, [entry])
      }
    }
  }
  const groups: { keys: Fingerprint[]; last?: Covered; update: boolean; linked: boolean }[] = []
  const quotes = new Map<string, Quote>()
  const digests = new Map<string, Digest | null>()
  const rowDigests = new Map<string, Digest | null>()
  const translations = new Map<string, string>()
  const analyses = new Map<string, Analysis | null>()
  for (const edition of history) for (const story of allStories(edition)) {
    if (story.quote) for (const row of story.listings) if (!quotes.has(row.url)) quotes.set(row.url, story.quote)
    if (story.digest !== undefined) {
      const key = digestKey(story)
      if (!digests.has(key)) digests.set(key, story.digest)
    }
    for (const row of story.listings) {
      const key = rowKey(row)
      // A discussion moves on, so only this brief's own reading is reused as is.
      if (edition.slot === slot && story.analysis !== undefined && !analyses.get(key)) analyses.set(key, story.analysis)
      if (story.digest !== undefined && !rowDigests.get(key)) rowDigests.set(key, story.digest)
      if (story.translation !== undefined && foreign(row) && !translations.has(key)) translations.set(key, story.translation)
    }
  }
  for (const row of [...rows].sort(boardOrder)) {
    // Backfill a thin edition with items from the previous poll of this slot.
    if (row.earlier) {
      const age = now - row.earlier
      const fresh = groups.filter(group => !group.last || group.update).length
      if (age >= 24 * hour || fresh >= (age > 6 * hour ? minimumStories : targetStories)) break
    }
    const key = fingerprint(row)
    const group = groups.find(matches => matches.keys.some(other => same(other, key)))
    if (group?.keys.some(other => other.item.feed === row.feed)) continue
    const possible = new Set<Prior>()
    for (const id of keysFor(key)) for (const other of prior.get(id) ?? []) possible.add(other)
    const matches = [...possible].filter(other => same(key, other.key))
    const last = matches.reduce<Prior | undefined>((a, b) => a && a.slot >= b.slot ? a : b, undefined)
    const update = !!last && changed(row, matches.flatMap(other => other.story.listings))
    if (row.earlier && last && !update) continue
    if (!group) groups.push({ keys: [key], last, update, linked: false })
    else {
      group.linked ||= !group.keys.some(other => sameEvent(other, key))
      group.keys.push(key)
      group.update ||= update
      if (last && (!group.last || last.slot > group.last.slot)) group.last = last
    }
  }
  const stories: Story[] = []
  const ongoing: Story[] = []
  // Platforms use incompatible metrics. Compare ranks and independent
  // appearances, and show each raw metric only alongside its own platform.
  for (const { keys, last, update, linked } of groups) {
    const listings = keys.map(key => key.item)
    const trend = last && follow(last, listings, slot, newest, update)
    if (last && !trend) continue
    const best = Math.min(...listings.map(row => row.rank))
    const active = platformCount(listings.filter(row => !row.earlier))
    const heat: Story['heat'] = !active ? 1 : best <= 3 || active > 1 ? 3 : best <= 10 ? 2 : 1
    const quote = listings.some(row => row.summary) ? undefined : listings.map(row => quotes.get(row.url)).find(Boolean)
    const story: Story = { listings, heat, update, quote }
    if (digests.size) story.digest = digests.get(digestKey(story))
    // Joining two summarized stories does not call for a third summary.
    if (linked) {
      const known = listings.map(row => rowDigests.get(rowKey(row)))
      story.digest ??= known.find(Boolean) ?? (known.includes(undefined) ? undefined : null)
    }
    const translation = listings.map(row => translations.get(rowKey(row))).find(text => text !== undefined)
    if (translation !== undefined) story.translation = translation
    const read = listings.map(row => analyses.get(rowKey(row))).filter(value => value !== undefined)
    // A search term without answers says nothing about a question that joined it.
    const answered = read.find(Boolean)
    if (answered || read.length === listings.length) story.analysis = answered ?? null
    if (trend) story.trend = trend
    if (trend?.state !== 'hot') stories.push(story)
    else {
      // Nothing new happened, so the last summary still holds.
      story.digest ??= last?.story.digest
      story.analysis ??= last?.story.analysis ?? undefined
      ongoing.push(story)
    }
  }
  return { stories: rankStories(stories).slice(0, targetStories), ongoing: rankStories(ongoing).slice(0, maximumOngoing) }
}

// Rebuild a saved brief once GPT has found headlines about the same event.
export function regroup(edition: Edition, history: Edition[], links: string[][]): Edition {
  const next = { ...edition, links: [...edition.links ?? [], ...links] }
  const past = [next, ...history.filter(old => old.slot !== edition.slot)]
  const rows = allStories(edition).flatMap(story => story.listings)
  const { stories, ongoing } = compose(rows, past, edition.fetched)
  return { ...next, stories, extra: [...ongoing, ...boardExtras(rows, [...stories, ...ongoing], past)] }
}

export const brief = (rows: Headline[], history: Edition[], now: number) => compose(rows, history, now).stories

// A platform tab is a snapshot, not a filter over the top 100 new stories.
// Keep items excluded by the weekly repeat check or the combined cutoff here.
export function boardExtras(rows: Headline[], combined: Story[], history: Edition[]) {
  const included = new Set(combined.flatMap(s => s.listings.map(headlineKey)))
  const cache = new Map<string, Story>()
  for (const edition of history) for (const story of allStories(edition)) {
    if (story.listings.length === 1 && (story.digest !== undefined || story.quote || story.translation !== undefined || story.analysis)) {
      const key = digestKey(story)
      if (!cache.has(key)) cache.set(key, story)
    }
  }
  const extra: Story[] = []
  for (const row of rows) {
    if (included.has(headlineKey(row)) || row.earlier) continue
    included.add(headlineKey(row))
    const story: Story = { listings: [row], heat: row.rank <= 3 ? 3 : row.rank <= 10 ? 2 : 1, update: false }
    const cached = cache.get(digestKey(story))
    extra.push({ ...story, digest: cached?.digest, quote: cached?.quote, translation: cached?.translation, analysis: cached?.analysis })
  }
  return extra
}
