// The list of subscriptions as OPML, which other readers write and understand as well.
import { arrange, feedUrl, xAuthor, type Source } from './reader'

const escape = (text: string) => text.replace(/[&<>"]/g, sign => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[sign]!).replace(/[\p{Cc}]/gu, ' ')

export function toOpml(sources: readonly Source[], now: Date) {
  const rows = arrange(sources).map(({ name, url, site }) =>
    `    <outline type="rss" text="${escape(name)}" title="${escape(name)}" xmlUrl="${escape(url)}"${site ? ` htmlUrl="${escape(site)}"` : ''}/>`)
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">', `  <head><title>Onebox</title><dateCreated>${now.toUTCString()}</dateCreated></head>`,
    '  <body>', ...rows, '  </body>', '</opml>', ''].join('\n')
}

export type Listed = { url: string; title: string; site?: string }
/** The subscriptions in a file, in its order and each once. Nothing when it is no OPML. */
export function fromOpml(text: string): Listed[] | undefined {
  const page = new DOMParser().parseFromString(text, 'text/xml')
  if (page.querySelector('parsererror') || !page.querySelector('opml')) return
  const found = new Map<string, Listed>()
  for (const outline of page.querySelectorAll('outline')) {
    const address = outline.getAttribute('xmlUrl')?.trim()
    if (!address) continue
    const author = xAuthor(address)
    const url = author?.handle && !author.post ? 'https://x.com/' + author.handle : feedUrl(address)
    if (!url || found.has(url.toLowerCase())) continue
    const site = outline.getAttribute('htmlUrl')?.trim()
    found.set(url.toLowerCase(), { url, title: (outline.getAttribute('title') || outline.getAttribute('text') || '').trim().slice(0, 300), ...(site && /^https?:\/\/[^\s/]+/.test(site) && { site }) })
  }
  return [...found.values()]
}
