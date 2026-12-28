import metrics from '../styles/documentMetrics.css?raw'
import listStyle from '../styles/documentLists.css?raw'
import style from './style.css?raw'
import type { ExportDocument } from './document'

export async function exportHtml({ page }: ExportDocument) {
  const meta = page.createElement('meta')
  meta.setAttribute('charset', 'utf-8')
  const viewport = page.createElement('meta')
  viewport.name = 'viewport'
  viewport.content = 'width=device-width, initial-scale=1'
  const policy = page.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
  const css = page.createElement('style')
  css.textContent = metrics + '\n' + style + '\n' + listStyle
  page.head.prepend(meta, policy, viewport)
  page.head.append(css)
  return '<!doctype html>\n' + page.documentElement.outerHTML
}
