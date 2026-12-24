import type { AiSession } from './aiSession'
import { t } from '../i18n'
import { needsSearchPlan, planSearch } from './searchQueries'
import { searchOfficial } from './research'
import { collectSite, itemKey, needsSignIn } from './researchSites'
import { postLink, sourceKey, siteSearch, type Site, type SearchItem } from './siteSearch'
import { mergeSource } from './sourceStore'
import type { SearchSnapshot } from './sourceSession'

type Platform = SearchItem['site']

// Each selected platform publishes independently. Official lookup is only a
// fallback on desktops without native X and Zhihu search.
export function researchResults(keyword: string, sites: Site[], publish: (state: SearchSnapshot) => void,
  previous: SearchItem[], save: (rows: SearchItem[]) => void,
  loadMore?: () => Promise<{ items: SearchItem[]; more: boolean }>, dismissed: ReadonlySet<string> = new Set(),
  // A phrase for the meaning the reader chose. The bare keyword only fills up what it leaves.
  focus?: string, session?: AiSession) {
  const task = new AbortController()
  const { signal } = task
  const cached = new Map(previous.map(item => [sourceKey(item), item]))
  const excluded = new Set([...cached.keys(), ...dismissed].map(itemKey))
  const fresh = new Map<string, SearchItem>()
  const pending = new Set<Platform>()
  const issues = new Map<Platform, SearchSnapshot['issues'][number]['kind']>()
  let loading = false
  let plan: SearchSnapshot['plan']
  let planning: Promise<void> | undefined
  const update = () => {
    if (signal.aborted) return
    const history = [...cached.values()].filter(item => !fresh.has(sourceKey(item)))
    publish({ plan, rows: [...fresh.values(), ...history],
      issues: [...issues].map(([site, kind]) => ({ site, kind })), busy: pending.size > 0 || loading,
      more: !!loadMore, moreCached: !!loadMore })
  }
  const add = (rows: SearchItem[]) => {
    if (signal.aborted) return
    const batch: SearchItem[] = []
    for (const row of rows) {
      const id = sourceKey(row)
      if (excluded.has(itemKey(id)) || dismissed.has(id)) continue
      const item = mergeSource(fresh.get(id), row)
      fresh.set(id, item)
      batch.push(item)
    }
    if (!batch.length) return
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
      } else {
        // Share one interpretation and check both site sessions while it runs.
        const [login] = await Promise.all([check && needsSignIn(site, signal), planning])
        signal.throwIfAborted()
        if (login) {
          issues.set(site, 'login')
          return
        }
        const queries = focus ? [focus, keyword] : plan && plan !== 'pending' ? plan[site] : [keyword]
        const { coverage } = await collectSite(site, queries, excluded, async () => false, signal, () => {},
          (rows, query) => add(rows.map(row => ({ ...row, site, keyword, ...(query !== keyword && { matchedQuery: query }) }))))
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
      if (!sites.length) void run('official', false)
      else if (!planning && !focus && needsSearchPlan(keyword)) {
        plan = 'pending'
        planning = planSearch(keyword, signal, session).then(result => { plan = result; update() })
      }
      for (const site of sites) void run(site, true)
    },
    next() {
      if (!loadMore || loading || signal.aborted) return
      loading = true
      void loadMore().then(batch => {
        for (const row of batch.items) {
          cached.set(sourceKey(row), row)
          excluded.add(itemKey(row.href))
        }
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
