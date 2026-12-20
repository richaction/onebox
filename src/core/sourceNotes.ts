import type { JSONContent } from '@tiptap/core'
import { schema } from './schema'
import { serializeDocument } from './serializeDocument'
import type { SearchItem } from '../io/siteSearch'
import { invoke } from '../io/invoke'

// Construct document nodes instead of treating scraped content as Markdown or HTML.
export function sourceBlocks(items: SearchItem[]): JSONContent[] {
  return items.flatMap(item => [
    { type: 'paragraph', content: [
      { type: 'text', text: item.title, marks: [{ type: 'link', attrs: { href: item.href } }] },
    ] },
    ...item.excerpt.split(/\n+/).filter(line => line.trim()).map(text => ({
      type: 'paragraph', content: [{ type: 'text', text }],
    })),
  ])
}

export async function appendSourceNotes(items: SearchItem[], root?: string, now = new Date()) {
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  const topics = new Map<string, SearchItem[]>()
  for (const item of items) {
    const group = topics.get(item.keyword) ?? []
    group.push(item)
    topics.set(item.keyword, group)
  }
  const paths: string[] = []
  for (const [keyword, group] of topics) {
    const content = await serializeDocument(schema.nodeFromJSON({ type: 'doc', content: sourceBlocks(group) }))
    paths.push(await invoke<string>('append_source_note', { root, date, keyword, content }))
  }
  return paths
}
