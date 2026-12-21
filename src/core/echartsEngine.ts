import { t } from '../i18n'
import { init, registerMap, use, type EChartsCoreOption } from 'echarts/core'
import {
  BarChart, BoxplotChart, CandlestickChart, EffectScatterChart, FunnelChart, GaugeChart, GraphChart,
  HeatmapChart, LineChart, MapChart, ParallelChart, PictorialBarChart, PieChart, RadarChart, SankeyChart,
  ScatterChart, SunburstChart, ThemeRiverChart, TreeChart, TreemapChart,
} from 'echarts/charts'
import {
  AriaComponent, AxisPointerComponent, CalendarComponent, DataZoomComponent, DatasetComponent,
  GeoComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent,
  MarkPointComponent, ParallelComponent, PolarComponent, RadarComponent, SingleAxisComponent, TitleComponent,
  TooltipComponent, TransformComponent, VisualMapComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { darkChartTheme } from './richPreviewCache'

use([
  BarChart, BoxplotChart, CandlestickChart, EffectScatterChart, FunnelChart, GaugeChart, GraphChart,
  HeatmapChart, LineChart, MapChart, ParallelChart, PictorialBarChart, PieChart, RadarChart, SankeyChart,
  ScatterChart, SunburstChart, ThemeRiverChart, TreeChart, TreemapChart,
  AriaComponent, AxisPointerComponent, CalendarComponent, DataZoomComponent, DatasetComponent,
  GeoComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent,
  MarkPointComponent, ParallelComponent, PolarComponent, RadarComponent, SingleAxisComponent, TitleComponent,
  TooltipComponent, TransformComponent, VisualMapComponent, CanvasRenderer,
])

const inkPalettes = {
  light: ['#3d7cf7', '#257d99', '#6255bd', '#268278', '#ac633f', '#77568b'],
  dark: ['#73a1ff', '#62bdde', '#a899ff', '#5cc6b1', '#efaa79', '#d7a3e4'],
}

export function chartConfiguration(option: EChartsCoreOption, mapName: string, dark = false): EChartsCoreOption {
  const { geoJSON, tooltip = { trigger: 'item' }, ...configuration } = option
  const palette = dark ? inkPalettes.dark : inkPalettes.light
  const usesDefaultColors = configuration.color == null
  configuration.color ??= palette
  configuration.backgroundColor ??= dark ? '#172841' : '#f1f5ff'
  if (geoJSON) {
    if (typeof geoJSON !== 'object' || !('type' in geoJSON) || geoJSON.type !== 'FeatureCollection') {
      throw new Error(t('Maps require an embedded GeoJSON FeatureCollection'))
    }
    registerMap(mapName, geoJSON as Parameters<typeof registerMap>[1])
    const attachMap = (item: unknown) => item && typeof item === 'object' ? ({ ...item, map: mapName }) : item
    if (configuration.geo) configuration.geo = Array.isArray(configuration.geo)
      ? configuration.geo.map(attachMap) : attachMap(configuration.geo)
    const attachMapSeries = (item: unknown) => item && typeof item === 'object' && 'type' in item && item.type === 'map'
      ? attachMap(item) : item
    if (configuration.series) configuration.series = Array.isArray(configuration.series)
      ? configuration.series.map(attachMapSeries) : attachMapSeries(configuration.series)
  }
  if (tooltip) configuration.tooltip = (Array.isArray(tooltip) ? tooltip : [tooltip])
    .map((entry) => ({ ...entry, renderMode: 'richText' }))
  if (usesDefaultColors && configuration.series) {
    const styleBar = (series: unknown, index: number) => {
      if (!series || typeof series !== 'object' || !('type' in series) || series.type !== 'bar') return series
      const { color, colorBy, itemStyle } = series as Record<string, unknown>
      const style = itemStyle && typeof itemStyle === 'object' ? itemStyle as Record<string, unknown> : undefined
      if (color || colorBy === 'data' || style?.color != null) return series
      return {
        ...series,
        itemStyle: {
          borderRadius: 4,
          ...style,
          color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [
            { offset: 0, color: palette[index % palette.length] },
            { offset: 1, color: dark ? '#223d88' : '#183f92' },
          ] },
        },
      }
    }
    configuration.series = Array.isArray(configuration.series)
      ? configuration.series.map(styleBar) : styleBar(configuration.series, 0)
  }
  if (configuration.grid == null && configuration.xAxis && configuration.yAxis
    && !configuration.title && !configuration.legend && !configuration.dataZoom && !configuration.visualMap) {
    // Let ECharts fit the axis labels inside the canvas with its default overflow prevention.
    configuration.grid = { left: 10, right: 10, top: 12, bottom: 10 }
  }
  return { ...configuration, animation: false }
}

