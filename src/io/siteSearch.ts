import { invoke } from './invoke'
import type { BrowserBounds } from './browser'

export const SITES = ['x', 'zhihu'] as const
export type Site = typeof SITES[number]
export type SourceMedia = { title?: string; animated?: boolean } & ({ kind: 'image'; url: string } | { kind: 'video'; index: number; poster?: string; stream?: string; page?: string })
export type Source = { title: string; href: string; excerpt: string; publishedAt?: string; truncated?: boolean; media?: SourceMedia[]; missingMedia?: boolean; translation?: string; translationEngine?: 'hymt' | 'gpt' }
export type SearchItem = Source & { site: Site | 'official'; keyword: string; matchedQuery?: string }

export function sourceByline(item: SearchItem) {
  const account = item.site === 'x' ? /^https:\/\/x\.com\/(\w+)\/status\//.exec(item.href)?.[1] : undefined
  const name = account && account !== 'i' ? '@' + account : item.title
  const timestamp = publicationTime(item)
  const local = timestamp && new Date(timestamp)
  const date = local && [local.getFullYear(), local.getMonth() + 1, local.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  return { name, timestamp, date }
}

export function postLink(text: string) {
  if (!URL.canParse(text)) return
  const url = new URL(text)
  if (!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.origin) || url.username || url.password) return
  const match = /^\/(?:\w+|i\/web)\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname)
  if (match) return 'https://x.com/i/status/' + match[1]
}

// X post IDs encode publication time, including older cached rows with no <time>.
// https://github.com/twitter-archive/snowflake/blob/snowflake-2010/src/main/scala/com/twitter/service/snowflake/IdWorker.scala
export function publicationTime(item: Pick<Source, 'href' | 'publishedAt'>) {
  if (typeof item.publishedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(item.publishedAt)) {
    const time = Date.parse(item.publishedAt)
    if (Number.isFinite(time)) return new Date(time).toISOString()
  }
  const id = postLink(item.href)?.split('/').pop()
  if (id && /^[1-9]\d{14,18}$/.test(id) && BigInt(id) < 1n << 63n) {
    return new Date(Number(BigInt(id) >> 22n) + 1288834974657).toISOString()
  }
}

export type RecentSearch = { sites: Site[]; query: string; official?: boolean; resume?: boolean }
const historyKey = 'onebox.sourceSearch.recent'
const selectionKey = 'onebox.sourceSearch.sites'
const historyLimit = 20

function validSites(value: unknown) {
  return SITES.filter(site => Array.isArray(value) && value.includes(site))
}

export function preferredSites(): Site[] {
  try {
    const sites = validSites(JSON.parse(localStorage.getItem(selectionKey) ?? '[]'))
    if (sites.length) return sites
  } catch { /* Start with X when local storage is unavailable. */ }
  return ['x']
}

export function rememberSites(sites: Site[]) {
  try { localStorage.setItem(selectionKey, JSON.stringify(sites)) } catch { /* Session only. */ }
}

export function recentSearches(): RecentSearch[] {
  try {
    const entries = JSON.parse(localStorage.getItem(historyKey) ?? '[]')
    if (!Array.isArray(entries)) return []
    return entries.flatMap(entry => {
      const sites = validSites(entry?.sites ?? [entry?.site])
      return (sites.length || entry?.official === true) && typeof entry.query === 'string' && entry.query.trim()
        ? [{ sites, query: entry.query, ...(entry.official === true && { official: true }),
          ...(entry.resume === true && { resume: true }) }] : []
    }).slice(0, historyLimit)
  } catch { return [] }
}

export function saveSearches(entries: RecentSearch[]) {
  const recent = entries.slice(0, historyLimit)
  try {
    if (recent.length) localStorage.setItem(historyKey, JSON.stringify(recent))
    else localStorage.removeItem(historyKey)
  } catch { /* Keep the current session usable when storage is unavailable. */ }
  return recent
}

export const siteSearch = {
  check: (site: Site) => invoke('site_search', { site, query: '', check: true }),
  post: (link: string) => invoke<Source>('public_x_post', { link }),
  start: (site: Site, query: string, login?: BrowserBounds) => invoke('site_search', { site, query, login }),
  question: (question: string) => invoke('site_search', { site: 'zhihu', query: '', question }),
  detail: async (href: string): Promise<Pick<Source, 'excerpt' | 'media' | 'publishedAt'> | null> => {
    const raw = await invoke<string | null>('site_detail', { href })
    const data = raw ? JSON.parse(raw) : null
    if (data?.status === 'login') throw new Error('site-login')
    if (data?.status === 'paid') throw new Error('site-paid')
    return data
  },
  stream: (link: string) => invoke<{ urls: string[]; still?: string }>('x_playback', { link }),
  frame: (bounds?: BrowserBounds, site?: Site | 'login') => invoke('site_search_frame', { bounds, site }),
  poll: (site: Site | 'login', keyword?: string) => invoke<string | null>('site_results', { site, keyword }),
  advance: async (site: Site) => {
    const raw = await invoke<string | null>('site_results', { site, advance: true })
    return !!(raw && JSON.parse(raw).moved)
  },
}

export const sourceKey = (item: Source) => postLink(item.href) ?? item.href

