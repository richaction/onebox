import { t } from '../i18n'
const months = [t('January'), t('February'), t('March'), t('April'), t('May')]
const cartesian = { xAxis: { type: 'category', data: months }, yAxis: { type: 'value' } }
const values = [12, 19, 14, 23, 30]
const categories = months.map((name, index) => ({ name, value: values[index] }))

export const chartTemplates = [
  { label: t('Bar chart'), key: 'bar', option: { ...cartesian, series: [{ type: 'bar', data: values }] } },
  { label: t('Line chart'), key: 'line', option: { ...cartesian, series: [{ type: 'line', data: values }] } },
  { label: t('Pie chart'), key: 'pie', option: { series: [{ type: 'pie', radius: ['35%', '65%'], data: categories }] } },
  { label: t('Scatter plot'), key: 'scatter', option: { xAxis: {}, yAxis: {}, series: [{ type: 'scatter', data: [[2, 5], [5, 4], [7, 11], [9, 8], [12, 15]] }] } },
  { label: t('Radar chart'), key: 'radar', option: {
    radar: { indicator: [t('Speed'), t('Quality'), t('Cost'), t('Stability'), t('Usability')].map((name) => ({ name, max: 100 })) },
    series: [{ type: 'radar', data: [{ value: [77, 83, 60, 92, 88] }] }],
  } },
  { label: t('Heatmap'), key: 'heatmap', option: {
    xAxis: cartesian.xAxis, yAxis: { type: 'category', data: [t('Morning'), t('Afternoon')] },
    visualMap: { min: 0, max: 30, show: false },
    series: [{ type: 'heatmap', data: values.flatMap((value, i) => [[i, 0, value], [i, 1, 30 - value]]) }],
  } },
  { label: t('Candlestick'), key: 'candlestick', option: {
    ...cartesian, series: [{ type: 'candlestick', data: values.map((value) => [value, value + 4, value - 2, value + 6]) }],
  } },
  { label: t('Box plot'), key: 'boxplot', option: {
    ...cartesian, series: [{ type: 'boxplot', data: values.map((value) => [value - 5, value - 2, value, value + 3, value + 7]) }],
  } },
  { label: t('Treemap'), key: 'treemap', option: { series: [{ type: 'treemap', data: categories }] } },
  { label: t('Funnel'), key: 'funnel', option: { series: [{ type: 'funnel', data: categories }] } },
  { label: t('Gauge'), key: 'gauge', option: { series: [{ type: 'gauge', data: [{ value: 72 }] }] } },
  { label: t('Sankey'), key: 'sankey', option: {
    series: [{ type: 'sankey', data: [t('Visits'), t('Sign-ups'), t('Payments')].map((name) => ({ name })), links: [
      { source: t('Visits'), target: t('Sign-ups'), value: 30 }, { source: t('Sign-ups'), target: t('Payments'), value: 12 },
    ] }],
  } },
] as const

export type ChartTemplateKey = (typeof chartTemplates)[number]['key']
