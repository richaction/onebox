import { t } from '../i18n'
import { ai, type AiEvent, type AiModel, type Purpose } from './ai'

export type StepUpdate = Extract<AiEvent, { method: 'item/step' }>['params']['step']

export class NoAiModel extends Error {}

export async function preferredModel(purpose?: 'notesummaries') {
  const models = await ai.models()
  if (purpose === 'notesummaries') {
    const light = models.find(m => /\b(?:mini|nano)\b/i.test(m.model + ' ' + (m.displayName ?? '')))
    if (light) return light
  }
  const preferred = localStorage.getItem('onebox.ai.model')
  const model = models.find(m => m.model === preferred) ?? models.find(m => m.isDefault) ?? models[0]
  if (!model) throw new NoAiModel(t('Sign in with ChatGPT in the AI sidebar first'))
  return model
}

export async function structuredTurn<T>(purpose: Exclude<Purpose, 'layout'>, text: string, selected: AiModel | Promise<AiModel>,
  signal: AbortSignal, onLine?: (prefix: string) => void, onStep?: (step: StepUpdate) => void) {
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
      if (event.method === 'item/step' && !signal.aborted) onStep?.(event.params.step)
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
        else result.reject(new Error(event.params.turn.error?.message ?? t(purpose === 'translation' || purpose === 'subtitles' ? 'Translation interrupted' : purpose === 'noteanswer' || purpose === 'notequeries' ? 'The answer was interrupted' : 'Research interrupted')))
      }
    })
    signal.throwIfAborted()
    const effort = purpose === 'translation' || purpose === 'queries' || purpose === 'match' || purpose === 'posts' || purpose === 'digest' || purpose === 'senses' || purpose === 'accounts' || purpose === 'feeds' || purpose === 'notesummaries' || purpose === 'notequeries'
      ? ['none', 'minimal', 'low'].find(level => model.supportedReasoningEfforts?.some(option => option.reasoningEffort === level))
      : undefined
    turn = await ai.start(thread, text, model.model, effort ?? model.defaultReasoningEffort, { purpose })
    return JSON.parse(await result.promise) as T
  } finally {
    signal.removeEventListener('abort', abort)
    unsubscribe?.()
    if (turn && signal.aborted) await ai.stop(thread, turn).catch(() => {})
    await ai.closeThread(thread).catch(() => {})
  }
}
