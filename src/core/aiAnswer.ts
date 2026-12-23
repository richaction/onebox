import { t } from '../i18n'
import MarkdownIt from 'markdown-it'
import type { AiRevision } from './aiDocument'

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
export function decodeAiAnswer(raw: string): { answer: string; revision?: AiRevision } {
  try {
    const data = JSON.parse(raw)
    if (typeof data?.answer !== 'string') return { answer: raw }
    const patch = data.revision
    const { from, to } = patch?.blocks ?? {}
    const blocks = Number.isSafeInteger(from) && Number.isSafeInteger(to) ? { from, to } as { from: number; to: number } : undefined
    // Replacing a passage with nothing deletes it.
    const deletes = patch?.placement !== 'below' && (!!blocks || Number.isSafeInteger(patch?.reference))
    return {
      answer: data.answer,
      revision: typeof patch?.markdown === 'string' && (patch.markdown.trim() || deletes) && patch.markdown.length <= 120_000
        ? {
          markdown: patch.markdown, reference: Number.isSafeInteger(patch.reference) ? patch.reference : null,
          ...(patch.placement === 'below' && { placement: 'below' as const }),
          ...(blocks && { blocks }),
        }
        : undefined,
    }
  } catch { return { answer: raw } }
}

export function partialAiAnswer(raw: string) {
  const match = /"answer"\s*:\s*("(?:[^"\\]|\\(?:u[\da-f]{4}|[^u]))*)/iu.exec(raw)
  if (!match) return ''
  try { return JSON.parse(match[1] + '"') as string }
  catch { return '' }
}
