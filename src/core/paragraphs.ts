/** How much of a line a text takes, in Chinese characters. */
const width = (text: string) => [...text.trim()].reduce((sum, letter) => sum + (letter.codePointAt(0)! < 0x2e80 ? .5 : 1), 0)
/** About one line of the page. Lines that are longer on average are paragraphs, shorter ones a list or a poem. */
const prose = 36

/** Many write paragraphs with a mere line break between them. Those become paragraphs like all others. */
export function splitParagraphs(body: Element) {
  for (const block of body.querySelectorAll('p, div')) {
    if (!block.querySelector(':scope > br') || block.querySelector('p, div, ul, ol, dl, table, pre, blockquote, figure, h1, h2, h3, h4, h5, h6, hr, section, article')) continue
    const lines: Node[][] = [[]]
    /** Whether an empty line comes before the line of this number. */
    const apart = new Set<number>()
    for (const node of [...block.childNodes]) {
      if (node.nodeName !== 'BR') { if (lines.at(-1)!.length || node.textContent!.trim() || node.nodeType === 1) lines.at(-1)!.push(node) }
      else if (lines.at(-1)!.length) lines.push([])
      else if (lines.length > 1) apart.add(lines.length - 1)
    }
    if (!lines.at(-1)!.length) lines.pop()
    const written = lines.map(line => width(line.map(node => node.textContent).join(''))).filter(Boolean)
    const long = written.length > 1 && written.reduce((sum, size) => sum + size, 0) / written.length >= prose
    if (!long && !apart.size) continue
    const parts: HTMLElement[] = []
    for (const [i, line] of lines.entries()) {
      if (!i || long || apart.has(i)) parts.push(block.ownerDocument.createElement('p'))
      else parts.at(-1)!.append(block.ownerDocument.createElement('br'))
      parts.at(-1)!.append(...line)
    }
    block.replaceWith(...parts)
  }
}
