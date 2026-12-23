import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { visibilityKey } from '../src/core/viewport/visibility'
import { reportVideoShape, rowSizes } from '../src/core/videoRows'

let handle: EditorHandle | undefined
let mount: HTMLElement | undefined
afterEach(() => { handle?.destroy(); mount?.remove(); handle = mount = undefined; vi.restoreAllMocks() })

const clip = (name: string, options = '') => `[![](${name}.png)](${name}.mp4 "onebox-video${options}")`
const onUpdate = vi.fn()

function open(blocks: string[]) {
  mount = document.body.appendChild(document.createElement('div'))
  handle = createEditor({ element: mount, scrollRoot: mount, onUpdate, resolveVideo: async href => href, markdown: blocks.join('\n\n') })
  const { view } = handle.editor
  const visible = new Set<number>()
  view.state.doc.forEach((_node, pos) => visible.add(pos))
  view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
  return view
}
const shape = async (ratios: Record<string, number>) => {
  for (const [name, ratio] of Object.entries(ratios)) reportVideoShape(handle!.editor.view, name + '.mp4', ratio)
  await Promise.resolve()
}
/** Row membership of each top-level block: 0 for a block on its own line. */
const layout = () => [...mount!.querySelectorAll<HTMLElement>('.onebox-block')].map(block =>
  block.classList.contains('video-row-item') ? Number(block.style.getPropertyValue('--row-count')) : 0)

it('shares portrait videos out evenly', () => {
  expect([2, 3, 4, 5, 6, 7].map(rowSizes)).toEqual([[2], [3], [2, 2], [3, 2], [3, 3], [3, 2, 2]])
})

it('puts only consecutive portrait videos side by side, without touching the file', async () => {
  const source = [clip('a'), clip('b'), '文字', clip('c'), clip('wide'), clip('d'), clip('e'), clip('f')]
  open(source)
  onUpdate.mockClear()
  expect(layout()).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
  await shape({ a: 9 / 16, b: 3 / 4, c: 9 / 16, wide: 16 / 9, d: 9 / 16, e: 9 / 16, f: 9 / 16 })
  expect(layout()).toEqual([2, 2, 0, 0, 0, 3, 3, 3])
  expect(mount!.querySelectorAll('.video-row-start')).toHaveLength(2)
  expect(mount!.querySelectorAll('.video-row-end')).toHaveLength(2)
  expect(handle!.toMarkdown().trim()).toBe(source.join('\n\n'))
  expect(onUpdate).not.toHaveBeenCalled()
})

it('follows edits, and leaves a video with a chosen width on its own line', async () => {
  const view = open([clip('a'), clip('b'), clip('c'), clip('sized', ' width=60')])
  await shape({ a: 0.5625, b: 0.5625, c: 0.5625, sized: 0.5625 })
  expect(layout()).toEqual([3, 3, 3, 0])
  const first = view.state.doc.child(0).nodeSize
  view.dispatch(view.state.tr.delete(0, first))
  expect(layout()).toEqual([2, 2, 0])
  view.dispatch(view.state.tr.insert(first, view.state.schema.nodes.paragraph.create(null, view.state.schema.text('隔开'))))
  expect(layout()).toEqual([0, 0, 0, 0])
})

it('waits for an input method to finish before moving videos', async () => {
  const view = open([clip('a'), clip('b')])
  const composing = vi.spyOn(view, 'composing', 'get').mockReturnValue(true)
  await shape({ a: 0.5625, b: 0.5625 })
  expect(layout()).toEqual([0, 0])
  composing.mockReturnValue(false)
  view.dom.dispatchEvent(new Event('compositionend'))
  await vi.waitFor(() => expect(layout()).toEqual([2, 2]))
})
