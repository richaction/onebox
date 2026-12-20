import { invoke } from './invoke'
import type { BrowserBounds } from './browser'

export const SITES = ['x', 'zhihu'] as const
export type Site = typeof SITES[number]
export type Source = { title: string; href: string; excerpt: string; truncated?: boolean }
export type SearchItem = Source & { site: Site; keyword: string }

export function postLink(text: string) {
  if (!URL.canParse(text)) return
  const url = new URL(text)
  if (!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.origin) || url.username || url.password) return
  const match = /^\/(?:\w+|i\/web)\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname)
  if (match) return 'https://x.com/i/status/' + match[1]
}

export type RecentSearch = { sites: Site[]; query: string }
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
      return sites.length && typeof entry.query === 'string' && entry.query.trim()
        ? [{ sites, query: entry.query }] : []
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
  post: (link: string) => invoke<Source>('public_x_post', { link }),
  start: (site: Site, query: string, login?: BrowserBounds) => invoke('site_search', { site, query, login }),
  detail: (href: string) => invoke<string | null>('site_detail', { href }),
  frame: (bounds?: BrowserBounds, site?: Site | 'login') => invoke('site_search_frame', { bounds, site }),
  poll: (site: Site | 'login') => invoke<string | null>('site_results', { site }),
  advance: async (site: Site) => {
    const raw = await invoke<string | null>('site_results', { site, advance: true })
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
    const raw = typeof item.excerpt === 'string' ? item.excerpt.replace(/\r\n?/g, '\n').trim() : ''
    const excerpt = raw.replace(/\s*(?:显示更多|展开阅读全文|阅读全文|Show more|Read more)\s*$/i, '').trim().slice(0, 250000)
    const truncated = item.truncated === true || excerpt !== raw
    const title = clean(item.title).slice(0, 250)
    if (title || excerpt) unique.set(href, { href, title: title || url.hostname, excerpt, ...(truncated ? { truncated: true } : {}) })
  }
  return [...unique.values()]
}
