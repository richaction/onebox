import type { Node } from '@tiptap/pm/model'
import { summarizeDocument } from './documentOutline'

export interface SearchTerm { text: string; exact: boolean }
export interface NoteQuery { terms: SearchTerm[]; path: string[]; after?: number; before?: number }

/** Where a search result is inside its note. */
export interface NotePlace { heading: string; nth: number; term: string; context: string }

/** The first moment of a day, month or year such as 2026-12, or of the one after it. */
function day(text: string, next: boolean) {
  const [, year, month, date] = text.match(/^(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?$/) ?? []
  if (!year) return
  const step = next ? 1 : 0
  const time = date ? new Date(+year, +month - 1, +date + step)
    : month ? new Date(+year, +month - 1 + step, 1) : new Date(+year + step, 0, 1)
  return time.getTime()
}

const field = /(folder|after|before)[:：](?:"([^"]*)"?|(\S*))/giu

/** The input without its filters, as a question for the AI. */
export const questionOf = (input: string) => input.replace(/[“”„]/g, '"').replace(field, ' ').replace(/\s+/g, ' ').trim()

export function parseNoteQuery(input: string): NoteQuery {
  const query: NoteQuery = { terms: [], path: [] }
  const text = input.replace(/[“”„]/g, '"')
  for (const [part, field, quotedValue, value, quoted] of text.matchAll(/(folder|after|before)[:：](?:"([^"]*)"?|(\S*))|"([^"]*)"|[^\s"]+/giu)) {
    if (field) {
      const wanted = (quotedValue ?? value).trim()
      if (field.toLowerCase() === 'folder') { if (wanted) query.path.push(wanted) }
      // before: includes the day itself. A date still being typed does not filter yet.
      else if (field.toLowerCase() === 'after') query.after = day(wanted, false) ?? query.after
      else query.before = day(wanted, true) ?? query.before
    } else {
      const term = (quoted ?? part).trim()
      if (/[\p{L}\p{N}]/u.test(term)) query.terms.push({ text: term, exact: quoted !== undefined })
    }
  }
  return query
}

const latin = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)

/** The parts of a text that the index matched: Chinese anywhere, other words from their beginning. */
export function findTerms(text: string, terms: SearchTerm[]) {
  const found: { from: number; to: number }[] = []
  for (const term of terms) {
    const pattern = new RegExp(term.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu')
    for (const match of text.matchAll(pattern)) {
      const from = match.index
      const to = from + match[0].length
      if (latin(text[from]) && latin(text[from - 1])) continue
      if (term.exact && latin(text[to - 1]) && latin(text[to])) continue
      found.push({ from, to })
    }
  }
  found.sort((a, b) => a.from - b.from || b.to - a.to)
  return found.filter((part, index) => !index || part.from >= Math.max(...found.slice(Math.max(0, index - 8), index).map(other => other.to)))
}

export function markTerms(text: string, terms: SearchTerm[]) {
  const parts: { text: string; hit: boolean }[] = []
  let at = 0
  for (const { from, to } of findTerms(text, terms)) {
    if (from > at) parts.push({ text: text.slice(at, from), hit: false })
    parts.push({ text: text.slice(from, to), hit: true })
    at = to
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false })
  return parts
}

/** One or two lines of a passage around its first match. */
export function excerpt(text: string, terms: SearchTerm[], length = 110) {
  const first = findTerms(text, terms)[0]?.from ?? 0
  const from = first > 28 ? first - 20 : 0
  return (from ? '…' : '') + text.slice(from, from + length).replace(/\s+/g, ' ').trim() + (from + length < text.length ? '…' : '')
}

export function placeOf(hit: { heading: string; nth: number; text: string }, terms: SearchTerm[]): NotePlace {
  const { heading, nth, text } = hit
  const match = findTerms(text, terms)[0]
  if (match) {
    return { heading, nth, term: text.slice(match.from, match.to), context: text.slice(match.from, Math.max(match.to, match.from + 32)).split(/[\n\t]/)[0].trimEnd() }
  }
  const title = findTerms(heading, terms)[0]
  return { heading, nth, term: title ? heading.slice(title.from, title.to) : '', context: '' }
}

/** Finds that place in the open document. Falls back to its heading, then to the beginning. */
export function locate(doc: Node, place: NotePlace) {
  const section = summarizeDocument(doc).headings.filter(({ title }) => title.replace(/\s+/g, ' ') === place.heading)[place.nth]?.pos ?? 0
  let found: number | undefined
  if (place.context) doc.descendants((node, pos) => {
    if (found !== undefined) return false
    if (!node.isTextblock) return true
    if (pos < section) return false
    const at = node.textBetween(0, node.content.size, '', '\ufffc').indexOf(place.context)
    if (at >= 0) found = pos + 1 + at
    return false
  })
  return found ?? section
}
