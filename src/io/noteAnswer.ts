import { isPrivate } from '../core/aiPrivacy'
import { findQuote } from '../core/noteQuote'
import type { NoteQuery } from '../core/noteSearch'
import { ai } from './ai'
import { knowledge, type FoundPassage } from './knowledge'
import { preferredModel, structuredTurn } from './structuredTurn'

export interface NoteSource { passage: FoundPassage; from: number; to: number }
export interface NoteAnswer {
  paragraphs: { text: string; sources: NoteSource[] }[]
  /** What the notes do not say about the question. */
  missing: string
  /** Everything that was sent to GPT. */
  sent: FoundPassage[]
  /** Matching notes left out because the user keeps them from the AI. */
  withheld: number
  /** Statements left out because their quotes are not in the notes. */
  dropped: number
}
export type AskStage = 'terms' | 'reading' | 'again'

type Output = { paragraphs: { text: string; citations: { id: number; quote: string }[] }[]; missing: string; more: string[] }

const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
const cleanTerms = (value: unknown, limit: number) => strings(value).map(term => term.replace(/\s+/g, ' ').trim())
  .filter(term => term && term.length <= 40).slice(0, limit)

/** Keeps only statements whose quotes really are in the passages they name. */
export function verify(output: Output, sent: FoundPassage[]) {
  const paragraphs: NoteAnswer['paragraphs'] = []
  let dropped = 0
  for (const paragraph of Array.isArray(output?.paragraphs) ? output.paragraphs : []) {
    if (typeof paragraph?.text !== 'string' || !paragraph.text.trim()) continue
    const sources: NoteSource[] = []
    for (const citation of Array.isArray(paragraph.citations) ? paragraph.citations : []) {
      if (typeof citation?.quote !== 'string') continue
      // A right quote with a wrong number still proves the statement.
      const named = sent[citation.id - 1]
      for (const passage of named ? [named, ...sent.filter(other => other !== named)] : sent) {
        const at = findQuote(passage.hit.text, citation.quote)
        if (!at) continue
        if (!sources.some(source => source.passage === passage && source.from === at.from)) sources.push({ passage, ...at })
        break
      }
    }
    if (sources.length) paragraphs.push({ text: paragraph.text.trim(), sources })
    else dropped++
  }
  return { paragraphs, dropped }
}

/** Answers a question from the notes: search words, local search, then an answer from the best passages only. */
export async function askNotes(question: string, scope: NoteQuery & { folder?: string }, signal: AbortSignal,
  onStage: (stage: AskStage, sent: FoundPassage[]) => void): Promise<NoteAnswer | 'signedOut'> {
  if (!await ai.account()) return 'signedOut'
  signal.throwIfAborted()
  const limit = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  const model = await preferredModel()
  const now = new Date()
  const today = now.toLocaleDateString('sv')
  onStage('terms', [])
  const plan = await structuredTurn<{ terms: string[] }>('notequeries', JSON.stringify({ question, today }), model, limit)
  const searched = [...new Set([...scope.terms.map(term => term.text), ...cleanTerms(plan?.terms, 20)])]

  const sent: FoundPassage[] = []
  const withheld = new Set<string>()
  let room = 28_000
  const collect = async (terms: string[]) => {
    const before = sent.length
    if (terms.length) {
      for (const passage of await knowledge.passages({ ...scope, terms: terms.map(text => ({ text, exact: false })) })) {
        if (isPrivate(passage.path, passage.root)) { withheld.add(passage.path); continue }
        if (sent.some(other => other.hit.id === passage.hit.id)) continue
        if (passage.hit.text.length > room || sent.length - before >= 40) continue
        room -= passage.hit.text.length
        sent.push(passage)
      }
    }
    signal.throwIfAborted()
    return sent.length > before
  }
  const answer = (final: boolean) => structuredTurn<Output>('noteanswer', JSON.stringify({
    question, today, final, searched,
    passages: sent.map(({ name, modified, hit }, index) => ({
      id: index + 1, note: name, section: hit.trail, edited: new Date(modified).toLocaleDateString('sv'), text: hit.text,
    })),
  }), model, limit)

  if (!await collect(searched)) return { paragraphs: [], missing: '', sent, withheld: withheld.size, dropped: 0 }
  onStage('reading', [...sent])
  let output = await answer(false)
  // The passages may use other words for the subject. Search once more with those.
  const more = cleanTerms(output?.more, 8).filter(term => !searched.includes(term))
  if (more.length && (output.missing || !verify(output, sent).paragraphs.length)) {
    room += 10_000
    searched.push(...more)
    if (await collect(more)) {
      onStage('again', [...sent])
      output = await answer(true)
    }
  }
  return { ...verify(output, sent), missing: typeof output?.missing === 'string' ? output.missing.trim() : '', sent, withheld: withheld.size }
}
