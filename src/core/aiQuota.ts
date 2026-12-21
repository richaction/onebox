import { t } from '../i18n'
import type { AiUsage } from '../io/ai'

function windowName(minutes?: number | null) {
  if (minutes === 1440) return t('Daily limit')
  if (minutes === 10080) return t('Weekly limit')
  if (!minutes || minutes < 0) return t('Usage limit')
  if (minutes % 1440 === 0) return t('{0}-day limit', minutes / 1440)
  if (minutes % 60 === 0) return t('{0}-hour limit', minutes / 60)
  return t('{0}-minute limit', minutes)
}

export function quotaWindows(usage?: AiUsage) {
  const windows = [usage?.primary, usage?.secondary]
    .filter((window) => window != null)
    .filter((window) => Number.isFinite(window.usedPercent))
    .sort((a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity))
    .map((window) => ({
      label: windowName(window.windowDurationMins),
      remaining: Math.round(100 - Math.max(0, Math.min(100, window.usedPercent))),
      resetsAt: window.resetsAt,
    }))
  return {
    windows,
    limiting: windows.reduce<typeof windows[number] | undefined>(
      (lower, window) => !lower || window.remaining < lower.remaining ? window : lower,
      undefined,
    ),
  }
}
