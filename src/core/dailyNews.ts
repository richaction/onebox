export const feeds = ['baidu', 'china', 'world', 'rfi', 'bbc'] as const
export type Feed = typeof feeds[number]
export const hours = [8, 12, 18] as const
export const domestic = (feed: Feed) => feed === 'baidu' || feed === 'china'
export type Headline = {
  feed: Feed
  url: string
  title: string
  summary: string
  published?: number
  index?: number
  rank: number
}
export type Story = Headline & { coverage: number; heat: 1 | 2 | 3; update: boolean }
export type Edition = { slot: number; fetched: number; stories: Story[]; missing: Feed[] }

const hour = 3600000
export function newsSlot(now: number) {
  const date = new Date(now)
  const h = date.getHours()
  if (h < hours[0]) date.setDate(date.getDate() - 1)
  return date.setHours(hours.findLast(start => h >= start) ?? hours[2], 0, 0, 0)
}

const hosts: Record<Feed, string[]> = {
  baidu: ['www.baidu.com'], china: ['www.chinanews.com.cn'], world: ['www.chinanews.com.cn'],
  rfi: ['www.rfi.fr'], bbc: ['www.bbc.com', 'www.bbc.co.uk'],
}
export function allowedStory(feed: Feed, link: string) {
  if (!URL.canParse(link)) return false
  const url = new URL(link)
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts[feed]?.includes(url.hostname)
}
const plain = (text: string) => text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
function excerpt(text: string) {
  if (text.length <= 160) return text
  const first = text.slice(0, 160)
  const end = first.lastIndexOf('。')
  return end >= 40 ? first.slice(0, end + 1) : first + '…'
}

// Only text from a feed's description is rendered, never remote HTML.
export function readFeed(feed: Feed, raw: string, now: number) {
  const rows: Headline[] = []
  function add(row: Headline) {
    if (!allowedStory(feed, row.url) || row.url.length > 1800) return
    const title = plain(row.title)
    const summary = plain(row.summary)
    if (!title || !summary || title === summary) return
    rows.push({ ...row, title: title.slice(0, 120), summary: excerpt(summary) })
  }
  if (feed === 'baidu') {
    const cards = JSON.parse(raw)?.data?.cards?.[0]?.content
    if (!Array.isArray(cards)) return []
    for (const [rank, card] of cards.slice(0, 50).entries()) {
      if (typeof card?.word !== 'string' || typeof card.desc !== 'string') continue
      const index = Number(card.hotScore)
      add({ feed, title: card.word, summary: card.desc, url: card.rawUrl || card.url, rank,
        index: Number.isFinite(index) && index > 0 ? index : undefined })
    }
  } else {
    if (/<!DOCTYPE/i.test(raw)) return []
    const xml = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, value: string) =>
      value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'))
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (doc.querySelector('parsererror')) return []
    for (const [rank, node] of [...doc.querySelectorAll('item')].slice(0, 50).entries()) {
      const get = (key: string) => node.querySelector(key)?.textContent?.trim() ?? ''
      const published = Date.parse(get('pubDate'))
      if (!Number.isFinite(published) || published < now - 24 * hour || published > now + 5 * 60000) continue
      const url = get('link').split(/[?#]/)[0]
      add({ feed, url, rank, published, title: get('title'), summary: get('description') })
    }
  }
  return rows
}

function fingerprint(item: Headline) {
  const pairs = (s: string) => {
    const clean = s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    const result = new Set<string>()
    for (let i = 1; i < clean.length; i++) result.add(clean.slice(i - 1, i + 1))
    return result
  }
  return { item, title: pairs(item.title), body: pairs(item.summary) }
}
type Fingerprint = ReturnType<typeof fingerprint>
function overlap(a: Set<string>, b: Set<string>) {
  if (a.size > b.size) return overlap(b, a)
  if (!a.size) return 0
  let count = 0
  for (const part of a) if (b.has(part)) count++
  return count / a.size
}
function sameEvent(a: Fingerprint, b: Fingerprint) {
  if (a.item.url === b.item.url || a.item.title === b.item.title) return true
  const title = overlap(a.title, b.title)
  return title >= 0.57 || (title >= 0.32 && overlap(a.body, b.body) >= 0.24)
    || (a.body.size >= 16 && b.body.size >= 16 && overlap(a.body, b.body) >= 0.65)
}

// A new URL or a reworded headline alone is not an update. Require a later
// report with an explicitly revised figure in the headline.
function changed(row: Headline, old: Headline) {
  if (!row.published || !old.published || row.published <= old.published) return false
  const figure = /(?:升至|增至|降至|减至|达到|上调至|下调至)(\d+(?:\.\d+)?)(万人|人|亿元|元|%|例|架|辆)/
  const before = old.title.match(figure)
  const after = row.title.match(figure)
  return !!before && !!after && before[2] === after[2] && before[1] !== after[1]
}

export function brief(rows: Headline[], history: Edition[], now: number): Story[] {
  const current = history.find(e => e.slot === newsSlot(now))
  const prior = history.flatMap(entry => entry.stories.map(fingerprint))
  const groups: Fingerprint[][] = []
  for (const item of rows) {
    const key = fingerprint(item)
    const group = groups.find(matches => matches.some(other => sameEvent(other, key)))
    if (group) group.push(key)
    else groups.push([key])
  }
  const ranked = groups.flatMap(group => {
    const coverage = new Set(group.map(({ item }) => item.feed === 'world' ? 'china' : item.feed)).size
    const previous = prior.find(other => group.some(key => sameEvent(key, other)))
    const sorted = group.map(key => key.item).sort((a, b) => (b.published ?? 0) - (a.published ?? 0))
    const hot = sorted.find(item => item.feed === 'baidu')
    const row = previous ? sorted[0] : hot ?? sorted[0]
    if (previous && (current?.stories.some(old => old === previous.item) || !changed(row, previous.item))) return []
    // RSS positions indicate freshness, not views. Never invent a view count.
    const age = row.published ? (now - row.published) / hour : 0
    const score = (coverage - 1) * 50 + (hot ? 70 - hot.rank * 3 : 45 - row.rank * 3 - age)
    const story: Story = { ...row, coverage, update: !!previous, heat: score >= 66 ? 3 : score >= 39 ? 2 : 1 }
    return [{ story, score }]
  }).sort((a, b) => b.score - a.score)
  return [true, false].flatMap(local => {
    const existing = current?.stories.filter(row => domestic(row.feed) === local).length ?? 0
    return ranked.filter(r => domestic(r.story.feed) === local).slice(0, 5 - existing).map(r => r.story)
  })
}
