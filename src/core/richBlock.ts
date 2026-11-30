import type { EChartsCoreOption } from 'echarts/core'
import type { Fragment } from '@tiptap/pm/model'
import { darkChartTheme, type CanvasPreview, type RichPreviewCache } from './richPreviewCache'
import { unwrapMermaidFence } from './mermaidFence'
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

function parseChart(source: string) {
  if (!worker) {
    worker = new Worker(new URL('./chartData.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) request?.reject(new Error(data.error))
      else request?.resolve(data.option)
    }
    worker.onerror = () => {
      for (const request of pending.values()) request.reject(new Error('图表数据解析失败'))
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
      activeWorker.postMessage({ id, source })
    } catch (error) {
      pending.delete(id)
      reject(error)
    }
  })
}

let mermaidEngine: ReturnType<typeof loadMermaid> | undefined
let nextDiagram = 0
let mermaidQueue = Promise.resolve()
let mermaidDark: boolean | undefined
const diagramCache = new Map<string, { svg: string; id: string }>()
const diagramCacheLimit = 2_000_000
let diagramCacheSize = 0
// Keep ordinary flowchart and state nodes in the same palette as Redux sequence participants.
const reduxPalette = [
  ['#E879F9', '#FDF4FF'], ['#2DD4BF', '#F0FDFA'], ['#FB923C', '#FFF7ED'], ['#22D3EE', '#ECFEFF'],
]
const flowchartNode = '.node[id*="-flowchart-"][data-look="neo"]'
const stateNode = '.node.statediagram-state[data-look="neo"]'

async function loadMermaid() {
  const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([import('mermaid'), import('dompurify')])
  return { mermaid, DOMPurify }
}

async function diagram(source: string, isCurrent: () => boolean, target: HTMLElement) {
  if (source.length > 32_000) throw new Error('Mermaid 源码超过 32 KB')
  if (/%%\s*\{/u.test(source)) throw new Error('请用代码块开头的 YAML 指定 Mermaid 标题或布局')
  if (/@import|url\s*\(/iu.test(source)) throw new Error('Mermaid 预览只支持本地绘制')
  const id = `onebox-diagram-${++nextDiagram}`
  const dark = darkChartTheme()
  const key = `${dark ? 'dark' : 'light'}:${source}`
  const cached = diagramCache.get(key)
  if (cached) {
    diagramCache.delete(key)
    diagramCache.set(key, cached)
    return cached.svg.replaceAll(cached.id, id)
  }
  const { mermaid, DOMPurify } = await (mermaidEngine ??= loadMermaid())
  const prepared = /^---[ \t]*(?:\r?\n|$)/u.test(source)
    ? (await import('./mermaidSource')).prepareMermaidSource(source) : source
  if (!isCurrent()) return
  // Pass an attached scratch container so Mermaid removes its error output with the container.
  const scratch = document.createElement('div')
  scratch.style.cssText = 'position:fixed;inset-inline-start:-10000px;visibility:hidden'
  document.body.append(scratch)
  try {
    const task = mermaidQueue.then(() => {
      if (!isCurrent()) return
      if (mermaidDark !== dark) {
        mermaid.initialize({
          startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true,
          maxTextSize: 32_000, maxEdges: 400,
          theme: dark ? 'redux-dark-color' : 'redux-color', look: 'neo',
          // Gantt derives its width from the hidden render container by default.
          gantt: { useWidth: 900 },
          themeCSS: reduxPalette.map(([stroke, lightFill], index) => {
            const fill = dark ? `color-mix(in srgb, ${stroke} 16%, #111113)` : lightFill
            const slot = `:nth-of-type(4n+${index + 1})`
            return `.nodes > ${flowchartNode}${slot} > .label-container,
              .nodes > ${stateNode}${slot} rect:is(.basic, .title-state) { fill: ${fill}; stroke: ${stroke}; }`
          }).join('\n') + `
            line.actor-line { stroke: ${dark ? '#748091' : '#9aa4b1'}; stroke-width: 1px; stroke-dasharray: 5 4; }
            line.loopLine { stroke: ${dark ? '#8993a1' : '#8993a0'}; stroke-width: 1px; stroke-dasharray: 2 3; }
            text.messageText, text.loopText, text.loopText > tspan {
              paint-order: stroke fill;
              stroke: ${dark ? '#191919' : '#fff'};
              stroke-width: 4px;
              stroke-linejoin: round;
            }
            :is(svg[aria-roledescription^="flowchart"] .cluster-label) > g { translate: 0 10px; }
            .nodes > ${flowchartNode} > rect.label-container:is(:not([rx]), [rx="0"]) { rx: 5px; ry: 5px; }
            .root:has(> .edgePaths .flowchart-link) > .edgeLabels .edgeLabel rect.background {
              fill: ${dark ? '#27252e' : '#fffdfa'};
              opacity: 1;
              rx: 4px;
            }
            .grid .tick line { opacity: 0.25; }
            line.today { stroke: ${dark ? '#a5b4fc' : '#5163a3'}; stroke-width: 1px; stroke-dasharray: 4 3; }
          `,
        })
        mermaidDark = dark
      }
      return paintPreview(() => isCurrent() ? mermaid.render(id, prepared, scratch) : undefined, target)
    })
    mermaidQueue = task.then(() => {}, () => {})
    const result = await task
    if (!result || !isCurrent()) return
    const { svg } = result
    const safe = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['foreignObject', 'image', 'a'],
      FORBID_ATTR: ['href', 'xlink:href'],
    })
    if (safe.length < 500_000 && !diagramCache.has(key)) {
      const size = key.length + safe.length
      while (diagramCache.size >= 64 || diagramCacheSize + size > diagramCacheLimit) {
        const [oldKey, entry] = diagramCache.entries().next().value!
        diagramCacheSize -= oldKey.length + entry.svg.length
        diagramCache.delete(oldKey)
      }
      diagramCache.set(key, { svg: safe, id })
      diagramCacheSize += size
    }
    return safe
  } finally {
    scratch.remove()
  }
}

