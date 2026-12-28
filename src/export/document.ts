import { t, locale } from '../i18n'
import { listMarkerCharacters } from '../core/listLayout'
import { codeLanguage } from '../core/codeLanguages'
import type { Node as DocNode } from '@tiptap/pm/model'
import { DOMSerializer } from '@tiptap/pm/model'
import { isRelativeResource } from '../core/attachmentLinks'
import { chartFenceSizing } from '../core/chartSizing'
import { defaultImageWidth, imageWidthPercent } from '../core/markdownNodes'
import { unwrapMermaidFence } from '../core/mermaidFence'
import { htmlWidths, showColumnWidths } from '../core/tableColumns'
import { diagram, getChartOption, richLanguage } from '../core/richBlock'

const codeColors = {
  comment: '68716B', keyword: '773BA3', string: '29704A', number: '975023',
  name: '255C95', meta: '82601E', addition: '2C723D', deletion: 'A33D48',
}

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

// Some office and print SVG readers ignore stylesheets inside an image.
// Materialize Mermaid's computed paint on the generated SVG elements.
function portableDiagram(vector: Element) {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-100000px;visibility:hidden;color-scheme:light'
  const shadow = host.attachShadow({ mode: 'closed' })
  document.body.append(host)
  shadow.append(vector)
  try {
    for (const el of vector.querySelectorAll<SVGElement>('path,rect,circle,polygon,line,polyline,ellipse,text,tspan')) {
      const css = getComputedStyle(el)
      for (const key of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'font-size', 'font-weight', 'text-anchor']) {
        const value = css.getPropertyValue(key)
        if (value) el.setAttribute(key, value.replace(/url\(["']?[^#)]*#/g, 'url(#').replace(/(["'])\)/g, ')'))
      }
    }
  } finally { host.remove() }
}

export async function prepareExport(doc: DocNode, title: string, readImage: (href: string) => Promise<Blob>, options: { keepRemoteImages?: boolean; layoutImages?: (body: HTMLElement) => Promise<void> } = {}) {
  const page = document.implementation.createHTMLDocument(title)
  page.documentElement.lang = locale
  const body = page.createElement('article')
  body.className = 'onebox-document'
  body.style.setProperty('--md-marker-chars', String(listMarkerCharacters(doc)))
  page.body.append(body)
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  body.append(serializer.serializeFragment(doc.content, { document: page }))
  for (const group of body.querySelectorAll('.viewport-group')) group.replaceWith(...group.childNodes)

  const pictures = new Map<string, Promise<string>>()
  for (const img of body.querySelectorAll('img')) {
    const src = img.getAttribute('src') ?? ''
    let loaded = pictures.get(src)
    if (!loaded) {
      loaded = (async () => {
        if (/^data:image\/(?:png|jpeg|webp|gif|avif|svg\+xml|bmp);/i.test(src)) return src
        if (isRelativeResource(src)) return dataUrl(await readImage(src))
        if (!/^https?:\/\//i.test(src)) throw new Error(t('Unsupported image URL'))
        if (options.keepRemoteImages) return src
        const res = await fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(20000) })
        if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) throw new Error(t('Could not load remote image'))
        return dataUrl(await res.blob())
      })()
      pictures.set(src, loaded)
    }
    try { img.src = await loaded } catch { throw new Error(t('Could not export image · ') + (img.alt || src)) }
    img.removeAttribute('loading')
    if (img.parentElement?.tagName === 'P' && img.parentElement.childNodes.length === 1) {
      img.parentElement.className = 'figure'
      img.style.width = (imageWidthPercent(Number(img.dataset.oneboxImageWidth)) ?? defaultImageWidth) + '%'
    }
  }
  for (const link of body.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? ''
    if (!/^(https?:|mailto:|#)/i.test(href) && !isRelativeResource(href)) link.removeAttribute('href')
    link.removeAttribute('target')
  }
  for (const btn of body.querySelectorAll('button[data-task-toggle]')) {
    const checkbox = page.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.disabled = true
    checkbox.defaultChecked = btn.getAttribute('aria-checked') === 'true'
    checkbox.setAttribute('aria-label', t('Task completion'))
    btn.replaceWith(checkbox)
  }
  for (const table of body.querySelectorAll('table')) {
    table.removeAttribute('style')
    const widths = htmlWidths(table)
    showColumnWidths(table, widths)
    if (widths) table.style.tableLayout = 'fixed'
    if (table.rows[0]?.querySelector('th')) table.createTHead().append(table.rows[0])
    const wrap = page.createElement('div')
    wrap.className = 'table-wrap'
    table.replaceWith(wrap)
    wrap.append(table)
  }
  for (const ref of body.querySelectorAll<HTMLElement>('[data-footnote-ref]')) {
    const label = ref.dataset.footnoteRef!
    const a = page.createElement('a')
    a.href = '#fn-' + encodeURIComponent(label)
    a.setAttribute('role', 'doc-noteref')
    a.textContent = ref.textContent
    ref.replaceChildren(a)
  }
  for (const note of body.querySelectorAll<HTMLElement>('[data-footnote-label]')) {
    note.id = 'fn-' + encodeURIComponent(note.dataset.footnoteLabel!)
    note.setAttribute('role', 'doc-footnote')
  }
  for (const math of body.querySelectorAll<HTMLElement>('[data-math]')) {
    const katex = (await import('katex')).default
    math.innerHTML = katex.renderToString(math.dataset.math!, {
      displayMode: math.hasAttribute('data-display'), output: 'mathml', throwOnError: false, trust: false,
    })
  }
  await options.layoutImages?.(body)
  for (const code of body.querySelectorAll('pre > code')) {
    const sizing = chartFenceSizing(code.className.replace(/^language-/, ''))
    const kind = richLanguage(sizing.language)
    const source = code.textContent ?? ''
    if (!kind) {
      const language = codeLanguage(sizing.language)
      if (source.length <= 12000 && (language.id || language.automatic)) {
        const { highlightCode } = await import('../core/codeTokens')
        const { tokens } = await highlightCode({ text: source, language: language.id })
        if (tokens.length) {
          const colored = page.createDocumentFragment()
          let end = 0
          for (const [from, to, tone] of tokens) {
            colored.append(source.slice(end, from))
            const span = page.createElement('span')
            span.dataset.ink = codeColors[tone]
            span.style.color = '#' + codeColors[tone]
            span.textContent = source.slice(from, to)
            colored.append(span)
            end = to
          }
          colored.append(source.slice(end))
          code.replaceChildren(colored)
        }
      }
      continue
    }
    let svg: string | undefined
    if (kind === 'mermaid') {
      svg = await diagram(unwrapMermaidFence(source) ?? source, () => true, document.body, false)
    } else {
      const [{ init, use, registerMap }, { SVGRenderer }, { chartConfiguration }] = await Promise.all([
        import('echarts/core'), import('echarts/renderers'), import('../core/echartsEngine'),
      ])
      use([SVGRenderer])
      const key = 'export-' + crypto.randomUUID()
      const option = await getChartOption(source)
      // A small Cartesian chart needs less plot height, especially on paper.
      const series = Array.isArray(option.series) ? option.series : [option.series]
      const compact = option.xAxis && option.yAxis && !option.legend && !option.title && series.length === 1
        && ['bar', 'line'].includes(series[0]?.type ?? '') && Array.isArray(series[0]?.data) && series[0].data.length <= 8
      const chart = init(null, undefined, { renderer: 'svg', ssr: true, width: 750, height: compact ? 288 : 455 })
      try {
        chart.setOption(chartConfiguration(option, key))
        svg = chart.renderToSVGString()
      } finally {
        chart.dispose()
        if (option.geoJSON) registerMap(key, { type: 'FeatureCollection', features: [] })
      }
    }
    if (!svg) throw new Error(kind + t(' chart export failed'))
    const figure = page.createElement('p')
    figure.className = 'figure'
    const img = page.createElement('img')
    const vector = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    const box = vector.getAttribute('viewBox')?.split(/[,\s]+/u).map(Number)
    if (box?.length === 4 && box[2] > 0 && box[3] > 0) {
      vector.setAttribute('width', String(box[2]))
      vector.setAttribute('height', String(box[3]))
    }
    if (kind === 'mermaid') portableDiagram(vector)
    vector.removeAttribute('style')
    img.src = await dataUrl(new Blob([new XMLSerializer().serializeToString(vector)], { type: 'image/svg+xml' }))
    img.alt = vector.querySelector('title')?.textContent || kind
    img.style.width = Math.min(100, sizing.scale) + '%'
    figure.append(img)
    code.parentElement!.replaceWith(figure)
  }
  return { page, body, title }
}

export type ExportDocument = Awaited<ReturnType<typeof prepareExport>>
