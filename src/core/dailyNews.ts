export const feeds = ['weibo', 'x', 'zhihu'] as const
export type Feed = typeof feeds[number]
export const hours = [8, 12, 18] as const
export type Headline = {
  feed: Feed
  url: string
  title: string
  summary: string
  rank: number
  heatLabel?: string
  posts?: number
  answers?: number
  previous?: number
  earlier?: number
}
export type Quote = { text: string; url: string }
export type Story = { listings: Headline[]; heat: 1 | 2 | 3; update: boolean; quote?: Quote }
export type Edition = {
  slot: number; fetched: number; stories: Story[]; missing: Feed[]
  candidates?: Partial<Record<Feed, number>>
}
export type Topic = { slot: number; row: Headline; story: Story; filter?: Feed; scroll: number }
export const topicSummary = (story: Story, row: Headline) => row.summary || story.listings.find(item => item.summary)?.summary || story.quote?.text

export function quoteSite(url: string) {
  if (/^https:\/\/x\.com\/(?:\w+|i\/web)\/status\/\d+\/?$/.test(url)) return 'x'
  if (/^https:\/\/(?:www\.zhihu\.com\/question\/\d+\/answer|zhuanlan\.zhihu\.com\/p)\/\d+\/?$/.test(url)) return 'zhihu'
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

export function newsSlot(now: number) {
  const date = new Date(now)
  const h = date.getHours()
  if (h < hours[0]) date.setDate(date.getDate() - 1)
  return date.setHours(hours.findLast(start => h >= start) ?? hours[2], 0, 0, 0)
}

export function allowedStory(feed: Feed, link: string) {
  if (!URL.canParse(link)) return false
  const url = new URL(link)
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  if (feed === 'zhihu') return url.hostname === 'www.zhihu.com' && /^\/question\/\d+\/?$/.test(url.pathname)
  return url.hostname === (feed === 'weibo' ? 's.weibo.com' : 'x.com') &&
    url.pathname === (feed === 'weibo' ? '/weibo' : '/search') && !!url.searchParams.get('q')
}

const plain = (value: unknown) => typeof value === 'string' ? value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
function excerpt(text: string) {
  if (text.length <= 160) return text
  const first = text.slice(0, 160)
  const end = first.lastIndexOf('。')
  return end >= 40 ? first.slice(0, end + 1) : first + '…'
}
function count(value: unknown) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

// The aggregators supply topic metadata, never executable markup or arbitrary destinations.
export function readFeed(feed: Feed, raw: string, now: number): Headline[] {
  const data = JSON.parse(raw)
  if (!Array.isArray(data?.data)) return []
  if (feed === 'x') {
    const age = now - data.timestamp * 1000
    if (!Number.isFinite(age) || age < -5 * 60000 || age > 6 * 3600000) return []
  }
  const rows: Headline[] = []
  for (const [i, item] of data.data.slice(0, feed === 'x' ? 350 : 100).entries()) {
    const title = plain(item?.title)
    if (!title || title.length > 300) continue
    const url = feed === 'weibo' ? 'https://s.weibo.com/weibo?q=' + encodeURIComponent(title)
      : feed === 'x' ? 'https://x.com/search?q=' + encodeURIComponent(title)
      : typeof item.link === 'string' ? item.link.split(/[?#]/)[0] : ''
    if (!allowedStory(feed, url)) continue
    const summary = plain(item.detail)
    const row: Headline = { feed, url, title, summary: summary === title ? '' : excerpt(summary), rank: i + 1 }
    if (feed === 'x') {
      if (item.timestamp != null && item.timestamp !== data.timestamp) {
        const at = item.timestamp * 1000
        if (!Number.isFinite(at) || at > data.timestamp * 1000 || now - at > 6 * 3600000) continue
        row.earlier = at
      }
      row.rank = count(item.rank) ?? row.rank
      row.posts = count(item.count)
      row.previous = count(item.previous)
    } else if (feed === 'weibo') {
      row.heatLabel = count(item.hot_value)?.toLocaleString('en-US')
    } else {
      row.answers = count(item.answer_cnt)
      row.heatLabel = plain(item.hot_value_desc).slice(0, 24)
    }
    rows.push(row)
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
  if (a.item.url === b.item.url || (a.title && a.title === b.title)) return true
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

export function brief(rows: Headline[], history: Edition[], now: number): Story[] {
  const slot = newsSlot(now)
  // Once a week holds thousands of headlines, compare only possible matches.
  // Full titles and URLs catch short tags, adjacent pairs catch rewordings.
  const prior = new Map<string, Fingerprint[]>()
  function keysFor(key: Fingerprint) {
    const ids = ['url:' + key.item.url, 'title:' + key.title]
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
  for (const story of history.find(e => e.slot === slot)?.stories ?? []) {
    if (story.quote) for (const row of story.listings) quotes.set(row.url, story.quote)
  }
  for (const row of [...rows].sort(boardOrder)) {
    // Take the full current boards. Only backfill from earlier X snapshots as needed.
    if (row.earlier && groups.length >= 130) break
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
  // The three platforms use incompatible metrics. Compare ranks and independent
  // appearances, and show each raw metric only alongside its own platform.
  return groups.map(({ keys, update }) => {
    const listings = keys.map(key => key.item)
    const best = listings[0].rank
    const active = listings.filter(row => !row.earlier).length
    const score = active ? 100 / (best + 3) + (active - 1) * 12 : 0
    const heat: Story['heat'] = !active ? 1 : best <= 3 || active > 1 ? 3 : best <= 10 ? 2 : 1
    const quote = listings.some(row => row.summary) ? undefined : listings.map(row => quotes.get(row.url)).find(Boolean)
    return { story: { listings, heat, update, quote }, score }
  }).sort((a, b) => b.score - a.score).map(row => row.story)
}
