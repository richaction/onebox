import { t } from '../i18n'
import type { Site } from '../io/siteSearch'

export type Coverage = {
  site: Site
  queries: string[]
  count: number
  partial: number
  issue?: 'timeout' | 'login' | 'error' | 'unsupported'
}

export type ResearchMedia = { kind: 'image' | 'video'; url: string; title?: string; poster?: string; animated?: boolean }
export type Passage = { fingerprint?: string; media?: ResearchMedia[]; title: string; url?: string; text: string; partial?: boolean; publishedAt?: string; origin?: Site | 'official' }
export type Source = Omit<Passage, 'text'> & { id: number }
export type Group = {
  kind: 'primary' | 'practice' | 'counter' | 'correction' | 'context'
  finding: string
  citations: { id: number; quote: string }[]
}
export type Paragraph = { kind: 'conclusion' | 'facts' | 'analysis' | 'action'; text: string; groups: number[]; media?: string[] }
export type ReportVisual = {
  kind: 'bars' | 'comparison' | 'timeline'
  title: string
  unit: string
  rows: { label: string; value: string; group: number }[]
}
export type Draft = { paragraphs: Paragraph[]; gaps: string[]; visual?: ReportVisual }
export type ResearchTiming = Record<'official' | 'community' | 'extract' | 'writing' | 'review', number>
export type Report = Draft & {
  timing?: ResearchTiming
  summary?: string
  websites?: string[]
  update?: { checked: number; changed: number; unchecked: string[]; read: number }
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
export const researchKey = (question: string) => normalize(question).toLowerCase()

// Compare normalized full text before excerpting. Keep only the digest and
// cited quotes in history, so later edits at the end of a page are noticed.
export async function fingerprint(passage: Passage) {
  const data = JSON.stringify([passage.origin, normalize(passage.text), passage.publishedAt,
    passage.media?.map(m => m.title ? [m.url, normalize(m.title)] : m.url)])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function reusableEvidence(previous: Report, passages: (Passage & { id: number })[]) {
  const byUrl = new Map(previous.sources.filter(s => s.url).map(s => [s.url, s]))
  const byContent = new Map(previous.sources.filter(s => s.fingerprint).map(s => [s.fingerprint, s]))
  const remap = new Map<number, number>()
  const unchanged = new Set<number>()
  for (const passage of passages) {
    const old = byUrl.get(passage.url) ?? byContent.get(passage.fingerprint)
    if (!old || !old.fingerprint || old.fingerprint !== passage.fingerprint) continue
    unchanged.add(passage.id)
    remap.set(old.id, passage.id)
  }
  const groups: Group[] = []
  for (const group of previous.groups) {
    if (!group.citations.every(c => remap.has(c.id))) continue
    const citations = group.citations.map(c => ({ ...c, id: remap.get(c.id)! }))
    const reused = { ...group, citations }
    if (matchesSources(reused, passages)) groups.push(reused)
  }
  return { unchanged, groups }
}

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

// Visuals are optional. Reject a broken chart independently from the text.
// Require the actual quoted measurement, including its unit, before the
// reviewer checks meaning, comparable conditions and chronological order.
export function checkedVisual(visual: ReportVisual | undefined, groups: Group[]) {
  if (!visual || !['bars', 'timeline', 'comparison'].includes(visual.kind)) return
  const { title, rows, kind, unit } = visual
  const valid = (text: string, max: number) => typeof text === 'string' && text.trim() && text.length <= max && !/https?:\/\/|[\r\n]/i.test(text)
  if (!valid(title, 80) || !Array.isArray(rows) || rows.length < 2 || rows.length > 6) return
  if (kind === 'bars' ? !valid(unit, 16) : unit !== '') return
  const labels = new Set<string>()
  for (const row of rows) {
    if (!row || !valid(row.label, 40) || !valid(row.value, 120) || !Number.isSafeInteger(row.group)) return
    const evidence = groups[row.group - 1]
    const key = researchKey(row.label)
    if (!evidence || labels.has(key)) return
    labels.add(key)
    if (kind === 'timeline' && !evidence.citations.some(c => c.quote.includes(row.label))) return
    if (kind === 'bars') {
      if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(row.value)) return
      const measured = evidence.citations.some(({ quote }) => {
        for (const match of quote.matchAll(/[-−]?\d[\d,]*(?:\.\d+)?/g)) {
          if (match[0] !== row.value) continue
          const rest = quote.slice(match.index + match[0].length).trimStart()
          if (rest.startsWith(unit) && !/^[a-zA-Z0-9/]/.test(rest.slice(unit.length))) return true
        }
        return false
      })
      if (!measured) return
    }
  }
  if (kind === 'bars' && !rows.some(row => Number(row.value) > 0)) return
  return visual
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

// Video references are stable public pages, never a player URL with signed
// stream parameters. Only direct video IDs are accepted from external hosts.
function videoPage(url: URL) {
  const host = url.hostname
  if (['youtube.com', 'www.youtube.com', 'www.youtube-nocookie.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? url.pathname.slice(1) : url.pathname === '/watch'
      ? url.searchParams.get('v') : url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]+)\/?$/)?.[1]
    if (id && /^[\w-]{11}$/.test(id)) return 'https://www.youtube.com/watch?v=' + id
  }
  if (host === 'www.bilibili.com' || host === 'player.bilibili.com') {
    const id = host === 'player.bilibili.com' ? url.searchParams.get('bvid') : url.pathname.match(/^\/video\/(\w+)\/?$/)?.[1]
    if (id && /^(?:BV[\da-zA-Z]{10}|av\d+)$/.test(id)) return 'https://www.bilibili.com/video/' + id
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const id = url.pathname.match(/^\/(?:video\/)?(\d+)\/?$/)?.[1]
    if (id) return 'https://vimeo.com/' + id
  }
}

