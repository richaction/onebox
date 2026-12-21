import { t } from '../i18n'
import { checkedDraft, checkedGroups, distinctPassages, limitPassage, publicLink, type Draft, type Group, type Passage, type Report } from '../core/research'
import { invoke } from './invoke'
import { ai } from './ai'
import { preferredModel, structuredTurn } from './structuredTurn'

export const researchPages = {
  read: (url: string) => invoke<Passage>('research_page', { url }),
}

export type Request = {
  question: string
  earlier: Report[]
  attachments: Passage[]
  web: boolean
  account: string
}

export async function research(request: Request, signal: AbortSignal, status: (message: string) => void): Promise<Report> {
  const { question, earlier, attachments, web } = request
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
  if (web) {
    // Keep supplied excerpts, private links and previous reports out of discovery.
    for (const phase of ['primary', 'discussion'] as const) {
      status(phase === 'primary' ? t('Finding original sources…') : t('Looking for independent tests and counterexamples…'))
      const baseline = collected.map(({ title, url, text }) => ({ title, url, opening: text.slice(0, 800) }))
      const { urls } = await turn<{ urls: string[] }>('discover', { questions, phase, baseline })
      const targets: string[] = []
      for (const value of urls) {
        const link = publicLink(value)
        if (!link) continue
        if (visited.has(link)) { duplicates++; continue }
        visited.add(link)
        targets.push(link)
        if (targets.length === 4) break
      }
      if (targets.length) status(t('Reading {0} public pages…', targets.length))
      const pages = await Promise.all(targets.map(async url => {
        try {
          const page = await researchPages.read(url)
          if (page.text.trim() && page.url && publicLink(page.url)) return { ...page, title: page.title || new URL(page.url).hostname }
        } catch { /* A failed retrieval is a gap, never a source. */ }
        missed.push(url)
      }))
      signal.throwIfAborted()
      for (const page of pages) if (page) collected.push(page)
    }
  }
  collected.push(...attachments.filter(item => item.text.trim()))
  // Reuse only the cited passages. New readings take precedence over old snapshots.
  if (previous) for (const source of previous.sources) {
    const text = previous.groups.flatMap(g => g.citations.filter(c => c.id === source.id).map(c => c.quote)).join('\n')
    if (text) collected.push({ ...source, text, partial: true })
  }
  const unique = distinctPassages(collected)
  duplicates += collected.length - unique.length
  // Native turns accept 130 kB including JSON. Reserve room for review and
  // distribute the passage budget across sources, including Chinese text.
  const limit = Math.floor(80000 / Math.max(1, unique.length))
  const passages = unique.map(item => {
    const text = limitPassage(item.text, limit)
    return { ...item, text, partial: text !== item.text || !!item.partial || text.includes('[… omitted …]') || !!item.supplied }
  })
  const sources = passages.map(({ id, title, url, supplied, partial }) => ({ id, title, url, supplied, partial }))
  const base = { question, web, sources, duplicates, missed, created: Date.now() }
  status(t('Merging repeated claims and filtering for new evidence…'))
  const groups = passages.length
    ? checkedGroups((await turn<{ groups: Group[] }>('extract', { questions, passages })).groups, passages)
    : []
  if (!groups.length) return { ...base, groups, paragraphs: [], gaps: [t('No usable evidence was found. Try a more specific question or add an excerpt.')] }
  const evidence = groups.map((group, i) => ({ ...group, id: i + 1 }))
  status(t('Comparing evidence and drawing conclusions…'))
  const proposed = await turn<Draft>('research', { questions, previous: previous?.paragraphs.map(p => p.text), sources, evidence })
  const draft = checkedDraft(proposed, groups.length)
  if (draft.paragraphs.length) {
    status(t('Checking claims against the original passages…'))
    const review = await turn<{ supported: boolean; reason: string }>('review', { questions, passages, evidence, draft })
    if (review.supported !== true) throw new Error(t('Report withheld after review. {0}', review.reason))
  }
  await checkAccount()
  const gaps = draft.gaps
  if (!groups.some(group => group.kind === 'primary')) gaps.unshift(t('Original sources could not be verified.'))
  return { ...base, groups, paragraphs: draft.paragraphs, gaps }
}
