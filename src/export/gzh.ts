import { t } from '../i18n'
import { takeHeadingOrdinal } from './headingOrdinal'

const presets = [
  ['moyu-green', t('Mint'), '#059669', '#ecfdf5', t('Tutorials and tool lists')],
  ['red-white', t('Sspai'), '#dc2626', '#fef2f2', t('In-depth analysis and opinion')],
  ['graphite-minimal', t('Graphite'), '#52525b', '#f4f4f5', t('Design and technology')],
  ['zen-whitespace', t('Zen'), '#4a5d52', '#f3f6f4', t('Essays and lifestyle')],
  ['moyu-ticket', t('Receipt'), '#059669', '#e6f6ed', t('Reviews and comparisons')],
  ['olive-journal', t('Olive Notes'), '#1e1f23', '#f5f3e8', t('Newsletters and case studies')],
]
export const gzhThemes = presets.map(([id, name, accent, paper, description]) => ({ id, name, accent, paper, description }))
export type WechatTheme = typeof gzhThemes[number]

// Read the independently licensed, unmodified Skill package as data.
const resources = new Map<string, Promise<string>>()
export function skillFile(path: string) {
  let result = resources.get(path)
  if (!result) {
    result = fetch(import.meta.env.BASE_URL + 'gzh-design/' + path).then(async response => {
      if (!response.ok) throw new Error(t('Could not load WeChat layout assets'))
      const source = await response.text()
      if (/^\s*<!doctype html/i.test(source)) throw new Error(t('Missing layout asset ') + path)
      return source
    }).catch(error => { resources.delete(path); throw error })
    resources.set(path, result)
  }
  return result
}

export function themeLibrary(id: string) { return skillFile('references/theme-' + id + '.md') }

