import { t } from '../i18n'
import type { ComposeGallery } from './wechatGalleryCache'
import { pairedGalleryTail } from '../core/imageGallery'

// A paragraph is the author's grouping boundary in standard Markdown. Leave
// text, linked pictures and separately paragraphed images alone.
export async function groupWechatImages(body: HTMLElement, compose: ComposeGallery, signal?: AbortSignal) {
  const doc = body.ownerDocument
  for (const block of [...body.children]) {
    if (!block.matches('p') || block.textContent.trim() ||
        ![...block.children].every(el => el.matches('br,img'))) continue
    const pictures = [...block.querySelectorAll('img')]
    if (pictures.length < 2) continue
    const png = await compose(pictures.map(image => image.src), signal)
    if (png) {
      const composite = doc.createElement('img')
      composite.src = png
      composite.alt = pictures.map((image, i) => image.alt || t('Figure ') + (i + 1)).join('、')
      composite.style.cssText = 'display:block;width:100%;height:auto'
      block.replaceChildren(composite)
      continue
    }
    const gallery = doc.createElement('section')
    gallery.dataset.oneboxUnmerged = ''
    gallery.style.cssText = 'margin:12px -3px;font-size:0;line-height:0'
    const tail = pairedGalleryTail(pictures.length)
    let offset = 0
    while (offset < pictures.length) {
      const remaining = pictures.length - offset
      const columns = remaining <= tail ? 2 : 3
      const row = doc.createElement('section')
      for (const img of pictures.slice(offset, offset + columns)) {
        const tile = doc.createElement('section')
        tile.style.cssText = `display:inline-block;vertical-align:top;box-sizing:border-box;width:${100 / columns}%;padding:3px`
        img.style.cssText = 'display:block;width:100%;height:auto;border-radius:4px'
        tile.append(img)
        row.append(tile)
      }
      offset += columns
      gallery.append(row)
    }
    block.replaceWith(gallery)
  }
}
