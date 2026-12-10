import type { EditorState } from '@tiptap/pm/state'

const webAddress = /https?:\/\/[^\s<>"'`\])}，。；、！？（）【】《》]+/giu

/** A web address written as text, trimmed of trailing sentence punctuation. */
export function asWebAddress(text: string) {
  const value = text.trim().replace(/[.,;:!?]+$/u, '')
  if (!/^https?:\/\/\S+$/iu.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  return url.hostname ? value : undefined
}

/** The unlinked web address around a caret position, if the caret sits in one. */
export function bareUrlAt(state: EditorState, pos: number) {
  const $pos = state.doc.resolve(pos)
  const block = $pos.parent
  if (!block.isTextblock || block.type.spec.code) return
  const start = $pos.start()
  const text = block.textBetween(0, block.content.size, undefined, '￼')
  const offset = pos - start
  for (const match of text.matchAll(webAddress)) {
    const href = asWebAddress(match[0])
    if (!href) continue
    const from = start + match.index
    const to = from + href.length
    if (offset < match.index || offset > match.index + href.length) continue
    const link = state.schema.marks.link
    if (link && state.doc.rangeHasMark(from, to, link)) return
    return { from, to, href }
  }
}
