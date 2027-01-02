import { t } from '../i18n'
import { checkedDraft, checkedGroups, checkedVisual, distinctPassages, fingerprint, limitPassage, matchesSources, pageMedia, publicLink, researchKey, reusableEvidence, type Coverage, type Draft, type Group, type Passage, type Report, type ResearchTiming } from '../core/research'
import { invoke } from './invoke'
import { ai } from './ai'
import { collectSite, itemKey, needsSignIn, postMedia, siteName, type Connect } from './researchSites'
import { postLink, siteSearch, SITES, type Site } from './siteSearch'
import { preferredModel, structuredTurn } from './structuredTurn'

export const researchPages = {
  read: (url: string) => invoke<Passage & { links?: string[] }>('research_page', { url }),
}

export type Request = {
  question: string
  earlier: Report[]
  account: string
  refresh?: boolean
  connect?: Connect
}

export async function research(request: Request, signal: AbortSignal, status: (message: string) => void): Promise<Report> {
  const collected: Passage[] = []
  const missed: string[] = []
  const coverage: Coverage[] = []
  // Measure elapsed time once per phase, even with overlapping requests.
  // Pause for the shared login dialog and accumulate any revision passes.
  const timing: ResearchTiming = { official: 0, community: 0, extract: 0, writing: 0, review: 0 }
  let active: keyof ResearchTiming | undefined
  let started = 0
  const phase = (next?: keyof ResearchTiming) => {
    const now = performance.now()
    if (active) timing[active] += Math.round(now - started)
    started = now
    active = next
  }
  const progress = { collected, missed, coverage, duplicates: 0, phase }
  try {
    const result = await runResearch(request, signal, status, progress)
    phase()
    return { ...result, timing }
  } catch (error) {
    phase()
    // A failed model turn cannot erase material already read. Never recover
    // a cancelled task or expose its source text to another account.
    if (!collected.length || (signal.aborted && signal.reason !== 'timeout')) throw error
    if ((await ai.account())?.email !== request.account) throw error
    if (signal.aborted && signal.reason !== 'timeout') throw error
    const readings = distinctPassages(collected)
    const sources = readings.map(({ text: _, ...source }) => source)
    return {
      question: request.question, created: Date.now(), web: true, coverage, missed, sources, timing,
      duplicates: progress.duplicates + collected.length - readings.length,
      summary: t('Analysis was interrupted. The original excerpts are available below.'),
      paragraphs: [], groups: excerptsFrom(readings), gaps: [signal.reason === 'timeout'
        ? t('The 15-minute limit was reached.') : t('The analysis could not be verified. Ask a follow-up to retry.')],
    }
  }
}

function excerptsFrom(readings: (Passage & { id: number })[], groups: Group[] = []): Group[] {
  const entries = groups.length ? groups.map(g => g.citations) : readings.slice(0, 5).map(p =>
    [{ id: p.id, quote: p.text.split('\n[… omitted …]\n')[0].slice(0, 240) }])
  return entries.map(citations => ({
    kind: 'context', finding: readings[citations[0].id - 1].title, citations,
  }))
}

type Plan = { urls: string[]; xQueries: string[]; zhihuQueries: string[] }

// Only discover links and fetch originals. No synthesis or evidence filtering.
export async function searchOfficial(keyword: string, signal: AbortSignal, publish: (page: Passage) => void) {
  const owner = (await ai.account())?.email
  if (!owner) throw new Error(t('Sign in to ChatGPT first.'))
  const model = await preferredModel()
  const discover = async (payload: object) => {
    signal.throwIfAborted()
    if ((await ai.account())?.email !== owner) throw new Error(t('Sign in to ChatGPT first.'))
    return structuredTurn<Plan>('discover', JSON.stringify(payload), model, signal)
  }
  const progress = { collected: [] as Passage[], missed: [] as string[], duplicates: 0 }
  await findOfficial([keyword], discover, signal, () => {}, progress, undefined, publish)
  if (progress.missed.length && !progress.collected.length) throw new Error(t('Could not read results.'))
}

