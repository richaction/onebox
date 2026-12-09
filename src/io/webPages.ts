import { invoke, isTauri } from '@tauri-apps/api/core'

/** A page Onebox read over the user's own network, attached to an AI request as reference text. */
export type WebPage = { url: string; title: string; text: string }

const MAX_PAGES = 3
const WAIT_MS = 10_000
const link = /https?:\/\/[^\s<>"'`\])}，。；、！？]+/giu

/** Up to three distinct web links in the order they appear, without trailing punctuation. */
export function linksIn(texts: readonly string[]) {
  const found: string[] = []
  for (const text of texts) {
    for (const match of text.matchAll(link)) {
      const href = match[0].replace(/[.,;:!?)]+$/u, '')
      if (!URL.canParse(href)) continue
      const url = new URL(href)
      url.hash = ''
      if (!found.includes(url.href)) found.push(url.href)
      if (found.length === MAX_PAGES) return found
    }
  }
  return found
}

/**
 * Reads the pages linked from a request and its references. The AI may browse on its own, but
 * some sites refuse its hosted browser, so these are its fallback. Pages that fail or take too
 * long are left out; this never holds a request back for more than ten seconds.
 */
export async function readLinkedPages(texts: readonly string[], reader?: (href: string) => Promise<WebPage>) {
  const links = linksIn(texts)
  const read = reader ?? (isTauri() ? (href: string) => invoke<WebPage>('web_page_text', { href }) : undefined)
  if (!links.length || !read) return []
  const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, WAIT_MS))
  const pages = await Promise.all(links.map((href) => Promise.race([read(href).catch(() => undefined), timeout])))
  return pages.filter((page): page is WebPage => !!page)
}
