import { expect, it, vi } from 'vitest'
import { schema } from '../src/core/schema'
import { watchRichBlock } from '../src/core/richBlock'
import { darkChartTheme, RichPreviewCache, type CanvasPreview } from '../src/core/richPreviewCache'

const block = (source: string) => schema.node('codeBlock', null, [schema.text(source)])
const actions = { report: () => {}, restoreSelection: () => {} }

function canvasPreview(): CanvasPreview {
  return {
    kind: 'echarts', element: document.createElement('div'), option: {}, draw: vi.fn(),
    renderer: { suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn() },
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
