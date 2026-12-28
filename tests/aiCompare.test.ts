import { afterAll, expect, it } from 'vitest'
import { Slice } from '@tiptap/pm/model'
import { comparePassage } from '../src/core/aiCompare'
import { createEditor } from '../src/core/editor'
import { parseMarkdown } from '../src/core/markdown'

const page = document.body.appendChild(document.createElement('div'))
const handle = createEditor({ element: page, scrollRoot: page, markdown: '', onUpdate() {} })
afterAll(() => { handle.destroy(); page.remove() })

function compare(before: string, after: string) {
  const [old, now] = [before, after].map(text => parseMarkdown(text, handle.editor.schema))
  const { marks, ...rest } = comparePassage(new Slice(old.content, 0, 0), new Slice(now.content, 0, 0), false)
  return { ...rest, marks: marks.map(mark => mark.kind === 'removed' ? '-' + mark.nodes.map(node => node.textContent).join('')
    : (mark.kind === 'block' ? '#' : '+') + now.textBetween(mark.from, mark.to, '|')) }
}

it('marks the words that changed, not single letters or the whole paragraph', () => {
  const { marks, places, added, removed } = compare('The download speed is very fast today.', 'The download speed is quite slow today.')
  expect(marks).toEqual(['-very fast', '+quite slow'])
  expect([places.length, added, removed]).toEqual([1, 9, 8])
})

it('shows rewritten text as old and new blocks, and leaves the rest alone', () => {
  expect(compare('# Title\n\nSame here.\n\nOld closing words.', '# Title\n\nSame here.\n\nEntirely different ending, all new.\n\nMore.').marks)
    .toEqual(['-Old closing words.', '#Entirely different ending, all new.', '#More.'])
  expect(compare('One.\n\nGone.\n\nTwo.', 'One.\n\nTwo.').marks).toEqual(['-Gone.'])
  expect(compare('Same.', 'Same.').marks).toEqual([])
})

it('compares lists item by item', () => {
  expect(compare('- upload is stable\n- two terabytes free\n- no team plan', '- upload is stable\n- two terabytes free, then paid\n- links play directly').marks)
    .toEqual(['+, then paid', '-no team plan', '+links play directly'])
})

it('does not repeat words whose format or kind alone changed', () => {
  expect(compare('A plain word here.', 'A **plain** word here.').marks).toEqual(['+plain'])
  expect(compare('## Heading', '### Heading').marks).toEqual(['#Heading'])
  expect(compare('', 'New text.').marks).toEqual(['#New text.'])
})
