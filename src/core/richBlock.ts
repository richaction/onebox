import { locale, t } from '../i18n'
import type { EChartsCoreOption } from 'echarts/core'
import type { Fragment } from '@tiptap/pm/model'
import { darkChartTheme, type CanvasPreview, type RichPreviewCache } from './richPreviewCache'
import { unwrapMermaidFence } from './mermaidFence'
import { mermaidAppearance, styleMermaidDefaults } from './mermaidAppearance'
import { paintPreview } from './previewPaint'
import { showExpandedPreview } from './expandedPreview'
import { prepareDiagramImage } from './expandedPreviewZoom'

type RichLanguage = 'echarts' | 'mermaid'

export function richLanguage(info: string): RichLanguage | undefined {
  const language = info.trim().split(/\s/u, 1)[0].toLowerCase()
  if (language === 'echarts' || language === 'mermaid') return language
}

let worker: Worker | undefined
let nextRequest = 0
const pending = new Map<number, { resolve: (option: EChartsCoreOption) => void; reject: (error: Error) => void }>()
// Source results live for the session. RichPreviewCache separately owns the disposable views.
const chartOptions = new Map<string, Promise<EChartsCoreOption>>()

async function parseChart(source: string) {
  if (!worker) {
    worker = new Worker(new URL('./chartData.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) request?.reject(new Error(data.error))
      else request?.resolve(data.option)
    }
    worker.onerror = () => {
      for (const request of pending.values()) request.reject(new Error(t('Could not parse chart data')))
      pending.clear()
      worker?.terminate()
      worker = undefined
    }
  }
  const id = ++nextRequest
  const activeWorker = worker
  return new Promise<EChartsCoreOption>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    try {
      activeWorker.postMessage({ id, source, locale })
    } catch (error) {
      pending.delete(id)
      reject(error)
    }
  })
}

export function getChartOption(source: string) {
  let option = chartOptions.get(source)
  if (!option) {
    option = parseChart(source).catch((error: unknown) => {
      chartOptions.delete(source)
      throw error
    })
    chartOptions.set(source, option)
  }
  return option
}

let mermaidEngine: ReturnType<typeof loadMermaid> | undefined
let nextDiagram = 0
let mermaidQueue = Promise.resolve()
let mermaidDark: boolean | undefined
const diagramCache = new Map<string, { svg: string; id: string }>()
const diagramKey = (source: string, dark: boolean) => `${dark ? 'dark' : 'light'}:${source}`
const diagramId = () => `onebox-diagram-${++nextDiagram}`
function cachedDiagram(source: string, dark: boolean) {
  const cached = diagramCache.get(diagramKey(source, dark))
  return cached?.svg.replaceAll(cached.id, diagramId())
}
async function loadMermaid() {
  const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([import('mermaid'), import('dompurify')])
  return { mermaid, DOMPurify }
}

export async function diagram(source: string, isCurrent: () => boolean, target: HTMLElement, dark = darkChartTheme()) {
  const key = diagramKey(source, dark)
  const cached = cachedDiagram(source, dark)
  if (cached) return cached
  const id = diagramId()
  if (source.length > 32_000) throw new Error(t('Mermaid source exceeds 32 KB'))
  if (/%%\s*\{/u.test(source)) throw new Error(t('Set the Mermaid title or layout in YAML at the start of the code block'))
  if (/@import|url\s*\(/iu.test(source)) throw new Error(t('Mermaid previews only support local rendering'))
  const task = mermaidQueue.then(async () => {
    if (!isCurrent()) return
    const existing = diagramCache.get(key)
    if (existing) return existing.svg.replaceAll(existing.id, id)
    const { mermaid, DOMPurify } = await (mermaidEngine ??= loadMermaid())
    const prepared = /^---[ \t]*(?:\r?\n|$)/u.test(source)
      ? (await import('./mermaidSource')).prepareMermaidSource(source) : source
    if (!isCurrent()) return
    return paintPreview(async () => {
      if (!isCurrent()) return
      if (mermaidDark !== dark) {
        mermaid.initialize({
          startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true,
          maxTextSize: 32_000, maxEdges: 400,
          ...mermaidAppearance(dark),
          // Gantt derives its width from the hidden render container by default.
          gantt: { useWidth: 900 },
        })
        mermaidDark = dark
      }
      // Remove any Mermaid error output with the scratch container.
      const scratch = document.createElement('div')
      scratch.style.cssText = 'position:fixed;inset-inline-start:-10000px;visibility:hidden'
      document.body.append(scratch)
      try {
        const { svg } = await mermaid.render(id, prepared, scratch)
        const fragment = DOMPurify.sanitize(svg, {
          RETURN_DOM_FRAGMENT: true,
          USE_PROFILES: { svg: true, svgFilters: true },
          FORBID_TAGS: ['foreignObject', 'image', 'a'],
          FORBID_ATTR: ['href', 'xlink:href'],
        })
        const diagramElement = fragment.querySelector('svg')
        if (!diagramElement) throw new Error(t('Missing SVG in Mermaid diagram'))
        styleMermaidDefaults(diagramElement, dark)
        const safe = diagramElement.outerHTML
        diagramCache.set(key, { svg: safe, id })
        return safe
      } finally {
        scratch.remove()
      }
    }, target)
  })
  mermaidQueue = task.then(() => {}, () => {})
  return task
}

function chartPng(document: Document, image: CanvasImageSource, width: number, height: number, background: string) {
  if (!width || !height) throw new Error(t('Chart preview is not ready'))
  const scale = Math.min(1, 4096 / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error(t('Could not render diagram image'))
  context.fillStyle = background
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error(t('Could not render diagram image'))), 'image/png')
  })
}