async function findOfficial(questions: string[], discover: (payload: object) => Promise<Plan>,
  signal: AbortSignal, status: (message: string) => void,
  progress: { collected: Passage[]; missed: string[]; duplicates: number }, previous?: Report, publish?: (page: Passage) => void) {
  const { collected, missed } = progress
  const websites: string[] = []
  const visited = new Set<string>()

  // Only public first-party pages are used to plan the two platform queries.
  const channels = new Set<string>()
  let plan: Plan = { urls: [], xQueries: [], zhihuQueries: [] }
  for (const phase of ['website', 'channels'] as const) {
    status(phase === 'website' ? t('Finding the official website…') : t('Checking official publication channels…'))
    const baseline = collected.map(({ title, url, text }) => ({ title, url, opening: text.slice(0, 1000) }))
    // Re-read known official sites directly, then still search live for
    // announcements that appeared since the previous report.
    plan = phase === 'website' && previous?.websites?.length
      ? { urls: previous.websites, xQueries: [], zhihuQueries: [] }
      : await discover({ questions, phase, baseline, publicationLinks: [...channels],
        since: previous ? new Date(previous.created).toISOString() : undefined })
    const targets: string[] = []
    for (const value of plan.urls) {
      const link = publicLink(value)
      if (!link) continue
      const key = itemKey(link)
      if (visited.has(key)) { progress.duplicates++; continue }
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
          if (row.excerpt?.trim() || (publish && row.media?.length)) return { media: postMedia('x', row, post), url, title: row.title || 'X', text: row.excerpt ?? '', publishedAt: row.publishedAt, partial: row.truncated }
        } else {
          const { links, ...page } = await researchPages.read(url)
          if (phase === 'website') for (const hint of links ?? []) {
            const link = publicLink(hint)
            if (link) channels.add(link)
          }
          if (page.text.trim() && page.url && publicLink(page.url)) return { ...page, media: pageMedia(page), title: page.title || new URL(page.url).hostname }
        }
      } catch { /* A failed retrieval is a gap, never a source. */ }
      missed.push(url)
    }))
    signal.throwIfAborted()
    for (const page of pages) if (page) {
      collected.push({ ...page, origin: 'official' })
      publish?.(collected.at(-1)!)
      if (phase === 'website' && page.url) websites.push(page.url)
    }
  }
  return { websites, plan }
}

