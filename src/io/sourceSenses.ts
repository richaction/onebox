// A short keyword often names several things: NSH is a UI framework, a boy band pairing and a
// stock. Every hit contains the word, so only its meaning tells which ones the reader wants.
import type { AiSession } from './aiSession'
import { ai } from './ai'
import { sourceKey, type SearchItem } from './siteSearch'
import { preferredModel, structuredTurn } from './structuredTurn'

/** What a hit is about. IRRELEVANT covers ads, passing mentions and unrelated posts. */
export const IRRELEVANT = ''
export type Sense = { label: string; query: string }
type Output = { groups: { label: string; query: string; ids: number[] }[] }

const batchSize = 60
const keptKey = 'onebox.source-senses'
const term = (keyword: string) => keyword.trim().toLowerCase()

function saved(): Record<string, Sense> {
  try {
    const value = JSON.parse(localStorage.getItem(keptKey) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

/** The meaning the reader chose for a keyword. It narrows later searches for it. */
export function keptSense(keyword: string): Sense | undefined {
  const sense = Object.hasOwn(saved(), term(keyword)) ? saved()[term(keyword)] : undefined
  return typeof sense?.label === 'string' && sense.label && typeof sense.query === 'string' ? sense : undefined
}

export function keepSense(keyword: string, sense?: Sense) {
  const { [term(keyword)]: _, ...others } = saved()
  const entries = Object.entries(others).slice(-99)
  if (sense) entries.push([term(keyword), sense])
  try { localStorage.setItem(keptKey, JSON.stringify(Object.fromEntries(entries))) } catch { /* Session only. */ }
}

const clean = (value: unknown, limit: number) => typeof value === 'string'
  ? value.replace(/https?:\/\/\S+|[<>"\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : ''

/** Sorts hits by meaning. Only public titles and excerpts are sent. Undefined while signed out. */
export async function sortSenses(keyword: string, rows: SearchItem[], known: string[], signal: AbortSignal, session?: AiSession) {
  if (!await (session ? session.check() : ai.account())) return
  signal.throwIfAborted()
  const model = await preferredModel()
  const labels = new Map<string, string>()
  const queries = new Map<string, string>()
  const names = [...known]
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize)
    const output = await structuredTurn<Output>('senses', JSON.stringify({ keyword, chosen: keptSense(keyword)?.label, meanings: names,
      results: batch.map((row, id) => ({ id: id + 1, title: row.site === 'x' ? '' : row.title.slice(0, 100), text: row.excerpt.replace(/\s+/g, ' ').slice(0, 180) })) }),
    model, AbortSignal.any([signal, AbortSignal.timeout(90000)]))
    if (!Array.isArray(output?.groups)) throw new Error('Invalid meanings')
    for (const group of output.groups) {
      const label = clean(group?.label, 16)
      if (label && !names.includes(label)) names.push(label)
      if (label && !queries.has(label)) queries.set(label, clean(group.query, 60) || keyword + ' ' + label)
      for (const id of Array.isArray(group?.ids) ? group.ids : []) {
        const row = batch[id - 1]
        if (row && !labels.has(sourceKey(row))) labels.set(sourceKey(row), label || IRRELEVANT)
      }
    }
  }
  return { labels, queries }
}
