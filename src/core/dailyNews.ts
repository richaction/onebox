import { feeds, newsProviders, searchProviders, SITES, type Feed } from './providers'
export { feeds, type Feed }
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
export type Story = {
  listings: Headline[]; heat: 1 | 2 | 3; update: boolean; quote?: Quote
  // null records that GPT found no verifiable context. Missing means not processed.
  digest?: Digest | null
}
export type Edition = {
  slot: number; fetched: number; stories: Story[]; missing: Feed[]
  extra?: Story[]
  candidates?: Partial<Record<Feed, number>>
}
export function allStories(edition?: Edition) {
  return edition ? edition.stories.concat(edition.extra ?? []) : []
}

export type Topic = { slot: number; row: Headline; story: Story; filter?: Feed; scroll: number; offset?: number; keyword?: string; matchingSlots?: number[] }

// Interleave original sentences so one long introduction cannot bury the
// second source. Keep different figures and qualifications intact.
export function topicSummary(story: Story, row: Headline) {
  if (story.digest) return story.digest.summary
  const sources = [row, ...story.listings.filter(item => item.url !== row.url)]
  const parts = sources.map(item => item.summary.split(/(?<=[。！？!?])|(?<=\.)\s+/u))
  const seen = new Set([normalized(row.title)])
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
  return feeds.includes(feed) && !!newsProviders[feed](link)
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
type ParseHeadline = (item: FeedItem, detail: string, now: number) => Omit<Headline, 'feed' | 'url' | 'rank'> | undefined

const parsers: Record<Feed, ParseHeadline> = {
  x(item, detail, now) {
    const published = count(item.created)
    if (!published || published > now + 300000 || now - published > 48 * hour) return
    const title = excerpt(detail.split(/(?<=[。！？])|(?<=[.!?])\s/)[0], 72)
    const boost = typeof item.boost === 'number' && Number.isFinite(item.boost) && item.boost >= 2 ? item.boost : undefined
    return { title, summary: excerpt(detail, 1000), published, likes: count(item.likes), reposts: count(item.reposts), boost }
  },
  zhihu(item, detail) {
    return { title: plain(item.title), summary: excerpt(detail, 200), answers: count(item.answer_cnt),
      heatLabel: plain(item.hot_value_desc).slice(0, 24), hourly: item.hourly === true, newViews: count(item.newViews) }
  },
}

// The aggregators supply topic metadata, never executable markup or arbitrary destinations.
export function readFeed(feed: Feed, raw: string, now: number): Headline[] {
  const data = JSON.parse(raw)
  if (!Array.isArray(data?.data)) return []
  const rows: Headline[] = []
  const seen = new Set<string>()
  for (const item of data.data.slice(0, 150)) {
    const url = typeof item?.link === 'string' ? item.link.split(/[?#]/)[0] : ''
    const externalId = newsProviders[feed](url)
    if (!externalId || seen.has(externalId)) continue
    const detail = plain(item.detail).replace(/https?:\/\/t\.co\/\w+/gi, '').trim()
    const result = parsers[feed](item, detail, now)
    if (!result?.title || result.title.length > 300) continue
    if (normalized(detail) === normalized(result.title)) result.summary = ''
    seen.add(externalId)
    rows.push({ feed, externalId, url, ...result, rank: rows.length + 1 })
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
  if (a.pairs.size > b.pairs.size) return sameEvent(b, a)
  // Short tags and names are only merged on an exact match.
  if (a.pairs.size < 6 || (a.item.title.startsWith('#') && b.item.title.startsWith('#'))) return false
  let count = 0
  for (const part of a.pairs) if (b.pairs.has(part)) count++
  return count / a.pairs.size >= 0.72
}

// A jump in popularity is not a news update. Require an explicitly revised figure.
function changed(row: Headline, old: Headline) {
  const figure = /(?:升至|增至|降至|减至|达到|上调至|下调至)(\d+(?:\.\d+)?)(万人|人|亿元|元|%|例|架|辆)/
  const before = old.title.match(figure)
  const after = row.title.match(figure)
  return !!before && !!after && before[2] === after[2] && before[1] !== after[1]
}

export function boardOrder(a: Headline, b: Headline) {
  return (b.earlier ?? Number.MAX_SAFE_INTEGER) - (a.earlier ?? Number.MAX_SAFE_INTEGER)
    || a.rank - b.rank || feeds.indexOf(a.feed) - feeds.indexOf(b.feed)
}

// Use a bounded preference in the combined feed only. ASCII word boundaries
// keep "AI" in a Chinese headline while excluding names such as Shanghai.
const ai = /人工智能|大模型|生成式模型|智能体|深度学习|机器学习|算力|具身智能|通义千问|豆包模型|智谱|文心一言|大语言模型|\b(?:ai|agi|llms?|openai|chatgpt|gpt|anthropic|claude|deepseek|qwen|grok|gemini|copilot|codex|artificial intelligence|machine learning|generativeai)\b/i
const tech = /科技|芯片|半导体|光刻机|机器人|自动驾驶|新能源车|量子计算|航天|火箭|卫星|英伟达|新款手机|操作系统|开源|数据中心|网络安全|\b(?:nvidia|gpu|chipsets?|semiconductors?|robotics|iphone|spacex|starlink|cybersecurity|technology|quantum computing)\b/i

function preference(listings: Headline[]) {
  const text = listings.map(row => row.title + ' ' + row.summary).join(' ')
  return ai.test(text) ? 1.8 : tech.test(text) ? 1.4 : 1
}

export function rankStories(stories: Story[]) {
  return stories.map(story => {
    const active = story.listings.filter(row => !row.earlier)
    const base = active.length ? 100 / (active[0].rank + 3) + (active.length - 1) * 12 : 0
    const context = active.some(row => row.summary) ? 1.12 : 1
    return { story, score: base * preference(active) * context }
  }).sort((a, b) => b.score - a.score).slice(0, targetStories).map(row => row.story)
}

export function brief(rows: Headline[], history: Edition[], now: number): Story[] {
  const slot = newsSlot(now)
  // Once a week holds thousands of headlines, compare only possible matches.
  // Full titles and URLs catch short tags, adjacent pairs catch rewordings.
  const prior = new Map<string, Fingerprint[]>()
  function keysFor(key: Fingerprint) {
    const ids = ['id:' + headlineKey(key.item), 'title:' + key.title]
    if (key.pairs.size >= 6) ids.push(...key.pairs)
    return ids
  }
  for (const edition of history) {
    if (edition.slot >= slot || edition.slot <= now - 7 * 86400000) continue
    for (const story of edition.stories) for (const item of story.listings) {
      const key = fingerprint(item)
      for (const id of keysFor(key)) {
        const bucket = prior.get(id)
        if (bucket) bucket.push(key)
        else prior.set(id, [key])
      }
    }
  }
  const groups: { keys: Fingerprint[]; update: boolean }[] = []
  const quotes = new Map<string, Quote>()
  const digests = new Map<string, Digest | null>()
  for (const edition of history) for (const story of allStories(edition)) {
    if (story.quote) for (const row of story.listings) if (!quotes.has(row.url)) quotes.set(row.url, story.quote)
    if (story.digest !== undefined) {
      const key = digestKey(story)
      if (!digests.has(key)) digests.set(key, story.digest)
    }
  }
  for (const row of [...rows].sort(boardOrder)) {
    // Backfill a thin edition with items from the previous poll of this slot.
    if (row.earlier) {
      const age = now - row.earlier
      if (age >= 24 * hour || groups.length >= (age > 6 * hour ? minimumStories : targetStories)) break
    }
    const key = fingerprint(row)
    const group = groups.find(matches => matches.keys.some(other => sameEvent(other, key)))
    if (group?.keys.some(other => other.item.feed === row.feed)) continue
    let update = false
    const possible = new Set<Fingerprint>()
    for (const id of keysFor(key)) for (const other of prior.get(id) ?? []) possible.add(other)
    const seen = [...possible].some(other => {
      if (!sameEvent(key, other)) return false
      update = true
      return !changed(row, other.item)
    })
    if (seen) continue
    if (group) {
      group.keys.push(key)
      group.update ||= update
    } else groups.push({ keys: [key], update })
  }
  // Platforms use incompatible metrics. Compare ranks and independent
  // appearances, and show each raw metric only alongside its own platform.
  return rankStories(groups.map(({ keys, update }) => {
    const listings = keys.map(key => key.item)
    const best = listings[0].rank
    const active = listings.filter(row => !row.earlier).length
    const heat: Story['heat'] = !active ? 1 : best <= 3 || active > 1 || listings.some(row => row.boost) ? 3 : best <= 10 ? 2 : 1
    const quote = listings.some(row => row.summary) ? undefined : listings.map(row => quotes.get(row.url)).find(Boolean)
    const story: Story = { listings, heat, update, quote }
    if (digests.size) story.digest = digests.get(digestKey(story))
    return story
  }))
}

// A platform tab is a snapshot, not a filter over the top 100 new stories.
// Keep items excluded by the weekly repeat check or the combined cutoff here.
export function boardExtras(rows: Headline[], combined: Story[], history: Edition[]) {
  const included = new Set(combined.flatMap(s => s.listings.map(headlineKey)))
  const cache = new Map<string, Story>()
  for (const edition of history) for (const story of allStories(edition)) {
    if (story.listings.length === 1 && (story.digest !== undefined || story.quote)) {
      const key = digestKey(story)
      if (!cache.has(key)) cache.set(key, story)
    }
  }
  const extra: Story[] = []
  for (const row of rows) {
    if (included.has(headlineKey(row)) || row.earlier) continue
    included.add(headlineKey(row))
    const story: Story = { listings: [row], heat: row.rank <= 3 || row.boost ? 3 : row.rank <= 10 ? 2 : 1, update: false }
    const cached = cache.get(digestKey(story))
    extra.push({ ...story, digest: cached?.digest, quote: cached?.quote })
  }
  return extra
}
