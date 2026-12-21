import { t } from '../i18n'
import type { Site } from '../io/siteSearch'

export type Coverage = {
  site: Site
  queries: string[]
  count: number
  partial: number
  issue?: 'timeout' | 'login' | 'error' | 'unsupported'
}

export type Passage = { title: string; url?: string; text: string; partial?: boolean; publishedAt?: string; origin?: Site | 'official' }
export type Source = Omit<Passage, 'text'> & { id: number }
export type Group = {
  kind: 'primary' | 'practice' | 'counter' | 'correction' | 'context'
  finding: string
  citations: { id: number; quote: string }[]
}
export type Paragraph = { kind: 'conclusion' | 'facts' | 'analysis' | 'action'; text: string; groups: number[] }
export type Draft = { paragraphs: Paragraph[]; gaps: string[] }
export type Report = Draft & {
  summary?: string
  question: string
  created: number
  sources: Source[]
  groups: Group[]
  missed: string[]
  duplicates: number
  web: boolean
  coverage?: Coverage[]
}
export type Project = { id: string; versions: Report[] }

export function publicLink(value: string) {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) return
  url.hash = ''
  for (const name of [...url.searchParams.keys()]) {
    if (/^(utm_.*|fbclid|gclid)$/i.test(name)) url.searchParams.delete(name)
  }
  return url.href
}

const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim()

// Ignore formatting differences, never numbers, negation or code punctuation.
export function distinctPassages(input: Passage[]) {
  const urls = new Set<string>()
  const bodies = new Set<string>()
  const passages: (Passage & { id: number })[] = []
  for (const item of input) {
    const url = item.url && publicLink(item.url)
    const body = normalize(item.text)
    if (!body || (url && urls.has(url)) || bodies.has(body)) continue
    if (url) urls.add(url)
    bodies.add(body)
    passages.push({ ...item, url, id: passages.length + 1 })
  }
  return passages
}

// Keep the end of large excerpts for corrections and outcomes. Mark the cut
// explicitly so a quote cannot silently bridge two non-contiguous passages.
const cut = '\n[… omitted …]\n'
export function limitPassage(text: string, budget: number) {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= budget) return text
  const front = Math.floor(budget * .65)
  const opening = new TextDecoder().decode(bytes.slice(0, front), { stream: true })
  const ending = new TextDecoder().decode(bytes.slice(front - budget)).replace(/^�/u, '')
  return opening + cut + ending
}

export function matchesSources(group: Group, sources: Passage[]) {
  return group.citations.length > 0 && group.citations.every(({ id, quote }) =>
    Number.isSafeInteger(id) && !!normalize(quote) && !!sources[id - 1] &&
    sources[id - 1].text.split(cut).some(part => normalize(part).includes(normalize(quote))))
}

export function checkedGroups(groups: Group[], sources: Passage[]) {
  const merged = new Map<string, Group>()
  for (const group of groups) {
    const finding = normalize(group.finding)
    if (!finding) continue
    if (!matchesSources(group, sources)) {
      throw new Error(t('A citation could not be matched to its source.'))
    }
    const key = group.kind + ':' + finding
    const combined = merged.get(key) ?? { ...group, citations: [] }
    for (const citation of group.citations) {
      if (!combined.citations.some(c => c.id === citation.id && normalize(c.quote) === normalize(citation.quote))) {
        combined.citations.push(citation)
      }
    }
    merged.set(key, combined)
  }
  return [...merged.values()]
}

export function checkedDraft(draft: Draft, count: number): Draft {
  if ((draft.paragraphs.length && draft.paragraphs[0].kind !== 'conclusion') || draft.paragraphs.some(p =>
    !p.text.trim() || /https?:\/\/|\[\d+\]/iu.test(p.text) || !p.groups.length ||
    p.groups.some(id => !Number.isSafeInteger(id) || id < 1 || id > count))) {
    throw new Error(t('A citation could not be matched to its source.'))
  }
  // One assertion may have been repeated under several headings. Keep the
  // first placement and retain all distinct evidence that supports it.
  const paragraphs = new Map<string, Paragraph>()
  for (const paragraph of draft.paragraphs) {
    const key = normalize(paragraph.text)
    const existing = paragraphs.get(key) ?? paragraph
    paragraphs.set(key, { ...existing, groups: [...new Set([...existing.groups, ...paragraph.groups])] })
  }
  return { paragraphs: [...paragraphs.values()], gaps: [...new Set(draft.gaps.map(normalize).filter(Boolean))] }
}

export const sectionName = (kind: Paragraph['kind']) => ({
  conclusion: t('Conclusion'), facts: t('What the sources establish'),
  analysis: t('Analysis and counterexamples'), action: t('Recommended next steps'),
})[kind]

export const groupName = (kind: Group['kind']) => ({
  primary: t('Primary material'), practice: t('In practice'), counter: t('Counterexample'),
  correction: t('Correction'), context: t('Context'),
})[kind]

export function reportText(question: string, report: Report) {
  const lines = [question, ...(report.question === question ? [] : [report.question])]
  if (report.summary) lines.push(report.summary)
  for (const p of report.paragraphs) lines.push(sectionName(p.kind), p.text + ' ' + p.groups.map(id => '[' + id + ']').join(' '))
  if (report.gaps.length) lines.push(t('Open questions'), ...report.gaps)
  report.groups.forEach((group, i) => {
    lines.push('[' + (i + 1) + '] ' + group.finding)
    for (const { id, quote } of group.citations) {
      const source = report.sources[id - 1]
      lines.push([source.title, source.url, quote].filter(Boolean).join('\n'))
    }
  })
  for (const url of report.missed) lines.push(t('Not read') + ' · ' + url)
  return lines.join('\n\n')
}
