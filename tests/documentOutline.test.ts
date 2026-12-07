import { expect, it } from 'vitest'
import { summarizeDocument } from '../src/core/documentOutline'
import { parseMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'

it('counts mixed language text across marks and leaves Markdown syntax out', () => {
  const doc = parseMarkdown("# 标题 Onebox\n\n你**好**，One**box** 2026！[官网](https://example.com)", schema)
  expect(summarizeDocument(doc)).toEqual({ words: 9, headings: [{ title: '标题 Onebox', level: 1, pos: 0 }] })
})

it('locates repeated and nested headings in a virtualized document', () => {
  const blocks = parseMarkdown('# 同名\n\n> ## 同名\n\n```md\n# example\n```', schema)
  const group = schema.nodes.viewportGroup.create(null, blocks.content)
  const before = schema.nodes.paragraph.create(null, schema.text('intro'))
  const doc = schema.topNodeType.create(null, [before, group])
  const { headings } = summarizeDocument(doc)
  expect(headings.map(h => h.level)).toEqual([1, 2])
  for (const { pos } of headings) expect(doc.nodeAt(pos)?.type.name).toBe('heading')
  expect(headings[0].pos).toBe(before.nodeSize + 1)
  expect(summarizeDocument(schema.topNodeType.createAndFill()!)).toEqual({ words: 0, headings: [] })
})
