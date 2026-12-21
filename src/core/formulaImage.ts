import { t } from '../i18n'
import html2canvas from 'html2canvas-pro'

export async function formulaImage(preview: HTMLElement): Promise<Blob> {
  const document = preview.ownerDocument
  await document.fonts.ready
  const canvas = await html2canvas(preview, {
    backgroundColor: getComputedStyle(document.body).backgroundColor,
    logging: false,
    scale: Math.min(2, 4096 / Math.max(1, preview.scrollWidth, preview.scrollHeight)),
    // Preserve inherited editor styles without cloning unrelated charts or media.
    ignoreElements: (element) => !element.contains(preview) && !preview.contains(element) &&
      !document.head.contains(element),
    onclone: (_, formula) => {
      formula.style.maxWidth = 'none'
      formula.style.width = 'max-content'
      formula.style.overflow = 'visible'
      formula.style.outline = 'none'
      formula.scrollLeft = 0
    },
  })
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error(t('Could not render equation image'))), 'image/png')
  })
}
