import { t } from '../i18n'
import { ai, type AiModel } from './ai'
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

async function translateBatch(text: string, model: AiModel, signal: AbortSignal, onLine: (prefix: string) => void) {
  const thread = await ai.newThread('subtitles')
  let turn: string | undefined
  let output = ''
  let prefix = ''
  let itemId: string | undefined
  let unsubscribe: (() => void) | undefined
  const result = Promise.withResolvers<string>()
  void result.promise.catch(() => {}) // Cancellation may arrive before turn/start returns.
  const abort = () => result.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    unsubscribe = await ai.events(event => {
      if (event.method === 'disconnected') return result.reject(new Error(t('GPT disconnected')))
      if (!('params' in event) || !('threadId' in event.params) || event.params.threadId !== thread) return
      if (event.method === 'turn/started') turn = event.params.turn.id
      if (event.method === 'item/agentMessage/delta' && !signal.aborted) {
        if (itemId !== event.params.itemId) {
          itemId = event.params.itemId
          prefix = ''
        }
        prefix += event.params.delta
        if (event.params.delta.includes('}')) onLine(prefix)
      }
      if (event.method === 'item/completed' && event.params.item.type === 'agentMessage' &&
          event.params.item.phase !== 'commentary') output = event.params.item.text
      if (event.method === 'turn/completed') {
        if (event.params.turn.status === 'completed') result.resolve(output)
        else result.reject(new Error(event.params.turn.error?.message ?? t('Translation interrupted')))
      }
    })
    signal.throwIfAborted()
    turn = await ai.start(thread, text, model.model, model.defaultReasoningEffort, { purpose: 'subtitles' })
    return JSON.parse(await result.promise).lines as { id: number; text: string }[]
  } finally {
    signal.removeEventListener('abort', abort)
    unsubscribe?.()
    if (turn && signal.aborted) await ai.stop(thread, turn).catch(() => {})
    await ai.closeThread(thread).catch(() => {})
  }
}

export async function translateTrack(track: Track, signal: AbortSignal, progress: (count: number) => void) {
  const models = await ai.models()
  const preferred = localStorage.getItem('onebox.ai.model')
  const model = models.find(m => m.model === preferred) ?? models.find(m => m.isDefault) ?? models[0]
  if (!model) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
  const { language, cues } = track
  const target = language === 'en' ? 'zh' : 'en'
  const translated = cues.map(c => ({ ...c }))
  const size = 30
  for (let offset = 0; offset < cues.length; offset += size) {
    signal.throwIfAborted()
    const lines = cues.slice(offset, offset + size).map((c, i) => ({ id: offset + i, text: c[language] }))
    const context = translated.slice(Math.max(0, offset - 3), offset).map(({ en, zh }) => ({ en, zh }))
    let reported = 0
    const result = await translateBatch(JSON.stringify({ target, context, lines }), model, signal, prefix => {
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