export function watchRichBlock(target: HTMLElement, language: RichLanguage, initial: string, actions: {
  restoreSelection: () => void
  report: (message: string) => void
  diagramSize?: (width: number, height: number) => void
}, cache: RichPreviewCache, content: () => Fragment, documentKey?: (source: string) => string | undefined) {
  let source = initial
  let visible = false
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let rendering: Promise<void> | undefined
  let chart: CanvasPreview | undefined
  let finished: { source: string; dark: boolean } | undefined
  let lastDiagram: string | undefined
  let renderedSource: string | undefined
  let drawExpanded: Parameters<typeof showExpandedPreview>[2] | undefined
  let closeExpanded: (() => void) | undefined
  let diagramImage: ReturnType<typeof prepareDiagramImage>
  let prepareTimer: ReturnType<typeof setTimeout> | undefined
  const loading = target.ownerDocument.createElement('span')
  loading.className = 'preview-status-loading rich-preview-loading'
  loading.setAttribute('role', 'status')
  const spinner = target.ownerDocument.createElement('span')
  spinner.className = 'preview-spinner'
  spinner.setAttribute('aria-hidden', 'true')
  loading.append(spinner, t('Rendering diagram…'))
  const showLoading = () => { if (!drawExpanded && loading.parentElement !== target) target.replaceChildren(loading) }
  const discardDiagramImage = () => {
    clearTimeout(prepareTimer)
    diagramImage?.destroy()
    diagramImage = undefined
  }
  const openExpanded = () => {
    if (!drawExpanded || closeExpanded) return
    closeExpanded = showExpandedPreview(target, language, drawExpanded, () => {
      closeExpanded = undefined
      actions.restoreSelection()
    })
  }
  const snapshot = async () => {
    const document = target.ownerDocument
    const background = getComputedStyle(document.body).backgroundColor
    if (chart) {
      const canvas = chart.renderer.snapshot()
      return chartPng(document, canvas, canvas.width, canvas.height, background)
    }
    if (language === 'mermaid' && loading.parentElement === target) {
      const expected = revision
      await startRender()
      if (expected !== revision) throw new Error(t('Mermaid preview updated'))
    }
    const svg = target.firstElementChild
    const prepared = svg instanceof SVGSVGElement && prepareDiagramImage(svg)
    if (!prepared) throw new Error(t('Chart preview is not ready'))
    try {
      if (!await prepared.decoded) throw new Error(t('Could not read Mermaid preview'))
      const { image } = prepared
      return await chartPng(document, image, image.naturalWidth * 2, image.naturalHeight * 2, background)
    } finally {
      prepared.destroy()
    }
  }
  const preparePreview = () => {
    if (language !== 'mermaid' || !drawExpanded || diagramImage) return
    clearTimeout(prepareTimer)
    prepareTimer = setTimeout(() => {
      if (target.firstElementChild instanceof SVGSVGElement) diagramImage = prepareDiagramImage(target.firstElementChild)
    }, 0)
  }
  const stop = () => {
    revision++
    clearTimeout(timer)
    rendering = undefined
  }
  const clear = () => {
    discardDiagramImage()
    chart?.renderer.dispose()
    chart = undefined
    finished = undefined
    drawExpanded = undefined
    target.replaceChildren()
  }
  const showDiagram = (svg?: string, cached?: SVGSVGElement) => {
    if (!svg) {
      target.textContent = t('No preview')
    } else if (svg !== lastDiagram || !target.firstElementChild) {
      discardDiagramImage()
      const { scrollTop, scrollLeft } = target
      if (cached) target.replaceChildren(cached)
      else target.innerHTML = svg
      const viewBox = target.firstElementChild?.getAttribute('viewBox')
      if (viewBox && actions.diagramSize) {
        const [, , width, height] = viewBox.trim().split(/[\s,]+/u).map(Number)
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) actions.diagramSize(width, height)
      }
      target.scrollTop = scrollTop
      target.scrollLeft = scrollLeft
    }
    lastDiagram = svg
    const id = target.firstElementChild?.id
    drawExpanded = svg && id ? (content) => {
      if (diagramImage?.ready) {
        const prepared = diagramImage
        diagramImage = undefined
        content.append(prepared.image)
        return prepared.destroy
      }
      discardDiagramImage()
      content.innerHTML = svg.replaceAll(id, `${id}-expanded`)
    } : undefined
  }
  const showChart = (preview: CanvasPreview) => {
    chart = preview
    drawExpanded = (content) => {
      const element = content.ownerDocument.createElement('div')
      element.className = 'rich-preview-chart'
      content.append(element)
      return preview.draw(element, preview.option, `${target.id}-expanded`).dispose
    }
  }
  const render = async (expected: number) => {
    const input = source
    const value = input.trim()
    const isCurrent = () => expected === revision
    if (!value) {
      if (language === 'mermaid' && lastDiagram) {
        showDiagram(lastDiagram)
        actions.report(t('Enter Mermaid source · Showing last preview'))
        return
      }
      clear()
      showDiagram()
      actions.report('')
      return
    }
    try {
      if (language === 'mermaid') {
        const dark = darkChartTheme()
        const svg = await diagram(unwrapMermaidFence(input) ?? value, isCurrent, target)
        if (!svg || !isCurrent()) return
        await paintPreview(() => {
          if (!isCurrent()) return
          showDiagram(svg)
          finished = { source: input, dark }
          actions.report('')
        }, target)
      } else {
        if (value.length > 4_000_000) throw new Error(t('ECharts data exceeds 4 MB'))
        const [option, { drawChart }] = await Promise.all([getChartOption(value), import('./echartsEngine')])
        await paintPreview(() => {
          if (!isCurrent()) return
          clear()
          // Reuse the name for this chart's inline GeoJSON between edits.
          const element = target.ownerDocument.createElement('div')
          element.className = 'inline-echarts-canvas'
          target.append(element)
          showChart({ kind: 'echarts', element, renderer: drawChart(element, option, target.id), option, draw: drawChart })
          finished = { source: input, dark: darkChartTheme() }
        }, target)
      }
    } catch (error) {
      if (!isCurrent()) return
      if (language === 'mermaid') {
        const { mermaidErrorMessage } = await import('./mermaidSource')
        if (!isCurrent()) return
        showDiagram(lastDiagram)
        const message = mermaidErrorMessage(error, input)
        actions.report(lastDiagram ? t('{0} · Showing last preview', message) : message)
        return
      }
      clear()
      target.textContent = t('Preview failed · ') + (error instanceof Error ? error.message : String(error))
    }
  }
  function startRender() {
    clearTimeout(timer)
    const expected = revision
    const input = source
    return rendering ??= render(expected).then(() => {
      if (expected === revision) renderedSource = input
    })
  }
  const schedule = (delay: number) => {
    stop()
    if (visible && (source !== renderedSource || (finished && finished.dark !== darkChartTheme()))) {
      if (source.trim()) showLoading()
      timer = setTimeout(startRender, delay)
    }
  }
  const dark = darkChartTheme()
  const cached = cache.take(content(), language, documentKey?.(source))
  if (cached) {
    if (cached.kind === 'mermaid') showDiagram(cached.svg, cached.element)
    else {
      target.replaceChildren(cached.element)
      cached.renderer.resume()
      showChart(cached)
    }
    renderedSource = source
    finished = { source, dark }
  } else if (source.trim()) {
    const input = source.trim()
    const svg = language === 'mermaid' && cachedDiagram(unwrapMermaidFence(source) ?? input, dark)
    if (svg) {
      showDiagram(svg)
      renderedSource = source
      finished = { source, dark }
    } else showLoading()
  } else showDiagram()
  const observer = new IntersectionObserver(([entry]) => {
    if (visible === entry.isIntersecting) return
    visible = entry.isIntersecting
    // A copy can start the first render before the visibility callback arrives.
    if (visible && rendering) return
    // Leave the finished preview mounted. The editor tears down the node view
    // when it leaves the viewport of a large document or the document closes.
    schedule(0)
  }, { rootMargin: '160px' })
  observer.observe(target)
  return {
    openExpanded,
    snapshot,
    preparePreview,
    refreshTheme() { schedule(0) },
    update(next: string) {
      if (source === next) return
      source = next
      schedule(language === 'mermaid' ? 300 : 350)
    },
    destroy() {
      observer.disconnect()
      stop()
      closeExpanded?.()
      if (finished?.source === source) {
        const svg = target.firstElementChild
        if (chart) {
          chart.renderer.suspend()
          cache.put(content(), chart, finished.dark, documentKey?.(source))
          chart = undefined
        } else if (lastDiagram && svg instanceof SVGSVGElement) {
          cache.put(content(), { kind: 'mermaid', element: svg, svg: lastDiagram }, finished.dark, documentKey?.(source))
        }
      }
      clear()
    },
  }
}
