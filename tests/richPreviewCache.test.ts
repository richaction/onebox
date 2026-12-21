import { expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { schema } from '../src/core/schema'
import { watchRichBlock } from '../src/core/richBlock'
import { darkChartTheme, RichPreviewCache, type CanvasPreview } from '../src/core/richPreviewCache'

vi.mock('../src/core/echartsEngine', () => ({
  drawChart: vi.fn(() => ({ snapshot: vi.fn(), suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn() })),
}))
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (id: string) => ({ svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg"></svg>` })),
  },
}))
vi.mock('dompurify', () => ({
  default: {
    sanitize: (svg: string) => {
      const template = document.createElement('template')
      template.innerHTML = svg
      return template.content
    },
  },
}))

const block = (source: string) => schema.node('codeBlock', null, [schema.text(source)])
const actions = { report: () => {}, restoreSelection: () => {} }

function canvasPreview(): CanvasPreview {
  return {
    kind: 'echarts', element: document.createElement('div'), option: {}, draw: vi.fn(),
    renderer: { snapshot: vi.fn(), suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn() },
  }
}

it('restores the same interactive chart synchronously on each viewport return and releases it on close', () => {
  const cache = new RichPreviewCache()
  const node = block('{}')
  const preview = canvasPreview()
  cache.put(node.content, preview, darkChartTheme())
  for (let visit = 0; visit < 2; visit++) {
    const target = document.createElement('div')
    const watcher = watchRichBlock(target, 'echarts', node.textContent, actions, cache, () => node.content)
    expect(target.firstElementChild).toBe(preview.element)
    expect(target.querySelector('[role="status"]')).toBeNull()
    watcher.destroy()
    expect(target.childNodes.length).toBe(0)
    expect(preview.renderer.dispose).not.toHaveBeenCalled()
  }
  expect(preview.renderer.resume).toHaveBeenCalledTimes(2)
  expect(preview.renderer.suspend).toHaveBeenCalledTimes(2)
  cache.clear()
  expect(preview.renderer.dispose).toHaveBeenCalledOnce()
})

