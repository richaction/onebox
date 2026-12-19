import { t } from '../../i18n'
// WeWrite's ::: article components, adapted to the already parsed Onebox document.
// Split inline nodes at soft/hard breaks while retaining their marks and image attachments.
import type { WechatTheme } from '../gzh'

interface Line { content: DocumentFragment; paragraph: Element; top: Element; text: string; reply: boolean; literal: boolean }
const opening = /^:::(steps|timeline|label|quote|pullquote|callout|dialogue|highlight|summary)(?:[ \t]+(\w+))?$/

function linesOf(paragraph: Element, top: Element): Line[] {
  const doc = paragraph.ownerDocument
  const fragments = [doc.createDocumentFragment()]
  function visit(node: Node, marks: Element[]) {
    function append(child: Node) {
      for (let i = marks.length - 1; i >= 0; i--) {
        const wrapper = marks[i].cloneNode(false)
        wrapper.appendChild(child)
        child = wrapper
      }
      fragments[fragments.length - 1].append(child)
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const parts = (node.nodeValue ?? '').split('\n')
      parts.forEach((text, index) => {
        if (index) fragments.push(doc.createDocumentFragment())
        if (text) append(doc.createTextNode(text))
      })
    } else if (node.nodeName === 'BR') {
      fragments.push(doc.createDocumentFragment())
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element
      if (!el.textContent?.includes('\n') && !el.querySelector('br')) append(el.cloneNode(true))
      else for (const child of el.childNodes) visit(child, [...marks, el])
    }
  }
  for (const child of paragraph.childNodes) visit(child, [])
  return fragments.map(content => ({ content, paragraph, top, text: content.textContent.trim(),
    reply: !!paragraph.closest('blockquote'), literal: !content.firstElementChild }))
}

function component(doc: Document, type: string, variant: string, lines: Line[], theme: WechatTheme) {
  const primary = theme.accent
  function section(css: string, parent?: HTMLElement) {
    const el = doc.createElement('section')
    el.style.cssText = css
    parent?.append(el)
    return el
  }
  const box = section('margin:20px 0;line-height:1.75')
  const rows = lines.filter(line => line.text || line.content.querySelector('img,math'))
  const notes: Record<string, [string, string, string]> = {
    tip: [t('Tip'), '#047857', '#ecfdf5'], info: [t('Info'), '#1d4ed8', '#eff6ff'],
    warning: [t('Caution'), '#92400e', '#fffbeb'], danger: [t('Warning'), '#b91c1c', '#fef2f2'],
  }
  if (type === 'callout') {
    const [name, ink, paper] = notes[variant] ?? notes.info
    box.style.cssText += ';padding:14px 16px;border-radius:4px;background:' + paper + ';color:#333;border-left:4px solid ' + ink
    section('font-weight:700;color:' + ink, box).textContent = name
  } else if (type === 'summary' || type === 'highlight') {
    const bg = type === 'summary' ? '#e8f5f0' : '#fef7e8'
    box.style.cssText += ';padding:18px 20px;border-radius:6px;color:#303936;background:' + bg
  } else if (type === 'quote') {
    box.style.cssText += ';font-size:18px;font-style:italic;padding:14px 18px;background:' + theme.paper + ';border-left:4px solid ' + primary
  } else if (type === 'pullquote') {
    box.style.cssText += ';text-align:center;padding:0 20px;font-size:18px;font-weight:600'
    section('font-size:30px;line-height:1;color:' + primary, box).textContent = '“'
  } else if (type === 'label') {
    box.style.cssText += variant === 'pill'
      ? ';display:table;padding:3px 14px;border-radius:100px;color:#fff;font-weight:700;background:' + primary
      : ';padding-left:10px;font-weight:700;border-left:4px solid ' + primary
  }
  rows.forEach((line, i) => {
    let row = section('', box)
    if (type === 'steps') {
      row.style.cssText = 'display:flex;align-items:flex-start;margin:0 0 12px'
      const number = section('flex:none;width:22px;line-height:22px;text-align:center;border-radius:50%;font-size:13px;color:white;margin-right:10px;background:' + primary, row)
      number.textContent = String(i + 1)
      row = section('min-width:0;flex:1', row)
    } else if (type === 'timeline') {
      row.style.cssText = 'padding:0 0 13px 12px;border-left:2px solid ' + primary
      const dot = doc.createElement('span')
      dot.textContent = '●'
      dot.style.cssText = 'display:inline-block;margin-left:-18px;margin-right:7px;color:' + primary
      row.append(dot)
    } else if (type === 'dialogue') {
      row.style.cssText = 'width:fit-content;max-width:82%;padding:8px 13px;border-radius:12px;margin:8px 0;' +
        (line.reply ? 'margin-left:auto;background:' + primary + ';color:white' : 'background:#f3f4f6;color:#333')
    } else if (type === 'highlight' || type === 'summary') {
      row.style.cssText = i === 0 ? 'font-weight:700' : 'margin-top:6px'
    }
    row.append(line.content)
  })
  return box
}

export function renderComponents(article: HTMLElement, theme: WechatTheme) {
  if (!article.textContent?.includes(':::')) return
  const doc = article.ownerDocument
  // Unrelated blocks remain intact. Only paragraphs touched by a matched fence need rebuilding.
  const lines: (Line | Element)[] = []
  for (const top of article.children) {
    if (top.matches('p')) {
      lines.push(...linesOf(top, top))
    } else if (top.matches('blockquote,ol,ul') && !top.querySelector('pre,table,h1,h2,h3,h4,h5,h6')) {
      const paragraphs = top.querySelectorAll('p')
      if (paragraphs.length) for (const p of paragraphs) lines.push(...linesOf(p, top))
      else lines.push(top)
    } else lines.push(top)
  }
  const replacements = new Map<number, { end: number; block: Element }>()
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i]
    if ('nodeType' in first || !first.literal || !first.top.matches('p')) continue
    const match = opening.exec(first.text)
    if (!match) continue
    const body: Line[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if ('nodeType' in line || line.literal && opening.test(line.text)) break
      if (line.literal && line.text === ':::') {
        if (body.length) replacements.set(i, { end: j, block: component(doc, match[1], match[2], body, theme) })
        i = j
        break
      }
      body.push(line)
    }
  }
  if (!replacements.size) return
  const output = doc.createDocumentFragment()
  for (let i = 0; i < lines.length;) {
    const replacement = replacements.get(i)
    if (replacement) {
      output.append(replacement.block)
      i = replacement.end + 1
      continue
    }
    const first = lines[i]
    if ('nodeType' in first) {
      output.append(first)
      i++
      continue
    }
    const previous = lines[i - 1]
    const start = i
    const top = first.top
    const parents = new Map<Element, Element>()
    function wrap(source: Element): Element {
      const known = parents.get(source)
      if (known) return known
      const copy = source.cloneNode(false) as Element
      parents.set(source, copy)
      if (source !== top) wrap(source.parentElement!).append(copy)
      return copy
    }
    while (i < lines.length && !replacements.has(i)) {
      const line = lines[i]
      if ('nodeType' in line || line.top !== top) break
      i++
    }
    const next = lines[i]
    const partial = previous && !('nodeType' in previous) && previous.top === top
      || next && !('nodeType' in next) && next.top === top
    if (!partial) output.append(top)
    else {
      for (const line of lines.slice(start, i) as Line[]) {
        const p = wrap(line.paragraph)
        if (p.hasChildNodes()) p.append('\n')
        p.append(line.content)
      }
      output.append(wrap(top))
    }
  }
  article.replaceChildren(output)
}
