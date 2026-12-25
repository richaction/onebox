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
  const parts = splitText(raw)
  if (!parts) return
  const { revision } = decodeAiAnswer(joinText(parts.head, parts.text))
  return revision?.markdown.trim() ? revision : undefined
}

const joinText = (head: string, text: string) => head + ',"text":' + JSON.stringify(text) + '}}'

/** Separates an unfinished answer into the fields before the text, and the text so far. */
function splitText(raw: string) {
  // Quotes inside of a string are escaped, so this is the field itself.
  const field = /[,{]\s*"text"\s*:\s*(?=")/u.exec(raw)
  if (!field) return
  const text = /^"(?:[^"\\]|\\(?:u[\da-f]{4}|[^u]))*/iu.exec(raw.slice(field.index + field[0].length))
  try { return { head: raw.slice(0, field.index), text: JSON.parse(text![0] + '"') as string } }
  catch { return }
}

/** What is kept of an answer whose connection broke: the fields before the text, and the text up to a clean end. */
export interface AiKept { head: string; text: string }

/** Undefined when so little was written that starting again costs no more than going on. */
export function keepAiAnswer(raw: string): AiKept | undefined {
  const parts = splitText(raw)
  if (!parts || !partialAiRevision(raw)) return
  const { head, text } = parts
  // The last line may stop inside a word, a link or a table row. Drop it, or its last sentence when it is long.
  const line = text.lastIndexOf('\n') + 1
  const sentence = Math.max(...['。', '！', '？', '. ', '! ', '? '].map(end => text.lastIndexOf(end) + end.length * +text.includes(end)))
  const kept = text.slice(0, text.length - line > 200 ? Math.max(line, sentence) : line)
  return kept.trim().length >= 400 ? { head, text: kept } : undefined
}

/** The whole answer so far, made of what was kept and the raw answer that goes on from there. */
export function continueAiAnswer(kept: AiKept, raw: string) {
  let rest = splitText(raw)?.text ?? ''
  // It began again after all.
  if (rest.trimStart().startsWith(kept.text.trimStart().slice(0, 80))) return joinText(kept.head, rest)
  // It repeats the last words before going on.
  for (let size = Math.min(rest.length, kept.text.length, 600); size >= 8; size--) {
    if (kept.text.endsWith(rest.slice(0, size))) { rest = rest.slice(size); break }
  }
  if (kept.text.endsWith('\n')) rest = rest.replace(/^\n+/u, '')
  return joinText(kept.head, kept.text + rest)
}

export function partialAiAnswer(raw: string) {
  const match = /"answer"\s*:\s*("(?:[^"\\]|\\(?:u[\da-f]{4}|[^u]))*)/iu.exec(raw)
  if (!match) return ''
  try { return JSON.parse(match[1] + '"') as string }
  catch { return '' }
}