it.each(['echarts', 'mermaid'] as const)('exports the displayed %s preview as PNG', async (kind) => {
  const cache = new RichPreviewCache()
  const node = block('Last rendered source')
  const target = document.createElement('div')
  const png = new Blob(['snapshot'], { type: 'image/png' })
  const drawImage = vi.fn()
  const context = { fillRect: vi.fn(), drawImage } as unknown as CanvasRenderingContext2D
  const mocks: { mockRestore: () => void }[] = [
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context),
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(png)),
  ]
  const chart = canvasPreview()
  const chartImage = document.createElement('canvas')
  chartImage.width = 100
  chartImage.height = 50
  vi.mocked(chart.renderer.snapshot).mockReturnValue(chartImage)
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.id = 'displayed-mermaid'
  svg.setAttribute('viewBox', '0 0 100 50')
  if (kind === 'echarts') cache.put(node.content, chart, darkChartTheme())
  else {
    mocks.push(
      vi.spyOn(HTMLImageElement.prototype, 'decode').mockResolvedValue(undefined),
      vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(100),
      vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(50),
    )
    cache.put(node.content, { kind, element: svg, svg: svg.outerHTML }, darkChartTheme())
  }
  const watcher = watchRichBlock(target, kind, node.textContent, actions, cache, () => node.content)
  try {
    watcher.update('Source edited while the previous preview is still visible')
    expect(await watcher.snapshot()).toBe(png)
    if (kind === 'echarts') {
      expect(chart.renderer.snapshot).toHaveBeenCalledOnce()
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(chartImage, 0, 0, 100, 50)
    } else {
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLImageElement), 0, 0, 200, 100)
    }
  } finally {
    watcher.destroy()
    cache.clear()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('completes the first Mermaid copy requested while its preview is loading', async () => {
  const { default: mermaid } = await import('mermaid')
  const renderCount = vi.mocked(mermaid.render).mock.calls.length
  vi.mocked(mermaid.render).mockImplementationOnce(async (id) => ({
    svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"></svg>`,
    diagramType: 'flowchart', width: 120, height: 80, warnings: [],
  }))
  const png = new Blob(['snapshot'], { type: 'image/png' })
  const drawImage = vi.fn()
  const context = { fillRect: vi.fn(), drawImage } as unknown as CanvasRenderingContext2D
  const mocks = [
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context),
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(png)),
    vi.spyOn(HTMLImageElement.prototype, 'decode').mockResolvedValue(undefined),
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(120),
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(80),
  ]
  const cache = new RichPreviewCache()
  const target = document.createElement('div')
  const node = block('flowchart LR\nFirstCopy --> ReadyPreview')
  let showPreview!: () => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) {
      showPreview = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
    }
    observe() {}
    disconnect() {}
  })
  const watcher = watchRichBlock(target, 'mermaid', node.textContent, actions, cache, () => node.content)
  try {
    expect(target.querySelector('.rich-preview-loading')).toBeTruthy()
    const copy = watcher.snapshot()
    showPreview()
    expect(await copy).toBe(png)
    expect(mermaid.render).toHaveBeenCalledTimes(renderCount + 1)
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLImageElement), 0, 0, 240, 160)
  } finally {
    watcher.destroy()
    cache.clear()
    vi.unstubAllGlobals()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('restores the rendered SVG and misses after a source or theme change', () => {
  const cache = new RichPreviewCache()
  const node = block('flowchart LR\nA --> B')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.id = 'rendered'
  cache.put(node.content, { kind: 'mermaid', element: svg, svg: svg.outerHTML }, darkChartTheme())
  const target = document.createElement('div')
  const watcher = watchRichBlock(target, 'mermaid', node.textContent, actions, cache, () => node.content)
  expect(target.firstElementChild).toBe(svg)
  watcher.destroy()
  expect(cache.take(block('flowchart LR\nB --> C').content, 'mermaid')).toBeUndefined()
  expect(cache.take(node.content, 'mermaid')?.element).toBe(svg)
  const canvas = canvasPreview()
  cache.put(node.content, canvas, !darkChartTheme())
  expect(cache.take(node.content, 'echarts')).toBeUndefined()
  expect(canvas.renderer.dispose).toHaveBeenCalledOnce()
})

it('restores rendered charts across file switches and reuses in-flight parsing', async () => {
  const requests: { id: number; source: string }[] = []
  let reply!: (data: { id: number; option: object }) => void
  class ChartWorker {
    onmessage?: (event: { data: { id: number; option: object } }) => void
    postMessage(request: (typeof requests)[number]) {
      requests.push(request)
      reply = (data) => this.onmessage?.({ data })
    }
  }
  class VisibleObserver {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]) }
    disconnect() {}
  }
  vi.stubGlobal('Worker', ChartWorker)
  vi.stubGlobal('IntersectionObserver', VisibleObserver)
  const scrollRoot = document.createElement('div')
  const element = scrollRoot.appendChild(document.createElement('div'))
  document.body.append(scrollRoot)
  let activeDocument = '/vault/other.md'
  const editor = createEditor({
    element, scrollRoot, markdown: '# Another file', onUpdate: vi.fn(), imageContext: () => activeDocument,
  })
  const load = (path: string, markdown: string) => {
    activeDocument = path
    editor.loadMarkdown(markdown)
  }
  const { default: mermaid } = await import('mermaid')
  const chart = (source: string) => ['```echarts', source, '```'].join('\n')
  const firstSource = '{"series":[]}'
  const diagram = '```mermaid\nflowchart LR\nA --> B\n```'
  const documentWithCharts = [chart(firstSource), diagram].join('\n\n')
  const chartView = () => element.querySelector('.inline-echarts-canvas')
  const diagramView = () => element.querySelector('svg[id^="onebox-diagram-"]')
  const originalTheme = document.documentElement.dataset.theme
  try {
    load('/vault/charts.md', documentWithCharts)
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    load('/vault/other.md', '# Another file')
    load('/vault/charts.md', documentWithCharts)
    reply({ id: requests[0].id, option: { series: [] } })
    await vi.waitFor(() => {
      expect(chartView()).toBeTruthy()
      expect(diagramView(), element.querySelector('.mermaid-diagnostic')?.textContent ?? '').toBeTruthy()
    })
    const firstChart = chartView()
    const firstDiagram = diagramView()

    load('/vault/other.md', documentWithCharts)
    await vi.waitFor(() => {
      expect(chartView()).toBeTruthy()
      expect(diagramView()).toBeTruthy()
    })
    expect(chartView()).not.toBe(firstChart)
    expect(diagramView()!.id).not.toBe(firstDiagram!.id)

    load('/vault/charts.md', documentWithCharts)
    await vi.waitFor(() => {
      expect(chartView()).toBe(firstChart)
      expect(diagramView()).toBe(firstDiagram)
    })
    expect(element.querySelector('.rich-preview-loading')).toBeNull()
    expect(requests).toHaveLength(1)
    expect(mermaid.render).toHaveBeenCalledOnce()

    document.documentElement.dataset.theme = darkChartTheme() ? 'light' : 'dark'
    await vi.waitFor(() => {
      expect(chartView()).toBeTruthy()
      expect(chartView()).not.toBe(firstChart)
      expect(diagramView()).not.toBe(firstDiagram)
      expect(mermaid.render).toHaveBeenCalledTimes(2)
    })
    expect(requests).toHaveLength(1)

    const changedSource = '{"series":[{"type":"bar","data":[2]}]}'
    editor.loadMarkdown([chart(changedSource), diagram.replace('A --> B', 'A --> C')].join('\n\n'))
    await vi.waitFor(() => {
      expect(requests.map(({ source }) => source)).toEqual([firstSource, changedSource])
      expect(mermaid.render).toHaveBeenCalledTimes(3)
    })
    reply({ id: requests[1].id, option: { series: [{ type: 'bar', data: [2] }] } })
    await vi.waitFor(() => expect(chartView()).toBeTruthy())
  } finally {
    editor.destroy()
    if (originalTheme === undefined) delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = originalTheme
    scrollRoot.remove()
    vi.unstubAllGlobals()
  }
})