async function runResearch(request: Request, signal: AbortSignal, status: (message: string) => void,
  progress: { collected: Passage[]; missed: string[]; coverage: Coverage[]; duplicates: number; phase: (next?: keyof ResearchTiming) => void }): Promise<Report> {
  const { collected, missed, coverage } = progress
  const { question, earlier } = request
  const skipped = new Set<Site>()
  if (request.connect) {
    status(t('Checking X and Zhihu availability…'))
    const required = await Promise.all(SITES.map(site => needsSignIn(site, signal)))
    for (const [index, site] of SITES.entries()) {
      signal.throwIfAborted()
      if (!required[index]) continue
      if (site === 'x') { skipped.add(site); continue }
      status(t('Waiting for {0} sign-in…', siteName(site)))
      if (!await request.connect(site, '', signal)) skipped.add(site)
    }
    signal.throwIfAborted()
    status(t('Preparing research…'))
  }
  progress.phase('official')
  const model = await preferredModel()
  const checkAccount = async () => {
    signal.throwIfAborted()
    if ((await ai.account())?.email !== request.account) throw new Error(t('Sign in to ChatGPT first.'))
    signal.throwIfAborted()
  }
  const turn = async <T,>(purpose: 'discover' | 'extract' | 'research' | 'review', payload: object) => {
    if (purpose === 'research' || purpose === 'review') progress.phase(purpose === 'research' ? 'writing' : 'review')
    await checkAccount()
    const response = await structuredTurn<T>(purpose, JSON.stringify(payload), model, signal)
    signal.throwIfAborted()
    return response
  }
  const previous = earlier.at(-1)
  const refresh = request.refresh && previous && researchKey(question) === researchKey(previous.question)
  const questions = [...new Set([...earlier.map(version => version.question), question])]
  const { websites, plan } = await findOfficial(questions, payload => turn<Plan>('discover', payload),
    signal, status, progress, refresh ? previous : undefined)
  progress.phase('community')
  const excluded = new Set(collected.map(item => itemKey(item.url!)))
  await checkAccount()
  // Search views are independent, but the native sign-in overlay is shared.
  let login = Promise.resolve()
  const connect: Connect = (site, query, signal) => {
    const result = login.then(async () => {
      signal.throwIfAborted()
      status(t('Waiting for {0} sign-in…', siteName(site)))
      progress.phase()
      try { return await request.connect!(site, query, signal) }
      finally { progress.phase('community') }
    })
    login = result.then(() => {}, () => {})
    return result
  }
  const messages = new Map<Site, string>()
  const results = await Promise.allSettled(SITES.map(async site => {
    if (!request.connect || skipped.has(site)) {
      const entry: Coverage = { site, count: 0, partial: 0, queries: [], issue: skipped.has(site) ? 'login' : 'unsupported' }
      return { coverage: entry, duplicates: 0, passages: [] }
    }
    const keywords = site === 'x' ? plan.xQueries : plan.zhihuQueries
    const queries = [...new Set(keywords.map(value => value.trim().slice(0, 120)).filter(Boolean))].slice(0, 2)
    if (!queries.length) queries.push(question.slice(0, 120))
    try {
      return await collectSite(site, queries, excluded, connect, signal, message => {
        messages.set(site, message)
        status([...messages.values()].join('  ·  '))
      })
    } finally {
      messages.delete(site)
      if (messages.size) status([...messages.values()].join('  ·  '))
    }
  }))
  // Keep stable citation IDs even when Zhihu finishes before X. Preserve the
  // completed side if the other is interrupted by the overall deadline.
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      coverage.push({ site: SITES[index], count: 0, partial: 0, queries: [], issue: signal.aborted ? 'timeout' : 'error' })
      continue
    }
    coverage.push(result.value.coverage)
    progress.duplicates += result.value.duplicates
    collected.push(...result.value.passages)
  }
  signal.throwIfAborted()

  // Reuse only the cited passages. New readings take precedence over old snapshots.
  progress.phase('extract')
  const read = collected.length
  if (previous) for (const source of previous.sources) {
    const text = previous.groups.flatMap(g => g.citations.filter(c => c.id === source.id).map(c => c.quote)).join('\n')
    if (text) collected.push({ ...source, text, partial: true })
  }
  const unique = distinctPassages(collected)
  await Promise.all(unique.map(async item => {
    if (!item.fingerprint) item.fingerprint = await fingerprint(item)
  }))
  signal.throwIfAborted()
  const duplicates = progress.duplicates + collected.length - unique.length
  // Keep official context and long answers readable even with 100 results.
  // Batch by actual JSON bytes, retaining global source IDs across turns.
  const encoder = new TextEncoder()
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length
  const passages = unique.map(item => {
    const text = limitPassage(item.text, item.origin === 'official' ? 16000 : 6000)
    return { ...item, text, partial: text !== item.text || !!item.partial || text.includes('[… omitted …]') }
  })
  const sources = passages.map(({ text: _, ...source }) => source)
  const reuse = refresh && previous.paragraphs.length && previous.sources.some(s => s.fingerprint)
    ? reusableEvidence(previous, passages) : undefined
  const changed = passages.length - (reuse?.unchanged.size ?? 0)
  const update = reuse && {
    checked: Date.now(), changed, read,
    unchecked: [...new Set([
      ...missed.map(url => new URL(url).hostname),
      ...coverage.filter(c => c.issue && c.issue !== 'unsupported').map(c => siteName(c.site)),
    ])],
  }
  if (refresh && update && !changed) {
    await checkAccount()
    return { ...previous, update }
  }
  const base = { question, websites, update, web: true, coverage, sources, duplicates, missed, created: Date.now() }
  // Only send text for extraction. The writer chooses among real media IDs
  // using the cited text and captions, without receiving any raw media URLs.
  const batches: Omit<typeof passages[number], 'media'>[][] = []
  let size = 0
  for (const { media: _, fingerprint: _hash, ...passage } of passages) {
    if (reuse?.unchanged.has(passage.id)) continue
    const length = bytes(passage)
    if (!batches.length || size + length > 90000) { batches.push([]); size = 0 }
    batches.at(-1)!.push(passage)
    size += length
  }
  const gaps = coverage.flatMap(({ site, issue }) => {
    if (!issue) return []
    const reason = issue === 'unsupported' ? t('Site search unavailable') : issue === 'login' ? t('Sign in to view results.')
      : issue === 'timeout' ? t('Search timed out.') : t('Could not read results.')
    return [siteName(site) + ' · ' + reason]
  })
  // Two workers keep large reports moving without sending every batch at
  // once. Reassemble in input order so citations and evidence IDs stay stable.
  const parts: Group[][] = []
  let next = 0
  let finished = 0
  const worker = async () => {
    while (next < batches.length) {
      signal.throwIfAborted()
      const index = next++
      const batch = batches[index]
      status(t('Merging repeated claims and filtering for new evidence…') + ' ' + (finished + 1) + '/' + batches.length)
      const { groups } = await turn<{ groups: Group[] }>('extract', { questions, passages: batch })
      const ids = new Set(batch.map(item => item.id))
      parts[index] = groups.filter(group => group.citations.every(c => ids.has(c.id)) && matchesSources(group, passages))
      if (parts[index].length < groups.length && !gaps.includes(t('Unmatched quotes were excluded.'))) gaps.push(t('Unmatched quotes were excluded.'))
      finished++
    }
  }
  const workers = await Promise.allSettled([worker(), worker()])
  signal.throwIfAborted()
  for (const result of workers) {
    if (result.status === 'fulfilled') continue
    if (!parts.length) throw result.reason
    // A failed batch must still be eligible for extraction on the next check.
    for (const [index, batch] of batches.entries()) {
      if (!parts[index]) for (const passage of batch) delete sources[passage.id - 1].fingerprint
    }
    gaps.push(t('Some sources could not be analyzed.'))
    break
  }
  const extracted = parts.flat()
  const groups = checkedGroups([...(reuse?.groups ?? []), ...extracted], passages)
  const evidence = groups.map((group, i) => ({ ...group, id: i + 1 }))
  const cited = new Set(groups.flatMap(g => g.citations.map(c => c.id)))
  const relevant = passages.filter(source => cited.has(source.id))
  // The writer and reviewer see the same publication metadata. A platform
  // name or timestamp does not need to appear in the quoted body.
  const input = { questions, evidence, sources: relevant.map(({ id, title, origin, partial, publishedAt, media }) =>
    ({ id, title, origin, partial, publishedAt, media: media?.map((item, index) => ({
      id: id + '.' + (index + 1), kind: item.kind, title: item.title,
    })) })) }
  type Review = { supported: boolean; visualSupported: boolean; reason: string; confirmed: number[]; uncertainties: string[] }
  const reviewDraft = async (draft: Draft) => {
    status(t('Checking claims against the original passages…'))
    const reviewInput = { ...input, draft }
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
    return turn<Review>('review', { ...reviewInput, passages: context })
  }

  let revision: { draft: Draft; feedback: string } | undefined
  if (groups.length && !groups.some(group => group.kind === 'primary')) gaps.unshift(t('Original sources could not be verified.'))
  // One bounded repair using the same evidence. A rejected draft never becomes
  // evidence for its replacement or for a future follow-up.
  for (let attempt = 0; groups.length && attempt < 2; attempt++) {
    status(revision ? t('Removing unverified details and revising the conclusion…') : t('Comparing evidence and drawing conclusions…'))
    const proposed = await turn<Draft>('research', {
      ...input, previous: previous?.paragraphs.map(p => p.text), coverage, revision,
      newEvidence: reuse ? evidence.filter(g => g.citations.some(c => !reuse.unchanged.has(c.id))).map(g => g.id) : undefined,
    })
    let draft: Draft
    try {
      draft = checkedDraft(proposed, groups.length)
      draft.visual = checkedVisual(proposed.visual, groups)
    } catch {
      revision = { draft: proposed, feedback: 'Correct the citation IDs and start with a supported conclusion.' }
      continue
    }
    if (!draft.paragraphs.length) {
      gaps.push(...draft.gaps)
      break
    }
    const review = await reviewDraft(draft)
    await checkAccount()
    if (review.supported === true) return { ...base, groups, paragraphs: draft.paragraphs,
      visual: review.visualSupported === true ? draft.visual : undefined, gaps: [...gaps, ...draft.gaps] }
    // Only use paragraphs explicitly verified as safe on their own. Never
    // promote an isolated fact to a conclusion or display rejected findings.
    const confirmed = draft.paragraphs.filter((_, i) => review.confirmed?.includes(i + 1))
    if (confirmed[0]?.kind === 'conclusion') {
      const ids = [...new Set(confirmed.flatMap(p => p.groups))]
      const paragraphs = confirmed.map(p => ({ ...p, groups: p.groups.map(id => ids.indexOf(id) + 1) }))
      const visual = review.visualSupported === true ? draft.visual : undefined
      if (visual) for (const row of visual.rows) if (!ids.includes(row.group)) ids.push(row.group)
      return { ...base, groups: ids.map(id => groups[id - 1]), paragraphs,
        visual: visual && { ...visual, rows: visual.rows.map(row => ({ ...row, group: ids.indexOf(row.group) + 1 })) },
        gaps: [...gaps, t('Only independently verified points are shown.'), ...(review.uncertainties ?? [])] }
    }
    revision = { draft, feedback: review.reason }
    if (attempt === 1) gaps.push(...(review.uncertainties ?? []))
  }
  await checkAccount()
  // Preserve useful, verifiable material even if no conclusion is defensible.
  // Use literal excerpts here, never an unapproved model-written finding.
  const summary = sources.length
    ? t('The available sources do not establish a reliable conclusion. Review the excerpts below or narrow the question.')
    : t('No readable sources were found. Try adding a product name, official website or time range.')
  return { ...base, summary, paragraphs: [], groups: excerptsFrom(passages, groups), gaps: [...new Set(gaps)] }
}
