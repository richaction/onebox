import { t } from '../i18n'
import MarkdownIt from 'markdown-it'
import type { AiRevision, AiRevisionMethod } from './aiDocument'

const markdown = MarkdownIt({ html: false, linkify: false }).disable(['image', 'link', 'autolink'])
const escape = markdown.utils.escapeHtml
markdown.renderer.rules.text = (tokens, index, _options, env) =>
  escape(tokens[index].content).replace(/\[(\d{1,2})\]/gu, (label, id: string) => {
    const ref = Number(id)
    return ref >= 1 && ref <= Number(env?.citationCount)
      ? `<button type="button" class="ai-citation" data-reference="${ref - 1}" aria-label="${t('View reference {0}', ref)}">${label}</button>`
      : label
  })

export function aiAnswerHtml(answer: string, references: number) {
  return markdown.render(answer, { citationCount: references })
}
/** Only complete, well-targeted responses may change the document. */
export function decodeAiAnswer(raw: string, citations = 0): { answer: string; revision?: AiRevision & { placement: AiRevisionMethod } } {
  try {
    const data = JSON.parse(raw)
    if (typeof data?.answer !== 'string') return { answer: raw }
    const answer: string = data.answer
    const patch = data.revision
    // Threads started with the older schema can still return the full answer here.
    if (patch === null && answer.trim() && answer.length <= 120_000) {
      const markdown = citations ? answer.replace(/\s?\[(\d+)\](?!\()/gu, (label, id) =>
        Number(id) > 0 && Number(id) <= citations ? '' : label) : answer
      return { answer, revision: { markdown, reference: null, placement: 'below' } }
    }
    // Threads started before the text moved to the end call it markdown.
    const markdown = patch?.text ?? patch?.markdown
    if (typeof markdown !== 'string' || markdown.length > 120_000) return { answer }
    const { reference, placement } = patch
    const { from, to } = patch.blocks ?? {}
    if (patch.blocks != null && (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(to) || to < from)) return { answer }
    if (reference != null && (!Number.isSafeInteger(reference) || reference < 1 || patch.blocks != null)) return { answer }
    if (placement !== 'below' && placement !== 'replace') return { answer }
    if (placement === 'replace' && reference == null && !patch.blocks) return { answer }
    if (!markdown.trim() && (placement !== 'replace' || markdown !== '')) return { answer }
    return { answer, revision: { markdown, reference: reference ?? null, placement, ...(patch.blocks && { blocks: { from, to } }) } }
  } catch { return { answer: partialAiAnswer(raw) || raw } }
}

/** The text for the document so far, once it is known where it goes. */
export function partialAiRevision(raw: string): AiRevision & { placement: AiRevisionMethod } | undefined {
  // Quotes inside of a string are escaped, so this is the field itself.
  const field = /,\s*"text"\s*:\s*(?=")/u.exec(raw)
  if (!field) return
  const text = /^"(?:[^"\\]|\\(?:u[\da-f]{4}|[^u]))*/iu.exec(raw.slice(field.index + field[0].length))
  try {
    const { revision } = decodeAiAnswer(raw.slice(0, field.index) + ',"text":' + text![0] + '"}}')
    return revision?.markdown.trim() ? revision : undefined
  } catch { return }
}

export function partialAiAnswer(raw: string) {
  const match = /"answer"\s*:\s*("(?:[^"\\]|\\(?:u[\da-f]{4}|[^u]))*)/iu.exec(raw)
  if (!match) return ''
  try { return JSON.parse(match[1] + '"') as string }
  catch { return '' }
}
