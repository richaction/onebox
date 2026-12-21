import { t } from '../i18n'
import { checkedDraft, checkedGroups, distinctPassages, limitPassage, publicLink, type Coverage, type Draft, type Group, type Passage, type Report } from '../core/research'
import { invoke } from './invoke'
import { ai } from './ai'
import { collectSite, itemKey, needsSignIn, siteName, type Connect } from './researchSites'
import { postLink, siteSearch, SITES, type Site } from './siteSearch'
import { preferredModel, structuredTurn } from './structuredTurn'

export const researchPages = {
  read: (url: string) => invoke<Passage & { links?: string[] }>('research_page', { url }),
}

export type Request = {
  question: string
  earlier: Report[]
  account: string
  connect?: Connect
}

export async function research(request: Request, signal: AbortSignal, status: (message: string) => void): Promise<Report> {
  const { question, earlier } = request
  const skipped = new Set<Site>()
  if (request.connect) {
    status(t('Checking X and Zhihu sign-in…'))
    const required = await Promise.all(SITES.map(site => needsSignIn(site, signal)))
    for (const [index, site] of SITES.entries()) {
      signal.throwIfAborted()
      if (!required[index]) continue
      status(t('Waiting for {0} sign-in…', siteName(site)))
      if (!await request.connect(site, '', signal)) skipped.add(site)
    }
    signal.throwIfAborted()
    status(t('Preparing research…'))
  }
  const model = await preferredModel()
  const checkAccount = async () => {
    signal.throwIfAborted()
    if ((await ai.account())?.email !== request.account) throw new Error(t('Sign in to ChatGPT first.'))
    signal.throwIfAborted()
  }
  const turn = async <T,>(purpose: 'discover' | 'extract' | 'research' | 'review', payload: object) => {
    await checkAccount()
    const response = await structuredTurn<T>(purpose, JSON.stringify(payload), model, signal)
    signal.throwIfAborted()
    return response
  }
  const questions = [...earlier.map(version => version.question), question]
  const previous = earlier.at(-1)
  const collected: Passage[] = []
  const missed: string[] = []
  const visited = new Set<string>()
  let duplicates = 0
  const coverage: Coverage[] = []

  // Only public first-party pages are used to plan the two platform queries.
  type Plan = { urls: string[]; xQueries: string[]; zhihuQueries: string[] }
  const channels = new Set<string>()
  let plan: Plan = { urls: [], xQueries: [], zhihuQueries: [] }
  for (const phase of ['website', 'channels'] as const) {
    status(phase === 'website' ? t('Finding the official website…') : t('Checking official publication channels…'))
    const baseline = collected.map(({ title, url, text }) => ({ title, url, opening: text.slice(0, 1000) }))
    plan = await turn<Plan>('discover', { questions, phase, baseline, publicationLinks: [...channels] })
    const targets: string[] = []
    for (const value of plan.urls) {
      const link = publicLink(value)
      if (!link) continue
      const key = itemKey(link)
      if (visited.has(key)) { duplicates++; continue }
      visited.add(key)
      targets.push(link)
      if (targets.length === 4) break
    }
    if (targets.length) status(t('Reading {0} public pages…', targets.length))
    const pages = await Promise.all(targets.map(async url => {
      try {
        const post = postLink(url)
        if (post) {
          const row = await siteSearch.post(post)
          if (row.excerpt?.trim()) return { url, title: row.title || 'X', text: row.excerpt, publishedAt: row.publishedAt, partial: row.truncated }
        } else {
          const { links, ...page } = await researchPages.read(url)
          if (phase === 'website') for (const hint of links ?? []) {
            const link = publicLink(hint)
            if (link) channels.add(link)
          }
          if (page.text.trim() && page.url && publicLink(page.url)) return { ...page, title: page.title || new URL(page.url).hostname }
        }
      } catch { /* A failed retrieval is a gap, never a source. */ }
      missed.push(url)
    }))
    signal.throwIfAborted()
    for (const page of pages) if (page) collected.push({ ...page, origin: 'official' })
  }
  const excluded = new Set(collected.map(item => itemKey(item.url!)))
  for (const site of SITES) {
    await checkAccount()
    if (!request.connect || skipped.has(site)) {
      coverage.push({ site, count: 0, partial: 0, queries: [], issue: skipped.has(site) ? 'login' : 'unsupported' })
      continue
    }
    const keywords = site === 'x' ? plan.xQueries : plan.zhihuQueries
    const queries = [...new Set(keywords.map(value => value.trim().slice(0, 120)).filter(Boolean))].slice(0, 2)
    if (!queries.length) queries.push(question.slice(0, 120))
    const result = await collectSite(site, queries, excluded, request.connect, signal, status)
    coverage.push(result.coverage)
    duplicates += result.duplicates
    collected.push(...result.passages)
  }

  // Reuse only the cited passages. New readings take precedence over old snapshots.
  if (previous) for (const source of previous.sources) {
    const text = previous.groups.flatMap(g => g.citations.filter(c => c.id === source.id).map(c => c.quote)).join('\n')
    if (text) collected.push({ ...source, text, partial: true })
  }
  const unique = distinctPassages(collected)
  duplicates += collected.length - unique.length
  // Keep official context and long answers readable even with 100 results.
  // Batch by actual JSON bytes, retaining global source IDs across turns.
  const encoder = new TextEncoder()
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length
  const passages = unique.map(item => {
    const text = limitPassage(item.text, item.origin === 'official' ? 16000 : 6000)
    return { ...item, text, partial: text !== item.text || !!item.partial || text.includes('[… omitted …]') }
  })
  const sources = passages.map(({ text: _, ...source }) => source)
  const base = { question, web: true, coverage, sources, duplicates, missed, created: Date.now() }
  const batches: (typeof passages)[] = []
  let size = 0
  for (const passage of passages) {
    const length = bytes(passage)
    if (!batches.length || size + length > 90000) { batches.push([]); size = 0 }
    batches.at(-1)!.push(passage)
    size += length
  }
  const extracted: Group[] = []
  for (const [index, batch] of batches.entries()) {
    status(t('Merging repeated claims and filtering for new evidence…') + ' ' + (index + 1) + '/' + batches.length)
    const { groups } = await turn<{ groups: Group[] }>('extract', { questions, passages: batch })
    const ids = new Set(batch.map(item => item.id))
    if (groups.some(group => group.citations.some(c => !ids.has(c.id)))) throw new Error(t('A citation could not be matched to its source.'))
    extracted.push(...groups)
  }
  const groups = checkedGroups(extracted, passages)
  const gaps = coverage.flatMap(({ site, issue }) => {
    if (!issue) return []
    const reason = issue === 'unsupported' ? t('Site search unavailable') : issue === 'login' ? t('Sign in to view results.')
      : issue === 'timeout' ? t('Search timed out.') : t('Could not read results.')
    return [siteName(site) + ' · ' + reason]
  })
  if (!groups.length) return { ...base, groups, paragraphs: [], gaps: [t('No usable evidence was found. Try a more specific question.'), ...gaps] }
  const evidence = groups.map((group, i) => ({ ...group, id: i + 1 }))
  const cited = new Set(groups.flatMap(g => g.citations.map(c => c.id)))
  status(t('Comparing evidence and drawing conclusions…'))
  const proposed = await turn<Draft>('research', {
    questions, previous: previous?.paragraphs.map(p => p.text), coverage, evidence,
    sources: sources.filter(source => cited.has(source.id)).map(({ id, title, origin, partial, publishedAt }) =>
      ({ id, title, origin, partial, publishedAt })),
  })
  const draft = checkedDraft(proposed, groups.length)
  if (draft.paragraphs.length) {
    status(t('Checking claims against the original passages…'))
    const reviewInput = { questions, evidence, draft }
    const relevant = passages.filter(source => cited.has(source.id))
    const budget = Math.floor((115000 - bytes(reviewInput)) / relevant.length)
    const context = relevant.map(({ id, text, partial }) => {
      if (bytes(text) <= budget) return { id, text, partial }
      // All verbatim quotes were checked above. Keep the surrounding context
      // around them instead of dropping the end of a cited answer.
      const quotes = groups.flatMap(group => group.citations.filter(c => c.id === id).map(c => c.quote))
      const radius = Math.max(0, Math.floor(budget / quotes.length / 8))
      const normalized = text.replace(/\s+/gu, ' ')
      return { id, partial: true, text: quotes.map(quote => {
        const value = quote.replace(/\s+/gu, ' ').trim()
        const start = normalized.indexOf(value)
        return normalized.slice(Math.max(0, start - radius), start + value.length + radius)
      }).join('\n[… omitted …]\n') }
    })
    const review = await turn<{ supported: boolean; reason: string }>('review', { ...reviewInput, passages: context })
    if (review.supported !== true) throw new Error(t('Report withheld after review. {0}', review.reason))
  }
  await checkAccount()
  gaps.push(...draft.gaps)
  if (!groups.some(group => group.kind === 'primary')) gaps.unshift(t('Original sources could not be verified.'))
  return { ...base, groups, paragraphs: draft.paragraphs, gaps }
}