export function watchRichBlock(target: HTMLElement, language: RichLanguage, initial: string, actions: {
  restoreSelection: () => void
  report: (message: string) => void
  diagramSize?: (width: number, height: number) => void
}, cache: RichPreviewCache, content: () => Fragment) {
  let source = initial
  let visible = false
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined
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
  loading.append(spinner, '正在渲染图表…')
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
      target.textContent = '暂无预览'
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
        actions.report('请输入 Mermaid 源码 · 保留上次预览')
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
        if (value.length > 4_000_000) throw new Error('ECharts 数据超过 4 MB')
        const [option, { drawChart }] = await Promise.all([parseChart(value), import('./echartsEngine')])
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
        actions.report(lastDiagram ? `${message} · 保留上次预览` : message)
        return
      }
      clear()
      target.textContent = '预览失败 · ' + (error instanceof Error ? error.message : String(error))
    }
  }
  const schedule = (delay: number) => {
    stop()
    if (visible && source !== renderedSource) {
      if (source.trim()) showLoading()
      const expected = revision
      const input = source
      timer = setTimeout(() => {
        void render(expected).then(() => {
          if (expected === revision) renderedSource = input
        })
      }, delay)
    }
  }
  const cached = cache.take(content(), language)
  if (cached) {
    if (cached.kind === 'mermaid') showDiagram(cached.svg, cached.element)
    else {
      target.replaceChildren(cached.element)
      cached.renderer.resume()
      showChart(cached)
    }
    renderedSource = source
    finished = { source, dark: darkChartTheme() }
  } else if (source.trim()) showLoading()
  else showDiagram()
  const observer = new IntersectionObserver(([entry]) => {
    if (visible === entry.isIntersecting) return
    visible = entry.isIntersecting
    // Leave the finished preview mounted. The editor tears down the node view
    // when it leaves the viewport of a large document or the document closes.
    schedule(0)
  }, { rootMargin: '160px' })
  observer.observe(target)
  return {
    openExpanded,
    preparePreview,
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
          cache.put(content(), chart, finished.dark)
          chart = undefined
        } else if (lastDiagram && svg instanceof SVGSVGElement) {
          cache.put(content(), { kind: 'mermaid', element: svg, svg: lastDiagram }, finished.dark)
        }
      }
      clear()
    },
  }
}
