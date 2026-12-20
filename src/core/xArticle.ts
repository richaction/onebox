import { t } from '../i18n'
import type { JSONContent } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { parseMarkdown } from './markdown'

/** One run of text with uniform formatting, as returned by `download_x_article`. */
export interface XSpan { text: string; bold: boolean; italic: boolean; strike: boolean; code: boolean; link: string | null }

export type XBlock =
  | { type: 'heading'; level: number; spans: XSpan[] }
  | { type: 'paragraph' | 'quote'; spans: XSpan[] }
  | { type: 'listItem'; ordered: boolean; depth: number; spans: XSpan[] }
  | { type: 'code' | 'markdown' | 'math'; text: string }
  | { type: 'image'; src: string; caption: string | null }
  | { type: 'divider' }
  | { type: 'embed'; url: string }

export interface XArticle {
  title: string
  author: string | null
  url: string
  published: string | null
  /** Saved `assets/…` path of the cover image. */
  cover: string | null
  blocks: XBlock[]
  /** Blocks or entities that were kept as plain text or dropped. */
  skipped: number
}

const text = (value: string, marks?: JSONContent['marks']): JSONContent[] =>
  value.split('\n').flatMap((line, i) => [
    ...(i ? [{ type: 'hardBreak' }] : []),
    ...(line ? [{ type: 'text', text: line, ...(marks?.length ? { marks } : {}) }] : []),
  ])

export function xInline(spans: readonly XSpan[]): JSONContent[] {
  return spans.flatMap(span => {
    const link = span.link ? [{ type: 'link', attrs: { href: span.link } }] : []
    // Inline code excludes every other mark in the schema.
    const marks = span.code ? [{ type: 'code' }] : [
      ...(span.bold ? [{ type: 'bold' }] : []),
      ...(span.italic ? [{ type: 'italic' }] : []),
      ...(span.strike ? [{ type: 'strike' }] : []),
      ...link,
    ]
    return text(span.text, marks)
  })
}

const paragraph = (content: JSONContent[]): JSONContent =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' }
const imageParagraph = (src: string, alt: string): JSONContent =>
  ({ type: 'paragraph', content: [{ type: 'image', attrs: { src, alt } }] })

type ListBlock = Extract<XBlock, { type: 'listItem' }>

/** Nests consecutive list items by depth; a type change at one depth starts a new list. */
function lists(items: readonly ListBlock[]): JSONContent[] {
  const roots: JSONContent[] = []
  const listOf = (item: ListBlock): JSONContent => ({ type: item.ordered ? 'orderedList' : 'bulletList', content: [] })
  let stack: { depth: number; list: JSONContent }[] = []
  for (const item of items) {
    const top = stack.at(-1)
    // Depth may grow by at most one level below an existing item.
    const depth = top ? Math.min(item.depth, top.depth + 1) : 0
    while (stack.length && stack.at(-1)!.depth > depth) stack.pop()
    const current = stack.at(-1)
    const kind = item.ordered ? 'orderedList' : 'bulletList'
    if (!current || depth > current.depth || current.list.type !== kind) {
      const list = listOf(item)
      const replaces = current && depth === current.depth
      if (replaces) stack.pop()
      const parent = stack.at(-1)
      if (parent) parent.list.content!.at(-1)!.content!.push(list)
      else { roots.push(list); stack = [] }
      stack.push({ depth: parent ? depth : 0, list })
    }
    stack.at(-1)!.list.content!.push({ type: 'listItem', attrs: { checked: null }, content: [paragraph(xInline(item.spans))] })
  }
  return roots
}

/**
 * Converts a downloaded article to editor blocks. The title is an H1 in an empty
 * document and an H2 otherwise; article subheadings sit below it.
 */
export function xArticleContent(article: XArticle, schema: Schema, emptyDocument: boolean): JSONContent[] {
  const base = emptyDocument ? 1 : 2
  const out: JSONContent[] = []
  if (article.title) out.push({ type: 'heading', attrs: { level: base }, content: text(article.title) })
  const source: JSONContent[] = [{ type: 'text', text: t('Source · ') }]
  source.push(...text(article.author ? '@' + article.author : t('Original post on X'), [{ type: 'link', attrs: { href: article.url } }]))
  if (article.published) source.push({ type: 'text', text: ' · ' + article.published })
  out.push(paragraph(source))
  if (article.cover) out.push(imageParagraph(article.cover, article.title))
  const blocks = article.blocks
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    switch (block.type) {
      case 'heading':
        out.push({ type: 'heading', attrs: { level: Math.min(base + block.level, 6) }, content: xInline(block.spans) })
        break
      case 'paragraph':
        out.push(paragraph(xInline(block.spans)))
        break
      case 'quote':
        out.push({ type: 'blockquote', content: [paragraph(xInline(block.spans))] })
        break
      case 'listItem': {
        let end = i
        while (blocks[end + 1]?.type === 'listItem') end++
        out.push(...lists(blocks.slice(i, end + 1) as ListBlock[]))
        i = end
        break
      }
      case 'code':
        out.push({ type: 'codeBlock', attrs: { language: null }, ...(block.text ? { content: [{ type: 'text', text: block.text }] } : {}) })
        break
      case 'markdown':
        out.push(...(parseMarkdown(block.text, schema).toJSON().content ?? []))
        break
      case 'math':
        out.push(...(parseMarkdown('$$\n' + block.text + '\n$$', schema).toJSON().content ?? []))
        break
      case 'image':
        out.push(imageParagraph(block.src, block.caption ?? ''))
        break
      case 'divider':
        out.push({ type: 'horizontalRule' })
        break
      case 'embed':
        out.push(paragraph(text(block.url, [{ type: 'link', attrs: { href: block.url } }])))
        break
    }
  }
  return out
}

/** Every local image the article references, for the document image budget. */
export const xArticleImages = (article: XArticle) =>
  [article.cover, ...article.blocks.map(b => b.type === 'image' ? b.src : null)].filter((v): v is string => !!v)
