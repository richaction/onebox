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
}
export type Story = { listings: Headline[]; heat: 1 | 2 | 3; update: boolean }
export type Edition = { slot: number; fetched: number; stories: Story[]; missing: Feed[] }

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
  for (const [i, item] of data.data.slice(0, 50).entries()) {
    const title = plain(item?.title)
    if (!title || title.length > 300) continue
    const url = feed === 'weibo' ? 'https://s.weibo.com/weibo?q=' + encodeURIComponent(title)
      : feed === 'x' ? 'https://x.com/search?q=' + encodeURIComponent(title)
      : typeof item.link === 'string' ? item.link.split(/[?#]/)[0] : ''
    if (!allowedStory(feed, url)) continue
    const summary = plain(item.detail)
    const row: Headline = { feed, url, title, summary: summary === title ? '' : excerpt(summary), rank: i + 1 }
    if (feed === 'x') {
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
  const title = item.title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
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

export function brief(rows: Headline[], history: Edition[], now: number): Story[] {
  const slot = newsSlot(now)
  const prior = history.filter(e => e.slot < slot && e.slot > now - 7 * 86400000)
    .flatMap(entry => entry.stories.flatMap(story => story.listings.map(fingerprint)))
  const groups: { keys: Fingerprint[]; update: boolean }[] = []
  const taken = { weibo: 0, x: 0, zhihu: 0 }
  for (const row of [...rows].sort((a, b) => a.rank - b.rank || feeds.indexOf(a.feed) - feeds.indexOf(b.feed))) {
    if (taken[row.feed] >= 10) continue
    const key = fingerprint(row)
    const group = groups.find(matches => matches.keys.some(other => sameEvent(other, key)))
    if (group?.keys.some(other => other.item.feed === row.feed)) continue
    let update = false
    const seen = prior.some(other => {
      if (!sameEvent(key, other)) return false
      update = true
      return !changed(row, other.item)
    })
    if (seen) continue
    if (group) {
      group.keys.push(key)
      group.update ||= update
    } else groups.push({ keys: [key], update })
    taken[row.feed]++
  }
  // The three platforms use incompatible metrics. Compare ranks and independent
  // appearances, and show each raw metric only alongside its own platform.
  return groups.map(({ keys, update }) => {
    const listings = keys.map(key => key.item)
    const best = listings[0].rank
    const score = 100 / (best + 3) + (listings.length - 1) * 12
    const heat: Story['heat'] = best <= 3 || listings.length > 1 ? 3 : best <= 10 ? 2 : 1
    return { story: { listings, heat, update }, score }
  }).sort((a, b) => b.score - a.score).map(row => row.story)
}
