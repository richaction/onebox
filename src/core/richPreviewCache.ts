import type { Fragment } from '@tiptap/pm/model'
import type { EChartsCoreOption } from 'echarts/core'
import type { drawChart } from './echartsEngine'

export function darkChartTheme() {
  const theme = document.documentElement.dataset.theme
  return theme === 'dark' || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
}

export type CanvasPreview = {
  kind: 'echarts'
  element: HTMLElement
  option: EChartsCoreOption
  renderer: ReturnType<typeof drawChart>
  draw: typeof drawChart
}

type Preview = CanvasPreview | { kind: 'mermaid'; element: SVGSVGElement; svg: string }
const cacheBudget = 96 * 1024 * 1024

// Keep completed previews local to one editor, including its recently closed documents.
export class RichPreviewCache {
  private entries = new Map<Fragment, { preview: Preview; dark: boolean; bytes: number; documentKey?: string }>()
  private bytes = 0

  take(key: Fragment, kind: Preview['kind'], documentKey?: string) {
    if (!this.entries.has(key) && documentKey !== undefined) key = this.documentEntry(documentKey) ?? key
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.bytes -= entry.bytes
    if (entry.preview.kind === kind && entry.dark === darkChartTheme()) return entry.preview
    if (entry.preview.kind === 'echarts') entry.preview.renderer.dispose()
  }

  put(key: Fragment, preview: Preview, dark: boolean, documentKey?: string) {
    preview.element.remove()
    const renderBytes = preview.kind === 'mermaid' ? preview.svg.length * 2 :
      Array.from(preview.element.querySelectorAll('canvas')).reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)
    const bytes = (key.size + (documentKey?.length ?? 0)) * 2 + renderBytes
    this.drop(key)
    const previous = documentKey === undefined ? undefined : this.documentEntry(documentKey)
    if (previous) this.drop(previous)
    if (bytes > cacheBudget) {
      if (preview.kind === 'echarts') preview.renderer.dispose()
      return
    }
    this.entries.set(key, { preview, dark, bytes, documentKey })
    this.bytes += bytes
    while (this.entries.size > 64 || this.bytes > cacheBudget) this.drop(this.entries.keys().next().value!)
  }

  private documentEntry(documentKey: string) {
    for (const [fragment, entry] of this.entries) {
      if (entry.documentKey === documentKey) return fragment
    }
  }

  private drop(key: Fragment) {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.preview.kind === 'echarts') entry.preview.renderer.dispose()
    this.bytes -= entry.bytes
    this.entries.delete(key)
  }

  clear() {
    for (const key of this.entries.keys()) this.drop(key)
  }
}
