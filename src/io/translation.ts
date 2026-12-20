import { t } from '../i18n'
import { ai, type AiModel } from './ai'

export async function translationModel() {
  const models = await ai.models()
  const preferred = localStorage.getItem('onebox.ai.model')
  const model = models.find(m => m.model === preferred) ?? models.find(m => m.isDefault) ?? models[0]
  if (!model) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
  return model
}

export async function translateBatch(purpose: 'subtitles' | 'translation', text: string, model: AiModel,
  signal: AbortSignal, onLine?: (prefix: string) => void) {
  signal.throwIfAborted()
  const thread = await ai.newThread(purpose)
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
      if (event.method === 'item/agentMessage/delta' && onLine && !signal.aborted) {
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
    turn = await ai.start(thread, text, model.model, model.defaultReasoningEffort, { purpose })
    return JSON.parse(await result.promise) as { lines?: { id: number; text: string }[]; text?: string }
  } finally {
    signal.removeEventListener('abort', abort)
    unsubscribe?.()
    if (turn && signal.aborted) await ai.stop(thread, turn).catch(() => {})
    await ai.closeThread(thread).catch(() => {})
  }
}

export async function translateSource(excerpt: string, signal: AbortSignal) {
  const model = await translationModel()
  const parts = []
  let rest = excerpt
  while (rest) {
    let end = Math.min(rest.length, 5000)
    if (end < rest.length) {
      for (const separator of ['\n', '. ', ' ']) {
        const split = rest.lastIndexOf(separator, end - separator.length)
        if (split > 2500) { end = split + separator.length; break }
      }
      if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--
    }
    const { text } = await translateBatch('translation', rest.slice(0, end), model, signal)
    if (typeof text !== 'string' || !text.trim()) throw new Error(t('Translation interrupted'))
    parts.push(text.trim())
    rest = rest.slice(end).trimStart()
  }
  return parts.join('\n\n')
}
