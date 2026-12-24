import { t } from '../i18n'
import { invoke } from './invoke'
import type { AiModel } from './ai'
import { NoAiModel, preferredModel as translationModel, structuredTurn } from './structuredTurn'

export { translationModel }
export const translateBatch = structuredTurn<{ lines?: { id: number; text: string }[]; text?: string }>

export const translationPreference = 'onebox.search.translation'
export function searchEngine() {
  return localStorage.getItem(translationPreference) === 'hymt' ? 'hymt' : 'gpt'
}

export const localTranslation = {
  async installed() {
    const info = await invoke<{ supported: boolean; hymt?: { ready: boolean } }>('subtitle_plugins')
    return info.supported && !!info.hymt?.ready
  },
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

type Engine = ReturnType<typeof searchEngine>

export async function translateSource(excerpt: string, signal: AbortSignal, engine: Engine = searchEngine()) {
  return (await translateWithEngine(excerpt, signal, engine)).text
}

// Never cross from an explicitly local engine to a remote one. Auto-fallback
// uses an installed engine only and restarts from the original, not mixed chunks.
export async function translateWithEngine(excerpt: string, signal: AbortSignal, engine: Engine, cachedLocal?: string): Promise<{ engine: Engine; text: string }> {
  if (!excerpt) return { engine, text: '' }
  signal.throwIfAborted()
  if (engine === 'gpt') {
    try {
      const model = await translationModel()
      return { engine, text: await translateChunks(excerpt, signal, model) }
    } catch (error) {
      signal.throwIfAborted()
      if (cachedLocal) return { engine: 'hymt', text: cachedLocal }
      if (!await localTranslation.installed().catch(() => false)) {
        if (error instanceof NoAiModel) throw new Error(t('Sign in to ChatGPT in Settings or install the local translation plugin.'), { cause: error })
        throw error
      }
    }
  } else if (!await localTranslation.prepare(signal)) return { engine, text: '' }
  return { engine: 'hymt', text: await translateChunks(excerpt, signal) }
}

async function translateChunks(excerpt: string, signal: AbortSignal, model?: AiModel) {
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
