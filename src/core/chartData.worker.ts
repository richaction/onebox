import { translator, type Locale } from '../i18n'

const blockedKeys = new Set(['__proto__', 'prototype', 'constructor', 'image', 'link', 'sourcelink', 'targetlink'])

function validate(value: unknown, t: ReturnType<typeof translator>, depth = 0): void {
  if (depth > 48) throw new Error(t('Chart configuration is nested too deeply'))
  if (typeof value === 'string' && /(?:image|url)\s*:\/\/|url\s*\(/iu.test(value)) {
    throw new Error(t('Charts only support embedded data and vector icons'))
  }
  if (Array.isArray(value)) {
    for (const item of value) validate(item, t, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (blockedKeys.has(key.toLowerCase())) throw new Error(t('Unsupported chart field · ') + key)
      validate(item, t, depth + 1)
    }
  }
}

self.onmessage = ({ data }: MessageEvent<{ id: number; source: string; locale: Locale }>) => {
  const { source, id } = data
  const t = translator(data.locale)
  try {
    const option = JSON.parse(source)
    if (!option || typeof option !== 'object' || Array.isArray(option)) throw new Error(t('Expected an ECharts JSON object'))
    validate(option, t)
    for (const series of Array.isArray(option.series) ? option.series : [option.series]) {
      if (series?.type === 'line' && Array.isArray(series.data) && series.data.length > 3_000) {
        series.sampling ??= 'lttb'
        series.showSymbol ??= false
      }
    }
    self.postMessage({ id, option })
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}

export {}
