import { mergeSource } from './sourceStore'
import { hasMoreMedia, postLink, siteSearch, sourceKey, sources, type SearchItem, type Site, type Source } from './siteSearch'

export const PAGE_SIZE = 20
export type Issue = 'timeout' | 'error' | 'login' | 'account'
export type SearchSnapshot = {
  rows: SearchItem[]
  busy: boolean
  plan?: 'pending' | import('./searchQueries').SearchPlan
  more: boolean
  moreCached?: boolean
  issues: { site: SearchItem['site']; kind: Issue }[]
}

type Stream = {
  site: Site
  queue: SearchItem[]
  started: boolean
  done: boolean
  loading: boolean
  stalled: number
  issue?: Issue
}

// Streams have separate cursors and deadlines. Published rows never move, even
// if a second platform finishes signing in after a page has been displayed.
export function sourceSession(keyword: string, sites: Site[], publish: (state: SearchSnapshot) => void,
  previous: SearchItem[] = [], save?: (items: SearchItem[]) => void,
  loadMore?: () => Promise<{ items: SearchItem[]; more: boolean }>) {
  const cached = new Map(previous.map(item => [sourceKey(item), item]))
  let loadingCache = false
  const link = postLink(keyword)
  const streams: Stream[] = sites.map(site => ({ site, queue: [], started: false, done: false, loading: false, stalled: 0 }))
  const seen = new Map<string, SearchItem>()
  const rows: SearchItem[] = []
  let goal = PAGE_SIZE
  let closed = false

  const count = (s: Stream) => rows.slice(goal - PAGE_SIZE).filter(r => r.site === s.site).length

  function update() {
    if (closed) return
    const available = streams.filter(s => s.queue.length || (!s.done && !s.issue))
    // Reserve a fair share for slower sources, then fill any unused slots.
    const quota = Math.ceil(PAGE_SIZE / Math.max(1, available.length))
    for (const s of available) {
      const take = Math.min(goal - rows.length, Math.max(0, quota - count(s)))
      rows.push(...s.queue.splice(0, take))
    }
    if (available.every(s => s.done || s.queue.length || count(s) >= quota)) {
      for (const s of available) rows.push(...s.queue.splice(0, goal - rows.length))
    }
    const needed = available.filter(s => !s.done && rows.length < goal &&
      count(s) < quota)
    for (const s of needed) if (!s.loading) void pull(s, quota)
    const shown = new Set(rows.map(sourceKey))
    const history = [...cached.values()].filter(item => !shown.has(sourceKey(item)))
    if (loadMore && !loadingCache && rows.length + history.length <= goal) {
      loadingCache = true
      void loadMore().then(batch => {
        for (const item of batch.items) cached.set(sourceKey(item), item)
        if (!batch.more) loadMore = undefined
      }).catch(() => { loadMore = undefined }).finally(() => {
        loadingCache = false
        update()
      })
    }
    publish({
      rows: rows.concat(history), moreCached: !!loadMore,
      busy: loadingCache || streams.some(s => s.loading),
      more: !!loadMore || available.some(s => s.queue.length || !s.done),
      issues: streams.flatMap(s => s.issue ? [{ site: s.site, kind: s.issue }] : []),
    })
  }

  function collect(s: Stream, items: Source[]) {
    const batch: SearchItem[] = []
    for (const item of sources(s.site, items)) {
      const key = sourceKey(item)
      // Lazy media can appear after the text on a later poll of the same card.
      const earlier = seen.get(key)
      if (earlier && !hasMoreMedia(earlier, item)
        && !(earlier.truncated && !item.truncated) && earlier.excerpt.length >= item.excerpt.length) continue
      const row = mergeSource(earlier ?? cached.get(key), {
        ...item, site: s.site, keyword: link ? 'X ' + link.split('/').pop() : keyword,
      })
      seen.set(key, row)
      batch.push(row)
      if (earlier) {
        const list = s.queue.includes(earlier) ? s.queue : rows
        list[list.indexOf(earlier)] = row
      } else s.queue.push(row)
    }
    if (batch.length) save?.(batch)
  }

  async function pull(s: Stream, quota: number) {
    s.loading = true
    let expired = false
    const deadline = setTimeout(() => {
      if (closed) return
      expired = true
      void siteSearch.frame(undefined, s.site).catch(() => {})
      s.issue = 'timeout'
      s.loading = false
      update()
    }, 18000)
    try {
      if (link) {
        const post = await siteSearch.post(link)
        if (closed || expired) return
        collect(s, [post])
        s.done = true
        if (!s.queue.length) s.issue = 'error'
        return
      }
      if (!s.started) {
        await siteSearch.start(s.site, keyword, undefined)
        if (closed || expired) return
        s.started = true
      }
      while (!closed && !expired) {
        const raw = await siteSearch.poll(s.site)
        if (closed || expired) return
        const result = raw && JSON.parse(raw)
        if (result?.status === 'login' || result?.status === 'error') {
          s.issue = result.status
          return
        }
        if (result?.status === 'empty') { s.done = true; return }
        if (result?.status === 'ready') {
          const before = seen.size
          collect(s, result.items)
          if (!result.paged) s.done = true
          update()
          if (s.done || rows.length >= goal || count(s) >= quota) return
          const moved = await siteSearch.advance(s.site)
          if (closed || expired) return
          s.stalled = moved || seen.size > before ? 0 : s.stalled + 1
          if (s.stalled >= 8) { s.done = true; return }
        }
        await new Promise(resolve => setTimeout(resolve, 450))
      }
    } catch {
      if (!expired) s.issue = 'error'
    } finally {
      clearTimeout(deadline)
      if (!closed && !expired) {
        s.loading = false
        if (s.done || s.issue) void siteSearch.frame(undefined, s.site).catch(() => {})
        update()
      }
    }
  }

  return {
    start: update,
    next(page = goal / PAGE_SIZE) {
      goal = Math.max(goal, (page + 1) * PAGE_SIZE)
      update()
    },
    retry(site: SearchItem['site']) {
      const s = streams.find(stream => stream.site === site)
      if (!s || s.loading) return
      Object.assign(s, { issue: undefined, started: false, done: false, stalled: 0 })
      if (rows.length >= goal) goal += PAGE_SIZE
      update()
    },
    close() {
      closed = true
      return streams.length ? siteSearch.frame().catch(() => {}) : Promise.resolve()
    },
  }
}
