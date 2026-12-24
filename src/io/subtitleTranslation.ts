import { t } from '../i18n'
import { translateBatch, translationModel } from './translation'
import type { Track } from '../core/subtitleTimeline'

// Only count complete line objects from the structured response. The final
// message is still validated as a whole before any translations are saved.
function streamedLines(prefix: string, offset: number, size: number) {
  const end = prefix.lastIndexOf('}')
  try {
    const { lines } = JSON.parse(prefix.slice(0, end + 1) + ']}')
    if (!Array.isArray(lines) || lines.length >= size) return 0
    const ids = new Set<number>()
    for (const { id, text } of lines) {
      if (!Number.isInteger(id) || id < offset || id >= offset + size || typeof text !== 'string' || !text.trim()) return 0
      ids.add(id)
    }
    return ids.size
  } catch { return 0 } // A brace can also be part of an unfinished subtitle string.
}

export async function translateTrack(track: Track, signal: AbortSignal, progress: (count: number) => void, selected?: Awaited<ReturnType<typeof translationModel>>) {
  const model = selected ?? await translationModel()
  const { language, cues } = track
  const target = language === 'en' ? 'zh' : 'en'
  const translated = cues.map(c => ({ ...c }))
  const size = 30
  for (let offset = 0; offset < cues.length; offset += size) {
    signal.throwIfAborted()
    const lines = cues.slice(offset, offset + size).map((c, i) => ({ id: offset + i, text: c[language] }))
    const context = translated.slice(Math.max(0, offset - 3), offset).map(({ en, zh }) => ({ en, zh }))
    let reported = 0
    const { lines: result } = await translateBatch('subtitles', JSON.stringify({ target, context, lines }), model, signal, prefix => {
      const count = streamedLines(prefix, offset, lines.length)
      if (count > reported) {
        reported = count
        progress(offset + count)
      }
    })
    signal.throwIfAborted()
    if (!Array.isArray(result) || result.length !== lines.length) throw new Error(t('Caption translation count mismatch'))
    const byId = new Map(result.map(item => [item.id, item.text]))
    for (const { id } of lines) {
      const text = byId.get(id)
      if (typeof text !== 'string' || !text.trim() || text.length > 1000) throw new Error(t('Missing translations or invalid caption numbers'))
      translated[id][target] = text.trim().replace(/\s+/g, ' ')
    }
    progress(offset + lines.length)
  }
  return { language, cues: translated }
}
