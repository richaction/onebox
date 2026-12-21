import { t } from '../i18n'
import { invoke } from './invoke'
import { ai, type AiModel } from './ai'

export async function translationModel() {
  const models = await ai.models()
  const preferred = localStorage.getItem('onebox.ai.model')
  const model = models.find(m => m.model === preferred) ?? models.find(m => m.isDefault) ?? models[0]
  if (!model) throw new Error(t('Sign in with ChatGPT in the AI sidebar first'))
  return model
}

export async function translateBatch(purpose: 'subtitles' | 'translation', text: string, selected: AiModel | Promise<AiModel>,
  signal: AbortSignal, onLine?: (prefix: string) => void) {
  signal.throwIfAborted()
  const [opened, choice] = await Promise.allSettled([ai.newThread(purpose), selected])
  if (opened.status === 'rejected') throw opened.reason
  const thread = opened.value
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
    if (choice.status === 'rejected') throw choice.reason
    const model = choice.value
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
    const effort = purpose === 'translation'
      ? ['none', 'minimal', 'low'].find(level => model.supportedReasoningEfforts?.some(option => option.reasoningEffort === level))
      : undefined
    turn = await ai.start(thread, text, model.model, effort ?? model.defaultReasoningEffort, { purpose })
    return JSON.parse(await result.promise) as { lines?: { id: number; text: string }[]; text?: string }
  } finally {
    signal.removeEventListener('abort', abort)
    unsubscribe?.()
    if (turn && signal.aborted) await ai.stop(thread, turn).catch(() => {})
    await ai.closeThread(thread).catch(() => {})
  }
}

export const translationPreference = 'onebox.search.translation'
export function searchEngine() {
  return localStorage.getItem(translationPreference) === 'hymt' ? 'hymt' : 'gpt'
}

export const localTranslation = {
  async prepare(signal: AbortSignal) {
    const { ensurePlugin } = await import('../ui/subtitlePlugins')
    return ensurePlugin('hymt', signal)
  },
  async run(text: string, signal: AbortSignal) {
    const id = 'subtitle:translation:' + crypto.randomUUID()
    const cancel = () => void invoke('cancel_media_import', { id }).catch(() => {})
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await invoke<string>('translate_local', { text, id })
    } finally { signal.removeEventListener('abort', cancel) }
  },
}

export async function translateSource(excerpt: string, signal: AbortSignal, engine = searchEngine()) {
  if (!excerpt) return ''
  signal.throwIfAborted()
  if (engine === 'hymt' && !await localTranslation.prepare(signal)) return ''
  signal.throwIfAborted()
  const model = engine === 'gpt' ? translationModel() : undefined
  const parts: string[] = []
  let rest = excerpt
  while (rest) {
    signal.throwIfAborted()
    let end = Math.min(rest.length, model ? 5000 : 1600)
    if (end < rest.length) {
      for (const separator of ['\n', '. ', ' ']) {
        const split = rest.lastIndexOf(separator, end - separator.length)
        if (split > end / 2) { end = split + separator.length; break }
      }
      if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--
    }
    const chunk = rest.slice(0, end)
    const text = model ? (await translateBatch('translation', chunk, model, signal)).text
      : await localTranslation.run(chunk, signal)
    signal.throwIfAborted()
    if (typeof text !== 'string' || !text.trim()) throw new Error(t('Translation interrupted'))
    parts.push(text.trim())
    rest = rest.slice(end).trimStart()
  }
  return parts.join('\n\n')
}
