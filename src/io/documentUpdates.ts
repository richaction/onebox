import { locale, t } from '../i18n'
import { publicLink, type Passage } from '../core/research'
import { ai } from './ai'
import { invoke } from './invoke'
import { researchPages } from './research'
import { preferredModel, structuredTurn, type StepUpdate } from './structuredTurn'

export type UpdateHistory = { version: string; rows: { id: number; created: number; restoring: boolean }[] }
export type UpdateRequest = { action: 'update'; section: string } | { action: 'restore'; id: number }
type Item = { text: string; url: string; quote: string }
type Result = { checked: boolean; items: Item[] }
const request = <T,>(path: string, request: object) => invoke<T>('document_updates', { path, request })

export const documentUpdates = {
  read: (path: string) => request<{ text: string; version: string }>(path, { action: 'read' }),
  history: (path: string) => request<UpdateHistory>(path, { action: 'history' }),
  preview: (path: string, id: number) => request<string>(path, { action: 'preview', id }),
  write: (path: string, expected: string, change: UpdateRequest) => request<string>(path, { ...change, expected }),
  check: checkUpdates,
}

// Leave room for the title, recent updates and JSON escaping within the native 130 KB turn limit.
export function noteParts(text: string): string[] {
  const parts: string[] = []
  const encoder = new TextEncoder()
  while (text) {
    let end = Math.min(text.length, 100_000)
    while (encoder.encode(JSON.stringify(text.slice(0, end))).length > 105_000) end = Math.floor(end * .8)
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n', end - 1)
      if (paragraph > end / 2) end = paragraph + 1
      if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--
    }
    parts.push(text.slice(0, end))
    text = text.slice(end)
  }
  return parts
}

const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\\*_~`"“”'‘’，,。！!？?]+/gu, '')
const line = (s: string) => s.replace(/\s+/gu, ' ').trim()
const literal = (s: string) => s.replace(/[\\`*_[\]<>~|$]/gu, '\\$&')
const quoted = (s: string) => s.replace(/["\\]/g, '\\$&')

// A source can publish several different changes on the same page. Compare the fact and the
// supporting passage, not the URL. The link title preserves the passage across relaunches.
export async function verifiedSection(note: string, items: Item[], date: string, signal: AbortSignal, onStep?: (step: StepUpdate) => void) {
  const pages = new Map<string, Passage | undefined>()
  const existing = compact(note)
  const paragraphs: string[] = []
  const candidates: Item[] = []
  const seen = new Set<string>()
  let missed = false
  for (const item of items) {
    signal.throwIfAborted()
    if (typeof item?.text !== 'string' || typeof item.quote !== 'string' || typeof item.url !== 'string') {
      missed = true
      continue
    }
    const text = line(item.text)
    const quote = line(item.quote)
    const url = publicLink(item.url)
    const fact = compact(text)
    const evidence = compact(quote)
    if (!url || !fact || text.length > 800 || evidence.length < 8 || quote.length > 240 || /https?:\/\//i.test(text)) {
      missed = true
      continue
    }
    if (seen.has(fact) || seen.has(evidence) || existing.includes(fact) || existing.includes(evidence)) continue
    candidates.push({ text, quote, url })
    seen.add(fact)
    seen.add(evidence)
  }
  // Fetch each page once with bounded concurrency. Keep the model's order when formatting.
  const urls = new Set(candidates.map(item => item.url)).values()
  async function readNext() {
    for (const url of urls) {
      signal.throwIfAborted()
      const step = { id: 'verify ' + url, kind: 'page' as const, text: url }
      onStep?.({ ...step, done: false })
      const page = await researchPages.read(url).catch(() => undefined)
      pages.set(url, page)
      if (!signal.aborted) onStep?.({ ...step, done: true, ...(!page && { failed: true }) })
    }
  }
  await Promise.all([readNext(), readNext(), readNext()])
  for (const { text, quote, url } of candidates) {
    const page = pages.get(url)
    const source = page?.url && publicLink(page.url)
    if (!page || !source || !line(page.text).includes(quote)) {
      missed = true
      continue
    }
    const href = source.replaceAll('(', '%28').replaceAll(')', '%29')
    const label = literal(line(page.title).slice(0, 90) || new URL(source).hostname)
    paragraphs.push(`- ${literal(text)} [${label}](${href} "${quoted(quote)}")`)
  }
  signal.throwIfAborted()
  const count = paragraphs.length
  const section = count ? `## ${date} · ${t('Learning updates')}\n\n${paragraphs.join('\n')}` : ''
  return { section, count, missed }
}

async function checkUpdates(title: string, note: string, signal: AbortSignal, onStep?: (step: StepUpdate) => void) {
  const account = await ai.account()
  if (!account) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
  const model = await preferredModel()
  const now = new Date()
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  const parts = noteParts(note)
  const items: Item[] = []
  let missed = false
  for (const [index, document] of parts.entries()) {
    signal.throwIfAborted()
    if (index && (await ai.account())?.email !== account.email) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
    const payload = { title, today, language: locale, document, opening: index ? note.slice(0, 2500) : undefined }
    const reply = await structuredTurn<Result>('updates', JSON.stringify(payload), model, signal, undefined, onStep)
    if (reply?.checked !== true || !Array.isArray(reply.items)) { missed = true; continue }
    items.push(...reply.items.slice(0, 6))
  }
  const result = await verifiedSection(note, items, today, signal, onStep)
  if ((await ai.account())?.email !== account.email) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
  return { ...result, missed: missed || result.missed }
}
