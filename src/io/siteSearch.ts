import { invoke } from './invoke'
import type { BrowserBounds } from './browser'

export type Site = 'x' | 'zhihu'
export type Source = { title: string; href: string; excerpt: string }

export function postLink(text: string) {
  if (!URL.canParse(text)) return
  const url = new URL(text)
  if (!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.origin) || url.username || url.password) return
  const match = /^\/(?:\w+|i\/web)\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname)
  if (match) return 'https://x.com/i/status/' + match[1]
}

export type RecentSearch = { site: Site; query: string }
const historyKey = 'onebox.sourceSearch.recent'
const historyLimit = 20

export function recentSearches(): RecentSearch[] {
  try {
    const entries = JSON.parse(localStorage.getItem(historyKey) ?? '[]')
    if (!Array.isArray(entries)) return []
    return entries.filter(entry => (entry?.site === 'x' || entry?.site === 'zhihu')
      && typeof entry.query === 'string' && entry.query.trim()).slice(0, historyLimit)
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
  post: (link: string) => invoke<Source>('public_x_post', { link }),
  start: (site: Site, query: string, login?: BrowserBounds) => invoke('site_search', { site, query, login }),
  frame: (bounds?: BrowserBounds) => invoke('site_search_frame', { bounds }),
  poll: () => invoke<string | null>('site_results'),
  advance: async () => {
    const raw = await invoke<string | null>('site_results', { advance: true })
    return !!(raw && JSON.parse(raw).moved)
  },
}

// Treat page output as untrusted text. Only canonical post, answer and article links
// may become links in a document. No HTML or tracking parameters are imported.
export function sources(site: Site, items: Source[]) {
  const unique = new Map<string, Source>()
  for (const item of items.slice(0, 40)) {
    if (typeof item?.href !== 'string' || !URL.canParse(item.href)) continue
    const url = new URL(item.href)
    const valid = site === 'x'
      ? url.origin === 'https://x.com' && /^\/\w+\/status\/\d+$/.test(url.pathname)
      : (url.origin === 'https://www.zhihu.com' && /^\/question\/\d+(\/answer\/\d+)?$/.test(url.pathname))
        || (url.origin === 'https://zhuanlan.zhihu.com' && /^\/p\/\d+$/.test(url.pathname))
    if (!valid) continue
    const href = url.origin + url.pathname
    const clean = (value: string) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
    const excerpt = clean(item.excerpt).slice(0, 1600)
    const title = clean(item.title).slice(0, 250)
    if (title || excerpt) unique.set(href, { href, title: title || url.hostname, excerpt })
  }
  return [...unique.values()]
}
