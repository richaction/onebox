import { t } from '../i18n'
import type { Coverage, Passage, ResearchMedia } from '../core/research'
import { hasMoreMedia, isAnimation, postLink, siteSearch, sourceMedia, sources, videoLink, type Site, type Source } from './siteSearch'

export const SITE_LIMIT = 50
const idleLimit = 18000
const siteTimeout = Symbol('site timeout')

// Check the deadline during native calls too. A stalled WebKit callback must
// not hold up the other platform or discard evidence already collected.
async function waitForSite<T>(request: Promise<T>, signal: AbortSignal, until: number) {
  const limit = Promise.withResolvers<never>()
  const abort = () => limit.reject(signal.reason)
  const timer = setTimeout(() => limit.reject(siteTimeout), Math.max(0, until - Date.now()))
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([request, limit.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

export type Connect = (site: Site, query: string, signal: AbortSignal) => Promise<boolean>
const labels: Record<Site, string> = { x: 'X', zhihu: t('Zhihu') }
export const siteName = (site: Site) => labels[site]
export function itemKey(href: string) {
  const answer = /^https:\/\/www\.zhihu\.com\/question\/\d+\/answer\/(\d+)$/.exec(href)
  return answer ? 'zhihu:answer:' + answer[1] : postLink(href) ?? href
}

export function postMedia(site: Site, row: Source, href = row.href) {
  const media: ResearchMedia[] = []
  for (const item of sourceMedia(site, row.media)) {
    if (item.kind === 'image') media.push(item)
    else media.push({ kind: 'video', url: site === 'x' ? videoLink({ ...row, href }, item) : href, poster: item.poster,
      ...(isAnimation(item) && { animated: true }), ...(item.title && { title: item.title }) })
  }
  return media.length ? media.slice(0, 4) : undefined
}

// Only a positive login signal warrants a prompt. Inconclusive checks fall
// through to the usual login detection on the actual search page.
export async function needsSignIn(site: Site, signal: AbortSignal) {
  const until = Date.now() + 6000
  try {
    signal.throwIfAborted()
    await waitForSite(siteSearch.check(site), signal, until)
    while (Date.now() < until) {
      signal.throwIfAborted()
      const raw = await waitForSite(siteSearch.poll(site), signal, until)
      if (raw) return JSON.parse(raw).status === 'login'
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  } catch {
    signal.throwIfAborted()
  } finally {
    void siteSearch.frame(undefined, site).catch(() => {})
  }
  return false
}

// A question is a route to answers, not a sample. Keep result and question
// pages in one per-site ledger so that overlapping feeds cannot inflate counts.
export async function collectSite(site: Site, queries: string[], excluded: Set<string>, connect: Connect,
  signal: AbortSignal, status: (message: string) => void, publish?: (items: Source[], query: string) => void) {
  const rows = new Map<string, Source>()
  const bodies = new Set<string>()
  const topics = new Set<string>()
  const opened = new Set<string>()
  const coverage: Coverage = { site, queries: [], count: 0, partial: 0 }
  let deadline = Date.now() + 120000
  let prompted = false
  const duplicateKeys = new Set<string>()
  const full = () => rows.size >= SITE_LIMIT
  const progress = () => status(t('Searching {0} · {1} results', siteName(site), rows.size))
  const collect = (items: Source[], query: string, question?: string) => {
    const changes: Source[] = []
    for (const item of sources(site, items)) {
      const key = itemKey(item.href)
      // A known answer alone should not cause its question to be re-opened.
      // An explicit question hit or a new answer can still lead to new replies.
      if (excluded.has(key)) { duplicateKeys.add(key); continue }
      if (site === 'zhihu') {
        const match = item.href.match(/\/question\/(\d+)(?:\/answer\/(\d+))?$/)
        if (question && match?.[1] !== question) continue
        if (match) topics.add(match[1])
        if (!match?.[2] && !item.href.startsWith('https://zhuanlan.zhihu.com/p/') && !(publish && item.href.includes('/zvideo/'))) continue
      }
      if (!item.excerpt && !(publish && (item.media?.length || item.missingMedia || item.title))) continue
      const old = rows.get(key)
      // A video can finish loading after its post text has already appeared.
      if (publish && old && hasMoreMedia(old, item)) {
        const updated = { ...(item.excerpt.length >= old.excerpt.length ? item : old), media: item.media, missingMedia: false }
        rows.set(key, updated)
        changes.push(updated)
        continue
      }
      if (old && !((old.truncated && !item.truncated) ||
        (old.truncated === item.truncated && old.excerpt.length < item.excerpt.length))) continue
      if (!old && full()) continue
      // Truncated previews may share an opening yet reach different conclusions.
      const body = item.excerpt.replace(/\s+/gu, ' ')
      if (!publish && !item.truncated && bodies.has(body)) { duplicateKeys.add(key); continue }
      if (old && !old.truncated) bodies.delete(old.excerpt.replace(/\s+/gu, ' '))
      if (!item.truncated) bodies.add(body)
      if (publish && old?.media?.length && !item.media?.length) item.media = old.media
      rows.set(key, item)
      changes.push(item)
    }
    if (changes.length) publish?.(changes, query)
    progress()
  }
  const scan = async (query: string, question?: string) => {
    let lastUpdate = Date.now()
    const wait = <T>(request: Promise<T>) => waitForSite(request, signal, Math.min(deadline, lastUpdate + idleLimit))
    const start = () => wait(question ? siteSearch.question(question) : siteSearch.start(site, query, undefined))
    signal.throwIfAborted()
    await start()
    let stalled = 0
    while (!full()) {
      signal.throwIfAborted()
      if (Date.now() - lastUpdate >= idleLimit && question && Date.now() < deadline) return
      if (Date.now() >= deadline || Date.now() - lastUpdate >= idleLimit) {
        coverage.issue = 'timeout'
        return
      }
      const raw = await wait(siteSearch.poll(site, publish ? query : undefined))
      signal.throwIfAborted()
      const result = raw && JSON.parse(raw)
      if (result?.status === 'login') {
        const paused = Date.now()
        if (site === 'x' || prompted || !await connect(site, query, signal)) { coverage.issue = 'login'; return }
        prompted = true
        signal.throwIfAborted()
        deadline += Date.now() - paused
        lastUpdate = Date.now()
        await start()
        continue
      }
      if (result?.status === 'empty') return
      if (result?.status === 'error') { coverage.issue = 'error'; return }
      if (result?.status === 'ready') {
        const before = rows.size + topics.size
        collect(result.items, query, question)
        if (full() || !result.paged) return
        // A moving scroll bar alone is not progress.
        if (rows.size + topics.size > before) {
          lastUpdate = Date.now()
          stalled = 0
        } else if (++stalled >= 3) return
        await wait(siteSearch.advance(site))
      }
      await new Promise(resolve => setTimeout(resolve, 450))
    }
  }

  progress()
  try {
    for (const query of queries) {
      if (full() || coverage.issue) break
      coverage.queries.push(query)
      await scan(query)
      for (const id of topics) {
        if (full() || coverage.issue) break
        if (opened.has(id)) continue
        opened.add(id)
        await scan(query, id)
      }
    }
  } catch (reason) {
    signal.throwIfAborted()
    coverage.issue = reason === siteTimeout ? 'timeout' : 'error'
  } finally {
    void siteSearch.frame(undefined, site).catch(() => {})
  }
  signal.throwIfAborted()
  // Search opens originals on demand, without blocking the list on detail reads.
  if (publish) {
    coverage.count = rows.size
    coverage.partial = [...rows.values()].filter(row => row.truncated).length
    return { passages: [], coverage, duplicates: duplicateKeys.size }
  }
  // Prefer the full post/answer to a truncated card. The site detail reader
  // is serial and bound to this browser session. Keep partial text labelled
  // when the site cannot serve the original within the reading budget.
  const clipped = [...rows.values()].filter(row => row.truncated)
  const readUntil = Date.now() + 90000
  for (const [index, row] of clipped.entries()) {
    signal.throwIfAborted()
    if (Date.now() >= readUntil) break
    status(t('Reading {0} originals · {1}/{2}', siteName(site), index + 1, clipped.length))
    const fullText = await waitForSite(siteSearch.detail(row.href), signal, Math.min(readUntil, Date.now() + idleLimit))
      .catch(reason => {
        if (reason === siteTimeout) coverage.issue ??= 'timeout'
        return null
      })
    signal.throwIfAborted()
    if (fullText?.media?.length) row.media = fullText.media
    if (fullText?.excerpt?.trim() && fullText.excerpt.length >= row.excerpt.replace(/(?:…|\.{3})$/, '').length) {
      row.excerpt = fullText.excerpt
      row.publishedAt = fullText.publishedAt ?? row.publishedAt
      row.truncated = false
    }
  }
  const passages: Passage[] = []
  for (const row of rows.values()) {
    const partial = !!row.truncated
    if (partial) coverage.partial++
    passages.push({ media: postMedia(site, row), url: row.href, title: row.title, text: row.excerpt, partial, publishedAt: row.publishedAt, origin: site })
  }
  coverage.count = passages.length
  return { passages, coverage, duplicates: duplicateKeys.size }
}
