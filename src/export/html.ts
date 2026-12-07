import fontLicense from './fonts/OFL.txt?raw'
import metrics from '../styles/documentMetrics.css?raw'
import listStyle from '../styles/documentLists.css?raw'
import style from './style.css?raw'
import { dataUrl, type ExportDocument } from './document'
import { exportFont } from './fonts'

async function embeddedFonts(text: string) {
  const bytes = await exportFont(text)
  const url = await dataUrl(new Blob([new Uint8Array(bytes)], { type: 'font/ttf' }))
  return "@font-face{font-family:'Noto Sans SC';font-weight:100 900;src:url(" + url + ") format('truetype')}"
}

export async function exportHtml({ page, body }: ExportDocument) {
  const meta = page.createElement('meta')
  meta.setAttribute('charset', 'utf-8')
  const viewport = page.createElement('meta')
  viewport.name = 'viewport'
  viewport.content = 'width=device-width, initial-scale=1'
  const policy = page.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
  const css = page.createElement('style')
  css.textContent = '/* ' + fontLicense + ' */\n' + await embeddedFonts(body.textContent ?? '') + '\n' + metrics + '\n' + style + '\n' + listStyle
  page.head.prepend(meta, policy, viewport)
  page.head.append(css)
  return '<!doctype html>\n' + page.documentElement.outerHTML
}
