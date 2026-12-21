import { t } from '../i18n'
import { invoke } from './invoke'
import { preferredModel as translationModel, structuredTurn } from './structuredTurn'

export { translationModel }
export const translateBatch = structuredTurn<{ lines?: { id: number; text: string }[]; text?: string }>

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
