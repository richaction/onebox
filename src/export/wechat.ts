import { t } from '../i18n'
import { createGalleryComposer } from './wechatGalleryCache'
import type { Node as DocNode } from '@tiptap/pm/model'

import { groupWechatImages } from './wechatGallery'
import { taskRow } from './wechatTasks'
import { applyGzh, type WechatTheme } from './gzh'
import { addReferences, wrapPasteText } from './wewrite/paste'
import { renderComponents } from './wewrite/blocks'

export { gzhThemes as wechatThemes, type WechatTheme } from './gzh'

export async function wechatImagePng(src: string) {
  const image = new Image()
  image.src = src
  await image.decode()
  const canvas = document.createElement('canvas')
  const scale = Math.min(src.startsWith('data:image/svg+xml') ? 2 : 1, 2400 / Math.max(image.naturalWidth, image.naturalHeight))
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error(t('Could not generate image'))), 'image/png'))
}

export async function prepareWechat(doc: DocNode, title: string, readImage: (href: string) => Promise<Blob>,
  compose = createGalleryComposer(), signal?: AbortSignal) {
  const { dataUrl, prepareExport } = await import('./document')
  const { body } = await prepareExport(doc, title, readImage, { keepRemoteImages: true, layoutImages: body => groupWechatImages(body, compose, signal) })
  for (const img of body.querySelectorAll('img')) {
    if (img.src.startsWith('data:image/svg+xml')) img.src = await dataUrl(await wechatImagePng(img.src))
  }
  return body
}

function circledNumber(value: number) {
  if (value === 0) return '⓪'
  if (value >= 1 && value <= 20) return String.fromCodePoint(0x2460 + value - 1)
  if (value >= 21 && value <= 35) return String.fromCodePoint(0x3251 + value - 21)
  if (value >= 36 && value <= 50) return String.fromCodePoint(0x32b1 + value - 36)
  return undefined
}

// Materialize the editor's markers: generated CSS counters do not travel with a clipboard fragment.
function formatLists(root: HTMLElement, accent: string) {
  const doc = root.ownerDocument
  const chars = Number(root.style.getPropertyValue('--md-marker-chars')) || 2
  const indent = Math.max(2, chars) * .56 + .25
  for (const list of [...root.querySelectorAll('ul,ol')].reverse()) {
    const section = doc.createElement('section')
    const nested = !!list.closest('li')
    const ordered = list.tagName === 'OL'
    let index = Number(list.getAttribute('start') ?? 1)
    const last = index + list.children.length - 1
    const drawn = ordered && (index < 0 || last > 50)
    const digits = Math.max(String(index).length, String(last).length)
    const markerWidth = drawn ? Math.max(indent, digits * .55 + .85) : indent
    for (const item of [...list.children]) {
      if (item.hasAttribute('data-checked')) {
        section.append(taskRow(item, accent))
        index++
        continue
      }
      const row = doc.createElement('section')
      row.style.cssText = `margin:3px 0;padding-left:${markerWidth}em`
      const marker = doc.createElement('span')
      marker.style.cssText = `display:inline-block;width:${markerWidth}em;text-indent:0;font-variant-numeric:tabular-nums`
      if (ordered) {
        const glyph = circledNumber(index)
        if (glyph) marker.textContent = glyph
        else {
          // Unicode has no single circled-number glyph above 50.
          const badge = doc.createElement('span')
          badge.style.cssText = 'display:inline-block;border:1px solid currentColor;border-radius:999px;min-width:1.4em;padding:0 .14em;box-sizing:border-box;text-align:center;font-size:.8em;line-height:1.35'
          badge.textContent = String(index)
          marker.append(badge)
        }
      } else marker.textContent = (nested ? '◦' : '•') + '\u00a0'
      row.append(...item.childNodes)
      const first = row.firstElementChild as HTMLElement | null
      if (first) {
        first.style.margin = '0'
        first.style.textIndent = `-${markerWidth}em`
        first.prepend(marker)
      }
      section.append(row)
      index++
    }
    list.replaceWith(section)
  }
}

// The clipboard and isolated preview both consume this final portable fragment.
export function portableArticle(article: HTMLElement) {
  for (const el of article.querySelectorAll('div')) {
    const section = article.ownerDocument.createElement('section')
    section.style.cssText = el.style.cssText
    section.append(...el.childNodes)
    el.replaceWith(section)
  }
  for (const img of article.querySelectorAll('img')) {
    img.style.maxWidth = '100%'
    img.style.height = 'auto'
    if (img.parentElement?.matches('.figure')) img.parentElement.style.textAlign = 'center'
  }
  for (const el of [article, ...article.querySelectorAll<HTMLElement>('*')]) {
    el.removeAttribute('class')
    el.removeAttribute('data-onebox-unmerged')
    // Native footnote navigation needs its anchor target.
    if (!el.matches('[role="doc-footnote"]')) el.removeAttribute('id')
    if (!el.style) continue
    if (['fixed', 'absolute', 'sticky'].includes(el.style.position)) el.style.removeProperty('position')
    el.style.removeProperty('float')
    // A solid stop survives WeChat's gradient filtering, including orange headings with white type.
    if (el.style.backgroundImage.includes('gradient(')) {
      const stop = el.style.backgroundImage.match(/#[0-9a-f]{3,8}\b|rgba?\([^)]+\)/i)?.[0]
      if (stop) el.style.background = stop
    }
    if (el.style.display === 'grid') el.style.display = 'block'
  }
  wrapPasteText(article)
  return article.outerHTML
}

export function renderWechat(source: HTMLElement, theme: WechatTheme, rules: { library: string; index: string }) {
  const root = source.cloneNode(true) as HTMLElement
  for (const link of root.querySelectorAll('a[href]')) {
    if (!/^(https?:\/\/|mailto:|#)/i.test(link.getAttribute('href')!)) link.replaceWith(...link.childNodes)
  }
  const article = root.ownerDocument.createElement('section')
  article.append(...root.childNodes)
  article.style.setProperty('--md-marker-chars', root.style.getPropertyValue('--md-marker-chars'))
  renderComponents(article, theme)
  applyGzh(article, theme, rules.library, rules.index)
  formatLists(article, theme.accent)
  article.style.removeProperty('--md-marker-chars')
  addReferences(article, theme.accent)
  return portableArticle(article)
}
