// Shows the text of an article. It comes from the web, so nothing of its HTML is taken over: every element is
// made here from a short list, with only the attributes that are named here.
import { codeLanguage } from '../core/codeLanguages'
import { showExpandedPreview } from '../core/expandedPreview'
import { byline } from '../core/reader'
import { t } from '../i18n'

const inline = new Set(['strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'sub', 'sup', 'mark', 'small', 'kbd', 'q', 'cite', 'abbr', 'time'])
const lists = new Set(['ul', 'ol', 'dl'])
const items = new Set(['li', 'dt', 'dd'])
const blocks = 'p, h1, h2, h3, h4, h5, h6, ul, ol, dl, blockquote, pre, table, figure, hr, details, iframe, video'
const flat = (text: string | null | undefined) => (text ?? '').replace(/[\s\u200b\ufeff]+/g, ' ').trim()
const address = (value: string | null, schemes: RegExp) => {
  try { const url = new URL(value ?? ''); return schemes.test(url.protocol) ? url.href : undefined } catch { return undefined }
}
const make = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', ...children: (Node | string)[]) => {
  const made = document.createElement(name)
  if (className) made.className = className
  made.append(...children)
  return made
}

/** `open` shows an address in the browser. */
export function articleBody(html: string, title: string, open: (url: string) => void) {
  const source = new DOMParser().parseFromString(html, 'text/html').body
  // Their text is not for readers.
  for (const other of source.querySelectorAll('script, style, noscript, template, svg, math, object, form, title')) other.remove()
  const codes: { code: HTMLElement; language?: string }[] = []

  function image(from: Element) {
    const src = address(from.getAttribute('src'), /^https:$/)
    if (!src || ['width', 'height'].some(side => { const size = Number(from.getAttribute(side)); return size > 0 && size < 40 })) return
    // Whoever wrote it is named above. Their portrait would open as the largest picture.
    if (/\bavatar\b|头像/i.test(from.getAttribute('alt') ?? '') || /gravatar\.com|[/_-]avatars?[/_.-]/i.test(src)) return
    const made = make('img')
    made.alt = from.getAttribute('alt') ?? ''
    made.loading = 'lazy'
    made.decoding = 'async'
    made.referrerPolicy = 'no-referrer'
    made.onerror = () => { (made.closest('figure') ?? made).remove() }
    made.src = src
    return made
  }
  /** Pictures open large, unless they are a link to somewhere else. */
  function zoom(made: HTMLImageElement) {
    if (made.closest('a')) return made
    const button = make('button', 'reader-zoom', made)
    button.type = 'button'
    button.setAttribute('aria-label', made.alt || t('Image preview'))
    button.onclick = () => showExpandedPreview(button, 'image', target => {
      const large = make('img')
      large.src = made.src
      large.alt = made.alt
      large.referrerPolicy = 'no-referrer'
      target.append(large)
    }, () => {})
    return button
  }

  function words(node: Node): Node[] {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ? [document.createTextNode(node.textContent.replace(/[\u200b\ufeff]/g, ''))] : []
    if (!(node instanceof Element)) return []
    const name = node.localName
    if (name === 'br') return [make('br')]
    if (name === 'img') { const made = image(node); return made ? [made] : [] }
    const children = [...node.childNodes].flatMap(words)
    if (name === 'a') {
      const href = address(node.getAttribute('href'), /^(?:https?|mailto):$/)
      // Marks beside a heading that link to the heading itself.
      if (/^[#¶§]$/.test(flat(node.textContent))) return []
      if (!href || !children.length) return children
      const link = make('a', '', ...children)
      link.href = href
      link.title = href
      link.onclick = event => { event.preventDefault(); open(href) }
      return [link]
    }
    if (name === 'code') return [make('code', '', node.textContent ?? '')]
    if (!inline.has(name) || !children.length) return children
    const made = document.createElement(name)
    made.append(...children)
    return [made]
  }

  const isBlock = (node: Node): node is Element => node instanceof Element && (node.matches(blocks) || !!node.querySelector(blocks))
  const hasContent = (nodes: Node[]) => nodes.some(node => flat(node.textContent) || (node instanceof Element && (node.localName === 'img' || !!node.querySelector('img'))))

  function paragraph(nodes: Node[]): Node[] {
    const out: Node[] = []
    let run: Node[] = []
    const flush = () => {
      const isBreak = (node?: Node) => node instanceof Element ? node.localName === 'br' : !flat(node?.textContent)
      while (run.length && isBreak(run[0])) run.shift()
      while (run.length && isBreak(run.at(-1))) run.pop()
      if (hasContent(run)) {
        const pictures = run.filter(node => node instanceof HTMLImageElement)
        // Pictures alone in a paragraph stand by themselves.
        if (pictures.length && run.every(node => node instanceof HTMLImageElement || !flat(node.textContent))) out.push(...pictures.map(picture => make('figure', '', zoom(picture as HTMLImageElement))))
        else out.push(make('p', '', ...run))
      }
      run = []
    }
    for (const [i, node] of nodes.entries()) {
      const next = nodes[i + 1]
      // Two line breaks were meant as a new paragraph.
      if (node instanceof HTMLBRElement && next instanceof HTMLBRElement) flush()
      else run.push(node)
    }
    flush()
    return out
  }

  /** The blocks in an element. Text that stands loose between them becomes paragraphs. */
  function parts(from: Element): Node[] {
    const out: Node[] = []
    let loose: Node[] = []
    const flush = () => { out.push(...paragraph(loose)); loose = [] }
    for (const child of from.childNodes) {
      if (!isBlock(child)) {
        // Neighbouring containers without blocks of their own are lines, not one long line.
        const container = child instanceof Element && /^(?:div|section|article|center|header|main)$/.test(child.localName)
        if (container) flush()
        loose.push(...words(child))
        if (container) flush()
        continue
      }
      flush()
      out.push(...block(child))
    }
    flush()
    return out
  }

  function block(from: Element): Node[] {
    const name = from.localName
    if (/^h[1-6]$/.test(name)) {
      if (flat(from.textContent).toLowerCase() === flat(title).toLowerCase()) return []
      const children = [...from.childNodes].flatMap(words)
      // The title above is the only first level.
      return flat(from.textContent) ? [make(name === 'h1' ? 'h2' : name as 'h2', '', ...children)] : hasContent(children) ? paragraph(children) : []
    }
    if (name === 'p') return from.querySelector(blocks) ? parts(from) : paragraph([...from.childNodes].flatMap(words))
    if (name === 'hr') return [make('hr')]
    if (name === 'pre') {
      for (const line of from.querySelectorAll('br')) line.replaceWith('\n')
      const rows = [...from.querySelectorAll('code')]
      const text = (rows.length > 1 ? rows.map(row => row.textContent).join('\n') : from.textContent ?? '').replace(/^\n+|\s+$/g, '')
      if (!text) return []
      const code = make('code', '', text)
      const language = /(?:language|lang)-([\w+#-]+)/.exec(from.className + ' ' + (rows[0]?.className ?? ''))?.[1]
      codes.push({ code, language })
      const copy = make('button', 'reader-copy', t('Copy'))
      copy.type = 'button'
      copy.onclick = () => { void navigator.clipboard.writeText(text).then(() => { copy.textContent = t('Copied'); setTimeout(() => { copy.textContent = t('Copy') }, 1500) }).catch(() => {}) }
      return [make('div', 'reader-code', make('pre', '', code), copy)]
    }
    if (name === 'table') {
      const table = make('table')
      for (const row of (from as HTMLTableElement).querySelectorAll('tr')) {
        const line = make('tr')
        for (const cell of row.querySelectorAll(':scope > td, :scope > th')) {
          const made = make(cell.localName as 'td', '', ...isBlock(cell) && cell.querySelector(blocks) ? parts(cell) : [...cell.childNodes].flatMap(words))
          for (const side of ['colspan', 'rowspan']) { const size = Number(cell.getAttribute(side)); if (size > 1 && size < 50) made.setAttribute(side, String(size)) }
          line.append(made)
        }
        if (line.childNodes.length) table.append(line)
      }
      // One cell was used for the layout only.
      const cells = table.querySelectorAll('td, th')
      if (cells.length === 1) return [...cells[0].childNodes].some(node => node instanceof Element && node.matches(blocks)) ? [...cells[0].childNodes] : paragraph([...cells[0].childNodes])
      return cells.length ? [make('div', 'reader-table', table)] : []
    }
    if (name === 'figure') {
      const caption = from.querySelector('figcaption')
      const text = caption && flat(caption.textContent) ? make('figcaption', '', ...[...caption.childNodes].flatMap(words)) : undefined
      caption?.remove()
      const pictures = [...from.querySelectorAll('img')].flatMap(picture => image(picture) ?? [])
      if (!pictures.length || from.querySelector('pre, table, blockquote, video, iframe')) return [...parts(from), ...text ? [make('p', '', ...text.childNodes)] : []]
      return [make('figure', '', ...pictures.map(zoom), ...text ? [text] : [])]
    }
    if (name === 'video') {
      const src = address(from.getAttribute('src') ?? from.querySelector('source')?.getAttribute('src') ?? null, /^https:$/)
      if (!src) return []
      const video = make('video')
      video.controls = true
      video.preload = 'none'
      video.src = src
      const poster = address(from.getAttribute('poster'), /^https:$/)
      if (poster) video.poster = poster
      return [make('figure', '', video)]
    }
    if (name === 'iframe') {
      // Pages of others are not run inside of Onebox.
      const src = address(from.getAttribute('src'), /^https:$/)
      if (!src) return []
      const link = make('a', 'reader-embed', '▶ ' + t('Open the embedded content on {0}', new URL(src).hostname.replace(/^www\./, '')))
      link.href = src
      link.onclick = event => { event.preventDefault(); open(src) }
      return [make('p', '', link)]
    }
    if (lists.has(name) || name === 'blockquote' || name === 'details') {
      const made = document.createElement(name)
      if (name === 'ol') { const start = Number(from.getAttribute('start')); if (start > 1) (made as HTMLOListElement).start = start }
      if (lists.has(name)) {
        for (const child of from.children) {
          if (!items.has(child.localName)) { made.append(...lists.has(child.localName) ? block(child) : []); continue }
          const content = child.querySelector(blocks) ? parts(child) : [...child.childNodes].flatMap(words)
          if (hasContent(content)) made.append(make(child.localName as 'li', '', ...content))
        }
      } else {
        const summary = name === 'details' ? from.querySelector(':scope > summary') : null
        if (summary) { made.append(make('summary', '', flat(summary.textContent))); summary.remove() }
        made.append(...parts(from))
      }
      return flat(made.textContent) || made.querySelector('img') ? [made] : []
    }
    return parts(from)
  }

  const body = document.createDocumentFragment()
  const made = parts(source)
  // What the heading above the text says already.
  while (made.length > 1 && made[0].nodeName === 'P' && !(made[0] as Element).querySelector('img') && (flat(made[0].textContent).toLowerCase() === flat(title).toLowerCase() || !flat(made[0].textContent).replace(byline, ''))) made.shift()
  body.append(...made)
  return { body, highlight: () => color(codes) }
}

/** Colours the code once it is on the page. Without it the code is plain, and just as readable. */
async function color(codes: readonly { code: HTMLElement; language?: string }[]) {
  if (!codes.length) return
  const { highlightCode } = await import('../core/codeTokens')
  for (const { code, language } of codes.slice(0, 40)) {
    const text = code.textContent ?? ''
    if (!code.isConnected || text.length > 20000) continue
    const { tokens } = await highlightCode({ language: codeLanguage(language).id, text })
    if (!tokens.length || !code.isConnected) continue
    const colored: (Node | string)[] = []
    let at = 0
    for (const [from, to, tone] of tokens) {
      const part = make('span', '', text.slice(from, to))
      part.dataset.tone = tone
      colored.push(text.slice(at, from), part)
      at = to
    }
    code.replaceChildren(...colored, text.slice(at))
  }
}

/** The stored text of a post without structure, as paragraphs and headings. */
export function plainBody(text: string) {
  const body = document.createDocumentFragment()
  for (const line of text.split(/\n+/)) {
    const heading = /^(#{1,6}) (.+)$/.exec(line)
    if (heading) body.append(make(heading[1].length > 2 ? 'h3' : 'h2', '', heading[2]))
    else if (line.trim()) body.append(make('p', '', line.trim()))
  }
  return body
}
