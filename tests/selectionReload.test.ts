import { Selection } from '@tiptap/pm/state'
import { expect, it, vi } from 'vitest'
import { parseMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'

it('preserves list and block selections when Onebox modules reload around ProseMirror', async () => {
  const lists = await import('../src/core/listSelection')
  const blocks = await import('../src/core/blockSelection')
  const doc = parseMarkdown('- One\n- Two\n\nThree', schema)
  const list = doc.firstChild!
  const rows = lists.ListRowsSelection.between(doc.resolve(1), doc.resolve(1 + list.firstChild!.nodeSize))!
  const range = blocks.BlockRangeSelection.between(doc.resolve(0), doc.resolve(list.nodeSize))!
  expect(rows.toJSON().type).toBe('oneboxListRows')
  expect(range.toJSON().type).toBe('oneboxBlockRange')

  vi.resetModules()
  const { ListRowsSelection } = await import('../src/core/listSelection')
  const { BlockRangeSelection, isBlockSelection } = await import('../src/core/blockSelection')
  for (const [selection, type] of [[rows, ListRowsSelection], [range, BlockRangeSelection]] as const) {
    expect(selection).toBeInstanceOf(type)
    expect(isBlockSelection(selection)).toBe(true)
    const restored = Selection.fromJSON(doc, selection.toJSON())
    expect(restored).toBeInstanceOf(type)
    expect(restored.eq(selection)).toBe(true)
  }
})