// Never load arbitrary URLs, cookies embedded in URLs, or page-local blob URLs.
export function mediaUrl(site: Site, value: unknown, video = false) {
  if (typeof value !== 'string' || value.length > 4096 || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return
  if (site === 'x') {
    if (url.hostname !== (video ? 'video.twimg.com' : 'pbs.twimg.com')) return
    if (!video && !/^\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|card_img)\//.test(url.pathname)) return
  } else if (!url.hostname.endsWith('.zhimg.com') && !(video && url.hostname.endsWith('.zhihu.com'))) return
  return url.href
}

// Presentation is independent of the transport. Old X rows often have only
// a poster. A plain WebP or MP4 extension alone says nothing about animation.
export function isAnimation(media: SourceMedia) {
  if (media.animated === true) return true
  if (media.kind === 'image') return /(?:\.gif(?:\.webp)?|[?&]format=gif)(?:[?&#]|$)/i.test(media.url)
  return !!(media.poster?.startsWith('https://pbs.twimg.com/tweet_video_thumb/') ||
    media.stream?.startsWith('https://video.twimg.com/tweet_video/') ||
    media.page?.toLowerCase().endsWith('.gif.mp4'))
}

// The poster or GIF marker sometimes arrives on a later poll of the same card.
export function hasMoreMedia(previous: Source, next: Source) {
  const before = previous.media ?? []
  const after = next.media ?? []
  return after.length > before.length || (after.length === before.length &&
    after.some((media, i) => isAnimation(media) && !isAnimation(before[i])))
}

export function sourceMedia(site: Site, values: unknown): SourceMedia[] {
  if (!Array.isArray(values)) return []
  const result: SourceMedia[] = []
  const seen = new Set<string>()
  for (const media of values.slice(0, 20)) {
    const title = typeof media?.title === 'string' ? media.title.trim().slice(0, 120) : ''
    const caption = title && !/^(image|photo|video|图片|图像|视频)$|https?:\/\//i.test(title) ? { title } : {}
    const motion = media?.animated === true ? { animated: true } : {}
    if (media?.kind === 'image') {
      const url = mediaUrl(site, media.url)
      if (url && !seen.has(url)) {
        seen.add(url)
        result.push({ kind: 'image', url, ...caption, ...motion })
      }
    } else if (media?.kind === 'video') {
      const index = media.index
      if (!Number.isInteger(index) || index < 1 || index > 20 || seen.has(String(index))) continue
      seen.add(String(index))
      result.push({ kind: 'video', index, poster: mediaUrl(site, media.poster), stream: mediaUrl(site, media.stream, true), ...caption, ...motion })
    }
  }
  return result
}

export function videoLink(item: Source, video: Extract<SourceMedia, { kind: 'video' }>) {
  return item.href + '/video/' + video.index
}

type SourceVideo = Extract<SourceMedia, { kind: 'video' }>

// Embeds link to a watch page rather than a downloadable media file.
export function videoWatchPage(media: SourceVideo) {
  return media.page && !/\.(mp4|webm|mov)$/i.test(media.page) ? media.page : undefined
}

// Only resolve signed CDN addresses on demand. Keep them out of the search store.
export async function sourcePlayback(item: SearchItem, media: SourceVideo): Promise<{ urls: string[]; still?: string }> {
  if (item.site === 'x') {
    const result = await siteSearch.stream(videoLink(item, media)).catch(() => undefined)
    const urls = [...(result?.urls ?? []), media.stream].map(url => mediaUrl('x', url, true))
      .filter((url): url is string => !!url)
    return { urls: [...new Set(urls)], still: mediaUrl('x', result?.still) }
  }
  if (item.site === 'official') return { urls: media.page ? [media.page] : [] }
  if (media.stream) return { urls: [media.stream] }
  const result = await siteSearch.detail(item.href)
  const fresh = sourceMedia(item.site, result?.media).find(m => m.kind === 'video' && m.index === media.index)
  return { urls: fresh?.kind === 'video' && fresh.stream ? [fresh.stream] : [] }
}

export async function resolveSourceVideo(item: SearchItem, media: SourceVideo): Promise<string | undefined> {
  return (await sourcePlayback(item, media)).urls[0]
}

// Treat page output as untrusted text. Only canonical post, answer and article links
// may become links in a document. No HTML or tracking parameters are imported.
export function sources(site: Site, items: Source[]) {
  const unique = new Map<string, Source>()
  for (const item of items.slice(0, 120)) {
    if (typeof item?.href !== 'string' || !URL.canParse(item.href)) continue
    const url = new URL(item.href)
    const valid = site === 'x'
      ? url.origin === 'https://x.com' && /^\/\w+\/status\/\d+$/.test(url.pathname)
      : (url.origin === 'https://www.zhihu.com' && /^\/(?:question\/\d+(?:\/answer\/\d+)?|zvideo\/\d+)$/.test(url.pathname))
        || (url.origin === 'https://zhuanlan.zhihu.com' && /^\/p\/\d+$/.test(url.pathname))
    if (!valid) continue
    const href = url.origin + url.pathname
    const clean = (value: string) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
    const raw = typeof item.excerpt === 'string' ? item.excerpt.replace(/\r\n?/g, '\n').trim() : ''
    const excerpt = raw.replace(/\s*(?:显示更多|展开阅读全文|阅读全文|Show more|Read more)\s*$/i, '').trim().slice(0, 250000)
    const truncated = item.truncated === true || excerpt !== raw
    const publishedAt = publicationTime(item)
    const title = clean(item.title).slice(0, 250)
    const media = sourceMedia(site, item.media)
    const missing = site === 'x' && !media.length && (item.missingMedia === true || (Array.isArray(item.media) && item.media.length))
    if (title || excerpt || media.length) unique.set(href, {
      ...(publishedAt ? { publishedAt } : {}),
      ...(missing ? { missingMedia: true } : {}),
      href, title: title || url.hostname, excerpt, ...(truncated ? { truncated: true } : {}), ...(media.length ? { media } : {}),
    })
  }
  return [...unique.values()]
}
