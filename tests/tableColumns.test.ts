import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { serializeMarkdown } from '../src/core/markdown'
import { moveColumnLine, tableWidths, wholePercents } from '../src/core/tableColumns'
import { prepareExport } from '../src/export/document'

let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks() })
const dashes = (count: number) => '-'.repeat(count)
function open(markdown: string): EditorHandle & { page: HTMLElement } {
  const page = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: page, scrollRoot: page, markdown, onUpdate() {} })
  cleanup = () => { handle.destroy(); page.remove() }
  return Object.assign(handle, { page })
}
const table = (line: string) => `| 版本 | 每月 | 功能 |\n${line}\n| Pro | 6 | Git |`

it('keeps the widths in the dashes below the header, and plain tables as they were', async () => {
  const sized = table(`| ${dashes(25)} | ${dashes(15)}: | :${dashes(60)}: |`)
  const handle = open(sized)
  expect(tableWidths(handle.editor.state.doc.firstChild!)).toEqual([25, 15, 60])
  expect(handle.toMarkdown().trim()).toBe(sized)
  expect([...handle.page.querySelectorAll<HTMLElement>('col')].map(column => column.style.width)).toEqual(['25%', '15%', '60%'])
  const { body } = await prepareExport(handle.editor.state.doc, '', async () => new Blob())
  expect(body.querySelectorAll('col')).toHaveLength(3)
  cleanup()
  // Lined up by hand, or by another editor.
  for (const line of ['| --- | ---: | :---: |', '| ------ | -------: | :-----: |']) {
    const plain = open(table(line))
    expect(tableWidths(plain.editor.state.doc.firstChild!)).toBeNull()
    expect(plain.page.querySelector('col')).toBeNull()
    expect(plain.toMarkdown().trim()).toBe(table('| --- | ---: | :---: |'))
    cleanup()
  }
})

it('moves one line between two columns, never so far that one disappears', () => {
  expect(moveColumnLine([100, 100, 200], 0, 40)).toEqual([140, 60, 200])
  expect(moveColumnLine([100, 100, 200], 1, 500)).toEqual([100, 276, 24])
  expect(moveColumnLine([100, 100, 200], 0, -500)).toEqual([24, 176, 200])
  expect(wholePercents([1, 1, 1])).toEqual([34, 33, 33])
  expect(wholePercents([140, 60, 200]).reduce((sum, width) => sum + width)).toBe(100)
})

it('changes the widths by dragging, as one step to undo, and resets them with a double click', () => {
  const handle = open(table('| --- | ---: | --- |'))
  const { page, editor } = handle
  const widths = [100, 100, 200]
  vi.spyOn(HTMLTableCellElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLTableCellElement) {
    return new DOMRect(widths.slice(0, this.cellIndex).reduce((sum, width) => sum + width, 0), 0, widths[this.cellIndex], 30)
  })
  const lines = () => [...page.querySelectorAll<HTMLElement>('.table-column-line')]
  expect(lines()).toHaveLength(2)
  const send = (target: EventTarget, type: string, clientX: number) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
    pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX }))
  const drag = (line: number, by: number) => { send(lines()[line], 'pointerdown', 100); send(window, 'pointermove', 100 + by / 2); send(window, 'pointermove', 100 + by); send(window, 'pointerup', 100 + by) }
  const now = () => tableWidths(editor.state.doc.firstChild!)
  drag(0, 40)
  expect(now()).toEqual([35, 15, 50])
  expect(serializeMarkdown(editor.state.doc)).toContain(`| ${dashes(35)} | ${dashes(15)}: | ${dashes(50)} |`)
  editor.commands.undo()
  expect(now()).toBeNull()
  drag(1, 1)
  expect(now()).toBeNull()
  drag(1, 40)
  expect(now()).toEqual([25, 35, 40])
  lines()[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  expect(now()).toBeNull()
  // Escape gives the drag up.
  send(lines()[0], 'pointerdown', 100)
  send(window, 'pointermove', 150)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  send(window, 'pointerup', 150)
  expect(now()).toBeNull()
  expect(page.querySelector('col')).toBeNull()
  editor.setEditable(false)
  drag(0, 40)
  expect(now()).toBeNull()
})