function example(library: string, heading: RegExp, doc: Document) {
  const section = library.split(/(?=^#{2,3} )/m).find(s => heading.test(s.split('\n', 1)[0]))
  const html = section?.match(/^```html\s*\n([\s\S]*?)^```/m)?.[1]
  const box = doc.createElement('template')
  box.innerHTML = html?.trim() ?? ''
  return box.content.firstElementChild as HTMLElement | null
}

// In the two PART templates, align the number with the first line of a wrapped title.
function sizeNumberedHeading(template: HTMLElement) {
  const caption = [...template.querySelectorAll('p')].find(p => p.textContent.trim() === 'PART')
  const number = caption?.previousElementSibling as HTMLElement | null
  const marker = caption?.parentElement
  const row = marker?.parentElement
  const divider = marker?.nextElementSibling as HTMLElement | null
  const column = divider?.nextElementSibling as HTMLElement | null
  const title = column?.querySelector('p')
  if (!caption || !number || !marker || !row || !divider || !column || !title) return

  row.style.alignItems = 'flex-start'
  row.style.columnGap = '8px'
  caption.remove()
  number.style.cssText += ';font-size:23px;line-height:28px;letter-spacing:-0.5px;font-variant-numeric:tabular-nums'
  divider.style.cssText += ';height:22px;margin-top:3px;overflow:hidden'
  column.style.minWidth = '0'
  title.style.cssText += ';font-size:20px;line-height:28px;margin:0;overflow-wrap:anywhere'
}

function renderMarks(article: HTMLElement, underline: string, paper: string) {
  const walker = article.ownerDocument.createTreeWalker(article, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (!text.parentElement?.closest('pre,code,math,a') && /==|\+\+/.test(text.data)) texts.push(text)
  }
  for (const text of texts) {
    const parts = text.data.split(/(==[^=\n]+==|\+\+[^+\n]+\+\+)/g)
    if (parts.length === 1) continue
    text.replaceWith(...parts.map((part, i) => {
      if (i % 2 === 0) return part
      const span = article.ownerDocument.createElement('span')
      span.style.cssText = part.startsWith('==') ? 'background:' + paper : underline
      span.textContent = part.slice(2, -2)
      return span
    }))
  }
}

export function applyGzh(article: HTMLElement, theme: WechatTheme, library: string, index: string) {
  const doc = article.ownerDocument
  const root = example(library, /全局容器/, doc)
  const section = example(library, /章节标题/, doc)
  const sample = example(library, /组件 \d+ 正文段落/, doc)
  if (!root || !section || !sample) throw new Error(t('Incomplete theme library'))
  if (theme.id === 'moyu-green' || theme.id === 'olive-journal') sizeNumberedHeading(section)
  const bodyStyle = (sample.matches('p') ? sample : sample.querySelector('p'))?.style.cssText ?? ''
  article.style.cssText += ';' + root.style.cssText
  article.style.boxSizing = 'border-box'
  article.style.fontSize = '15px'
  const underline = index.split('\n').find(line => line.includes('theme-' + theme.id + '.md'))?.match(/`(border-bottom:[^`]+)`/)?.[1] ?? 'text-decoration:underline'
  for (const p of article.querySelectorAll('p')) p.style.cssText += ';margin:0;' + bodyStyle
  const subsection = example(library, /(?:9c\. subtitle-highlight|组件 6b 子标题|组件 4 小节标题|组件 8 强调标题)/, doc)
  const plainHeadings: Record<string, string> = {
    H1: 'font-size:24px;font-weight:700;margin:24px 0 14px',
    H3: 'font-size:16px;font-weight:700;margin:18px 0 8px',
    H4: 'font-size:15px;font-weight:650;margin:14px 0 6px',
    H5: 'font-size:14px;font-weight:600;margin:12px 0 4px',
    H6: 'font-size:13px;font-weight:500;margin:10px 0 4px',
  }
  for (const h of article.querySelectorAll<HTMLElement>('h1,h3,h4,h5,h6')) {
    if (h.matches('h3') && subsection) {
      if (theme.id === 'moyu-green') {
        h.style.cssText = subsection.style.cssText
        h.style.fontSize = '18px'
        continue
      }
      const block = subsection.cloneNode(true) as HTMLElement
      const slot = [...block.querySelectorAll('[leaf]')].find(el => /\{\{(?:小节标题|子标题|标题文字)\}\}/.test(el.textContent))
      if (slot) {
        slot.parentElement?.setAttribute('role', 'heading')
        slot.parentElement?.setAttribute('aria-level', '3')
        slot.replaceWith(...h.childNodes)
        h.replaceWith(block)
        continue
      }
    }
    h.style.cssText = 'line-height:1.45;' + plainHeadings[h.tagName]
  }
  for (const h of article.querySelectorAll('h2')) {
    const block = section.cloneNode(true) as HTMLElement
    block.style.paddingInline = '0'
    // The upstream section examples reserve space for a whole chapter. Here the
    // body is a sibling, so the outer wrapper alone supplies the chapter gap.
    const previous = h.previousElementSibling as HTMLElement | null
    if (previous?.matches('p')) previous.style.marginBottom = '0'
    block.style.marginTop = previous ? '16px' : '0'
    block.style.marginBottom = '8px'
    const last = block.lastElementChild as HTMLElement | null
    if (last) last.style.marginBottom = '0'
    const number = takeHeadingOrdinal(h)
    for (const leaf of block.querySelectorAll('[leaf]')) {
      const label = leaf.textContent.trim()
      if (/^(?:\{\{(?:01|编号)\}\}|01(?: · CHAPTER ONE)?)$/.test(label)) {
        const marker = leaf.parentElement!
        if (number !== undefined) leaf.textContent = number
        else if (theme.id === 'moyu-green' || theme.id === 'olive-journal') {
          const column = marker.parentElement!
          column.nextElementSibling?.remove() // The vertical rule belongs to the number.
          column.remove()
        } else {
          if (theme.id === 'graphite-minimal' && marker.nextElementSibling) {
            (marker.nextElementSibling as HTMLElement).style.marginTop = '0'
          }
          marker.remove()
        }
      } else if (/^(?:\{\{(?:中文章节标题|中文标题|标题)\}\}|中文章节大标题)$/.test(label)) {
        leaf.parentElement?.setAttribute('role', 'heading')
        leaf.parentElement?.setAttribute('aria-level', '2')
        leaf.replaceWith(...h.childNodes)
      } else if (label.includes('{{')) leaf.parentElement?.remove()
    }
    h.replaceWith(block)
  }
  for (const block of article.querySelectorAll('blockquote')) {
    const template = example(library, /^(?:### 9a\. quote-box|### 8a\. (?:石墨|粉底|居中)|## 组件 \d+ (?:编者按|结论卡片))/, doc)
    block.style.cssText = 'margin:0;' + (template?.style.cssText || 'padding:14px;border-left:3px solid ' + theme.accent)
    const p = template?.matches('p') ? template : template?.querySelector('p')
    if (p) for (const child of block.querySelectorAll('p')) child.style.cssText = p.style.cssText
  }
  renderMarks(article, underline, theme.paper)
  for (const mark of article.querySelectorAll<HTMLElement>('u')) mark.style.cssText = underline + ';text-decoration:none'
  for (const mark of article.querySelectorAll<HTMLElement>('mark,s,del')) mark.style.cssText = 'background:' + theme.paper + ';text-decoration:none;color:inherit'
  for (const code of article.querySelectorAll('pre')) code.style.cssText = 'background:#f6f8fa;color:#24292f;border:1px solid #e1e5ea;padding:13px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px'
  // Keep horizontal scrolling local to each table, including after copying the article.
  for (const table of article.querySelectorAll('table')) {
    let wrap = table.parentElement!
    if (!wrap.classList.contains('table-wrap')) {
      wrap = doc.createElement('section')
      table.replaceWith(wrap)
      wrap.append(table)
    }
    // Phones are too narrow for widths chosen on a page.
    table.querySelector(':scope > colgroup')?.remove()
    table.removeAttribute('data-column-widths')
    wrap.style.cssText = 'max-width:100%;overflow-x:auto'
    table.style.cssText = 'width:max-content;min-width:100%;max-width:none;border-collapse:collapse;table-layout:auto'
  }
  for (const cell of article.querySelectorAll<HTMLElement>('td,th')) cell.style.cssText = 'padding:6px;border:1px solid #d4d4d4;max-width:18em;overflow-wrap:break-word'
  for (const p of article.querySelectorAll<HTMLElement>('td p,th p,li p')) p.style.cssText += ';padding:0;margin:0'
}
