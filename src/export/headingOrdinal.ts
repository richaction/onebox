// Require a chapter marker or list punctuation. Bare digits may be a year,
// a measurement, or part of the title itself.
const numeral = '[0-9０-９]+|[零〇一二三四五六七八九十百千]+'
const prefix = new RegExp(
  '^\\s*(?:第(' + numeral + ')[章节篇][、:：]?|[（(](' + numeral + ')[）)]|(' + numeral + ')(?:[、）)]|[.．](?![0-9０-９.．])))\\s*',
  'u',
)

function decimalOrdinal(token: string) {
  const digits = token.normalize('NFKC').replace(/[零〇一二三四五六七八九]/gu, digit =>
    String('零一二三四五六七八九'.indexOf(digit === '〇' ? '零' : digit)))
  if (/^\d+$/.test(digits)) return digits.replace(/^0+(?=\d)/, '').padStart(2, '0')
  const parts = /^(?:([1-9])千)?0?(?:([1-9])百)?0?(?:(\d?)十)?([1-9])?$/.exec(digits)
  if (!parts) return
  const [, thousands, hundreds, tens, ones] = parts
  const value = Number(thousands ?? 0) * 1000 + Number(hundreds ?? 0) * 100 +
    (tens === undefined ? 0 : Number(tens || 1) * 10) + Number(ones ?? 0)
  return String(value).padStart(2, '0')
}

// Called on the detached export document. Preserve inline markup around the
// remaining title even if the prefix spans multiple formatted text nodes.
export function takeHeadingOrdinal(heading: HTMLElement) {
  const text = heading.textContent
  const match = prefix.exec(text)
  if (!match || !text.slice(match[0].length).trim()) return
  const ordinal = decimalOrdinal(match[1] ?? match[2] ?? match[3])
  if (ordinal === undefined) return

  const doc = heading.ownerDocument
  const walker = doc.createTreeWalker(heading, NodeFilter.SHOW_TEXT)
  let remaining = match[0].length
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (remaining <= node.length) {
      const range = doc.createRange()
      range.selectNodeContents(heading)
      range.setEnd(node, remaining)
      if (range.cloneContents().querySelector('img,br,code,math')) return
      range.deleteContents()
      return ordinal
    }
    remaining -= node.length
  }
}
