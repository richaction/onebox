import { t } from '../i18n'
import { searchOfficial } from './research'
import { collectSite, needsSignIn } from './researchSites'
import { postLink, sourceKey, siteSearch, type Site, type SearchItem } from './siteSearch'
import { mergeSource } from './sourceStore'
import type { SearchSnapshot } from './sourceSession'

type Platform = SearchItem['site']

// Each platform publishes independently. A slow or unavailable official lookup
// must never rewrite the query, delay community results or suppress a post.
export function researchResults(keyword: string, sites: Site[], publish: (state: SearchSnapshot) => void,
  previous: SearchItem[], save: (rows: SearchItem[]) => void,
  loadMore?: () => Promise<{ items: SearchItem[]; more: boolean }>) {
  const task = new AbortController()
  const { signal } = task
  const cached = new Map(previous.map(item => [sourceKey(item), item]))
  const fresh = new Map<string, SearchItem>()
  const pending = new Set<Platform>()
  const issues = new Map<Platform, SearchSnapshot['issues'][number]['kind']>()
  let loading = false
  const update = () => {
    if (signal.aborted) return
    const history = [...cached.values()].filter(item => !fresh.has(sourceKey(item)))
    publish({ rows: [...fresh.values(), ...history], cached: history.length,
      issues: [...issues].map(([site, kind]) => ({ site, kind })), busy: pending.size > 0 || loading,
      more: !!loadMore, moreCached: !!loadMore })
  }
  const add = (rows: SearchItem[]) => {
    if (signal.aborted) return
    const batch = rows.map(row => {
      const id = sourceKey(row)
      const item = mergeSource(fresh.get(id) ?? cached.get(id), row)
      fresh.set(id, item)
      return item
    })
    save(batch)
    update()
  }
  const run = async (site: Platform, check: boolean) => {
    if (signal.aborted || pending.has(site)) return
    pending.add(site)
    issues.delete(site)
    update()
    try {
      if (site === 'official') {
        const official = new AbortController()
        const abort = () => official.abort()
        signal.addEventListener('abort', abort, { once: true })
        const timeout = setTimeout(abort, 120000)
        try {
          await searchOfficial(keyword, official.signal, page => {
            if (!page.url || official.signal.aborted) return
            const x = postLink(page.url)
            const media = page.media?.map((m, index) => m.kind === 'image'
              ? { kind: 'image' as const, url: m.url, title: m.title, animated: m.animated }
              : { kind: 'video' as const, index: x ? Number(m.url.split('/').pop()) || index + 1 : index + 1,
                title: m.title, poster: m.poster, animated: m.animated, page: x ? undefined : m.url })
            const href = x ? page.url.split(/[?#]/)[0].replace(/\/(?:photo|video)\/\d+\/?$/, '') : page.url
            add([{ site: x ? 'x' : site, keyword, href, title: page.title, excerpt: page.text,
              publishedAt: page.publishedAt, media }])
          })
        } finally {
          clearTimeout(timeout)
          signal.removeEventListener('abort', abort)
        }
      } else if (check && await needsSignIn(site, signal)) {
        issues.set(site, 'login')
      } else {
        const { coverage } = await collectSite(site, [keyword], new Set(), async () => false, signal, () => {},
          rows => add(rows.map(row => ({ ...row, site, keyword }))))
        if (coverage.issue && coverage.issue !== 'unsupported') issues.set(site, coverage.issue)
      }
    } catch (error) {
      issues.set(site, error instanceof Error && error.message === t('Sign in to ChatGPT first.') ? 'account' : 'error')
    }
    finally {
      pending.delete(site)
      update()
    }
  }
  return {
    start() {
      void run('official', false)
      for (const site of sites) void run(site, true)
    },
    next() {
      if (!loadMore || loading || signal.aborted) return
      loading = true
      void loadMore().then(batch => {
        for (const row of batch.items) cached.set(sourceKey(row), row)
        if (!batch.more) loadMore = undefined
      }).finally(() => { loading = false; update() })
    },
    retry: (site: Platform) => { void run(site, false) },
    close() {
      task.abort()
      return siteSearch.frame().catch(() => {})
    },
  }
}
