import { t } from '../i18n'
// Keep the box and its label separate so wrapped lines and strike-through survive rich-text paste.
export function taskRow(item: Element, accent: string) {
  const doc = item.ownerDocument
  const done = item.getAttribute('data-checked') === 'true'
  const row = doc.createElement('section')
  row.style.cssText = 'margin:0.35em 0;padding-left:1.5em'
  item.querySelector(':scope > input')?.remove()
  const content = item.querySelector(':scope > div') ?? item
  row.append(...content.childNodes)

  // The editor emits paragraphs. An AI layout can also return inline text directly inside li.
  let inline: HTMLParagraphElement | undefined
  for (const node of [...row.childNodes]) {
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).matches('p,section,ol,ul,table,pre,blockquote,h1,h2,h3,h4,h5,h6')) {
      inline = undefined
      continue
    }
    if (!inline && !node.textContent?.trim() && node.nodeType === Node.TEXT_NODE) { node.remove(); continue }
    if (!inline) { inline = doc.createElement('p'); node.before(inline) }
    inline.append(node)
  }
  if (!row.firstElementChild?.matches('p')) row.prepend(doc.createElement('p'))
  const paragraphs = [...row.querySelectorAll(':scope > p')] as HTMLElement[]
  for (const [i, p] of paragraphs.entries()) {
    p.style.cssText += ';margin:' + (i ? '.25em 0 0' : '0') + ';padding:0;text-align:left;text-indent:0;line-height:1.65;text-decoration:none'
    if (done) {
      const label = doc.createElement('span')
      label.style.cssText = 'color:#697078;text-decoration:line-through;text-decoration-thickness:1px'
      label.append(...p.childNodes)
      p.append(label)
      // A CJK full stop occupies an entire em. A strike through its side bearing looks like a trailing dash.
      const last = doc.createTreeWalker(label, NodeFilter.SHOW_TEXT)
      let end: Text | undefined
      while (last.nextNode()) end = last.currentNode as Text
      const suffix = end?.data.match(/[。！？；，、：”’）》」』】]+\s*$/u)
      if (end && suffix?.index !== undefined) {
        const tail = doc.createRange()
        tail.selectNodeContents(label)
        tail.setStart(end, suffix.index)
        const punctuation = doc.createElement('span')
        punctuation.style.color = label.style.color
        punctuation.append(tail.extractContents())
        p.append(punctuation)
      }
    }
  }

  const box = doc.createElement('span')
  box.setAttribute('role', 'img')
  box.setAttribute('aria-label', done ? t('Completed') : t('To do'))
  box.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:1em;height:1em;margin-left:-1.5em;margin-right:.5em;' +
    'border-radius:.25em;vertical-align:middle;overflow:hidden;text-align:center;text-indent:0;letter-spacing:0;' +
    'font-family:Arial,sans-serif;font-weight:700;line-height:1;border:1.4px solid ' +
    (done ? accent + ';background:' + accent + ';color:white' : '#90989d;background:transparent;color:transparent')
  // Keep both states available to a plain-text paste without depending on a dingbat font.
  const symbol = doc.createElement('span')
  symbol.style.cssText = 'font-size:0;line-height:0'
  symbol.textContent = done ? '☑' : '☐'
  box.append(symbol)
  if (done) {
    const tick = doc.createElement('span')
    tick.style.cssText = 'box-sizing:border-box;width:.32em;height:.56em;margin-top:-.12em;border:solid white;border-width:0 .12em .12em 0;transform:rotate(45deg);line-height:0'
    tick.textContent = '\u200b'
    box.append(tick)
  }
  paragraphs[0].prepend(box)
  return row
}
