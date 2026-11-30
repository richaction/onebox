export const defaultChartScale = 100
export const minChartScale = 20
export const maxChartScale = 200

export type DiagramSize = { width: number; height: number }

export function applyDiagramSize(element: HTMLElement, { width, height }: DiagramSize) {
  element.dataset.diagramSize = ''
  element.style.setProperty('--chart-aspect', String(width / height))
  element.style.setProperty('--chart-natural-width', `${width}px`)
}

export function chartFenceSizing(info: string) {
  const suffix = /[ \t]+onebox-scale=(\d{1,3})$/u.exec(info)
  const scale = Number(suffix?.[1])
  return suffix && scale >= minChartScale && scale <= maxChartScale
    ? { language: info.slice(0, suffix.index), scale }
    : { language: info, scale: defaultChartScale }
}
