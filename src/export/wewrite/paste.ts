import { t } from '../../i18n'
// DOM adaptation of WeWrite's link references and make_paste_safe. See public/licenses/wewrite.txt.
export function addReferences(article: HTMLElement, accent: string) {
  const doc = article.ownerDocument
  const urls = new Map<string, number>()
  for (const a of article.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')!
    if (!/^https?:\/\//i.test(href) || /^https?:\/\/mp\.weixin\.qq\.com(?:[/:?#]|$)/i.test(href)) continue
    const index = urls.get(href) ?? urls.size + 1
    urls.set(href, index)
    const sup = doc.createElement('sup')
    sup.style.cssText = 'font-size:11px;color:' + accent
    sup.textContent = '[' + index + ']'
    a.replaceWith(...a.childNodes, sup)
  }
  if (!urls.size) return
  const refs = doc.createElement('section')
  refs.style.cssText = 'margin:28px 0 0;border-top:1px solid;padding-top:10px;font-size:13px;overflow-wrap:anywhere'
  const title = doc.createElement('strong')
  title.textContent = t('References')
  refs.append(title)
  for (const [url, index] of urls) {
    const line = doc.createElement('section')
    line.textContent = '[' + index + '] ' + url
    refs.append(line)
  }
  article.append(refs)
}

export function wrapPasteText(article: HTMLElement) {
  const doc = article.ownerDocument
  const walker = doc.createTreeWalker(article, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.data.trim() && !node.parentElement?.closest('math,svg,[leaf]')) texts.push(node)
  }
  for (const text of texts) {
    const span = doc.createElement('span')
    span.setAttribute('leaf', '')
    text.replaceWith(span)
    span.append(text)
  }
}
