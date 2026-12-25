import type { NotePlace } from './noteSearch'

const plain = (char: string) => char.normalize('NFKC').toLowerCase().replace(/[“”„«»「」『』]/gu, '"').replace(/[‘’]/gu, "'").replace(/[‐-―]/gu, '-')

/** Reduces a text to what a quote must share with it, remembering where every character was. */
function reduce(text: string) {
  let reduced = ''
  const at: number[] = []
  let index = 0
  for (const char of text) {
    for (const part of plain(char)) {
      if (/[\s\u200b-\u200d\ufeff*`]/u.test(part)) continue
      reduced += part
      for (let i = 0; i < part.length; i++) at.push(index)
    }
    index += char.length
  }
  return { reduced, at }
}

/** Where a passage contains a quote word for word. Undefined when it does not. */
export function findQuote(text: string, quote: string): { from: number; to: number } | undefined {
  const wanted = reduce(quote.replace(/^[\s.…"“”「」]+|[\s.…"“”「」]+$/gu, '')).reduced
  const { reduced, at } = reduce(text)
  if (wanted.length < Math.min(4, reduced.length) || !wanted) return
  const start = reduced.indexOf(wanted)
  if (start < 0) return
  const last = at[start + wanted.length - 1]
  return { from: at[start], to: last + (text.codePointAt(last)! > 0xffff ? 2 : 1) }
}

/** The place of a quote in its document. Lines and table cells are separate there, so the longest one stands for it. */
export function quotePlace(hit: { heading: string; nth: number; text: string }, { from, to }: { from: number; to: number }): NotePlace {
  const part = hit.text.slice(from, to).split(/[\n\t]/).map(line => line.trim()).sort((a, b) => b.length - a.length)[0].slice(0, 40).trim()
  return { heading: hit.heading, nth: hit.nth, term: part, context: part }
}