export function pageMedia(page: Passage): ResearchMedia[] | undefined {
  if (!page.url) return
  const base = new URL(page.url)
  const media: ResearchMedia[] = []
  const direct = videoPage(base)
  if (direct) media.push({ kind: 'video', url: direct, title: page.title })
  for (const item of page.media ?? []) {
    const href = publicLink(item.url)
    if (!href) continue
    const target = new URL(href)
    if (target.port) continue
    const file = target.origin === base.origin && !target.search
    const url = item.kind === 'image'
      ? file && /\.(png|jpe?g|gif|webp|avif)$/i.test(target.pathname) && href
      : videoPage(target) ?? (file && /\.(mp4|webm|mov)$/i.test(target.pathname) && href)
    if (url && !media.some(m => m.url === url)) {
      const cover = item.kind === 'video' && item.poster && publicLink(item.poster)
      const image = cover && new URL(cover)
      const safe = image && image.origin === base.origin && !image.search && /\.(png|jpe?g|webp|avif)$/i.test(image.pathname)
      media.push({ kind: item.kind, title: item.title, url, ...(file && item.animated === true && { animated: true }), ...(safe && { poster: image.href }) })
    }
    if (media.length >= 4) break
  }
  return media.length ? media : undefined
}

// Resolve only IDs attached to the paragraph's verified citations. Never
// interpret generated text as a media URL. Show each item once per report.
export function reportMedia(report: Report) {
  const seen = new Set<string>()
  return report.paragraphs.map(paragraph => {
    const allowed = new Set(paragraph.groups.flatMap(id => report.groups[id - 1].citations.map(c => c.id)))
    const result: { item: ResearchMedia; source: Source }[] = []
    if (seen.size >= 6) return result
    for (const ref of paragraph.media ?? []) {
      const match = /^(\d+)\.(\d+)$/.exec(ref)
      if (!match || !allowed.has(Number(match[1]))) continue
      const source = report.sources[Number(match[1]) - 1]
      const item = source?.media?.[Number(match[2]) - 1]
      if (!item || !publicLink(item.url) || seen.has(item.url)) continue
      result.push({ item, source })
      seen.add(item.url)
      if (result.length === 2 || seen.size >= 6) break
    }
    return result
  })
}

export function reportText(question: string, report: Report) {
  const lines = [question, ...(report.question === question ? [] : [report.question])]
  if (report.summary) lines.push(report.summary)
  const media = reportMedia(report)
  for (const [index, p] of report.paragraphs.entries()) {
    lines.push(sectionName(p.kind), p.text + ' ' + p.groups.map(id => '[' + id + ']').join(' '))
    if (index === 0 && report.visual) {
      const { title, rows, unit } = report.visual
      lines.push([title, ...rows.map(row => row.label + ' · ' + row.value + unit + ' [' + row.group + ']')].join('\n'))
    }
    for (const { item, source } of media[index]) lines.push((item.title || source.title) + ' · ' + item.url)
  }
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