export function drawChart(target: HTMLElement, option: EChartsCoreOption, mapName: string) {
  const dark = darkChartTheme()
  const configuration = chartConfiguration(option, mapName, dark)
  const canvas = init(target, dark ? 'dark' : undefined, {
    renderer: 'canvas', devicePixelRatio: Math.min(devicePixelRatio, 2),
  })
  const dispose = () => {
    canvas.dispose()
    // ECharts retains registered maps after dispose. Drop the heavy GeoJSON for this chart.
    if (option.geoJSON) registerMap(mapName, { type: 'FeatureCollection', features: [] })
  }
  try {
    canvas.setOption(configuration)
  } catch (error) {
    dispose()
    throw error
  }
  // ZRender listens for mousemove in WebKit. A pointer move after a selection
  // click can arrive without its compatibility mouse event.
  const zr = canvas.getZr()
  const viewport = zr.painter.getViewportRoot()
  let pendingHover: PointerEvent | undefined
  let hoverFrame = 0
  const cancelHover = () => {
    if (hoverFrame) cancelAnimationFrame(hoverFrame)
    hoverFrame = 0
    pendingHover = undefined
  }
  const trackHover = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || event.buttons !== 0) return
    pendingHover = event
    if (hoverFrame) return
    hoverFrame = requestAnimationFrame(() => {
      const move = pendingHover
      hoverFrame = 0
      pendingHover = undefined
      if (move) viewport.dispatchEvent(new MouseEvent('mousemove', {
        clientX: move.clientX, clientY: move.clientY,
        altKey: move.altKey, ctrlKey: move.ctrlKey, metaKey: move.metaKey, shiftKey: move.shiftKey,
      }))
    })
  }
  const listeners = new AbortController()
  const listen = { capture: true, signal: listeners.signal }
  viewport.addEventListener('pointermove', trackHover, listen)
  viewport.addEventListener('pointerleave', cancelHover, listen)
  viewport.addEventListener('pointerdown', cancelHover, listen)
  viewport.addEventListener('pointercancel', cancelHover, listen)
  zr.on('mousemove', cancelHover)
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  const cancelResize = () => {
    clearTimeout(resizeTimer)
    resizeTimer = undefined
    delete target.dataset.resizePreview
  }
  const size = new ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width)
    const height = Math.floor(entry.contentRect.height)
    clearTimeout(resizeTimer)
    const redraw = () => {
      cancelResize()
      if (width > 0 && height > 0 && (width !== canvas.getWidth() || height !== canvas.getHeight())) {
        canvas.resize({ width, height })
      }
    }
    if (target.closest('.chart-surface[data-resizing]')) {
      // Stretch the rendered bitmap while the pointer moves. Redraw at its
      // actual resolution once the size settles, even if release didn't resize it.
      target.dataset.resizePreview = ''
      resizeTimer = setTimeout(redraw, 80)
    } else redraw()
  })
  size.observe(target)
  return {
    snapshot: () => canvas.renderToCanvas(),
    suspend() {
      cancelHover()
      cancelResize()
      size.disconnect()
      canvas.getZr().animation.stop()
    },
    resume() {
      size.observe(target)
      canvas.getZr().wakeUp()
    },
    dispose() {
      cancelHover()
      cancelResize()
      listeners.abort()
      zr.off('mousemove', cancelHover)
      size.disconnect()
      dispose()
    },
  }
}
