import type { Node } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { t } from '../i18n'

/** In percent. Below it a column cannot hold a word. */
export const narrowestColumn = 6

/**
 * The widths of the columns in percent, or null when they follow their content. The file keeps them as the
 * lengths of the dashes below the header: a hundred in all. Other editors show the same table.
 */
export function columnWidths(value: unknown, columns: number): number[] | null {
  return Array.isArray(value) && value.length === columns && columns > 1 && value.every(width => Number.isInteger(width) && width >= 3)
    && value.reduce((sum: number, width: number) => sum + width, 0) === 100 ? value : null
}
export const tableWidths = (table: Node) => columnWidths(table.attrs.columnWidths, table.firstChild?.childCount ?? 0)

/** Reads the widths of a table that is HTML. */
export function htmlWidths(table: Element) {
  const widths = (table.getAttribute('data-column-widths') ?? '').split(',').map(Number)
  return columnWidths(widths, widths.length)
}

/** Reads the widths from the line below the header. */
export function delimiterWidths(line: string) {
  const cells = line.replace(/^[\s>]*\|?/u, '').replace(/\|?\s*$/u, '').split('|')
  return columnWidths(cells.map(cell => cell.replace(/[^-]/gu, '').length), cells.length)
}

/** Whole percents that add up to a hundred. */
export function wholePercents(sizes: number[]) {
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const exact = sizes.map(size => size / total * 100)
  const whole = exact.map(Math.floor)
  const order = exact.map((size, index) => ({ index, rest: size - whole[index] })).sort((a, b) => b.rest - a.rest)
  const missing = 100 - whole.reduce((sum, size) => sum + size, 0)
  for (const { index } of order.slice(0, missing)) whole[index]++
  return whole
}

/** Moves the line after column `index` by `delta`, in the unit of `sizes`. Only the two columns beside it change. */
export function moveColumnLine(sizes: number[], index: number, delta: number) {
  const least = sizes.reduce((sum, size) => sum + size, 0) * narrowestColumn / 100
  const both = sizes[index] + sizes[index + 1]
  const left = Math.max(Math.min(least, both / 2), Math.min(both - Math.min(least, both / 2), sizes[index] + delta))
  return sizes.map((size, column) => column === index ? left : column === index + 1 ? both - left : size)
}

export function showColumnWidths(table: HTMLTableElement, widths: number[] | null) {
  table.querySelector(':scope > colgroup')?.remove()
  table.toggleAttribute('data-column-widths', !!widths)
  if (!widths) return
  const group = table.ownerDocument.createElement('colgroup')
  for (const width of widths) {
    const column = table.ownerDocument.createElement('col')
    column.style.width = `${width}%`
    group.append(column)
  }
  table.prepend(group)
}

/** Lines between the columns that can be dragged. A double click lets the columns follow their content again. */
export function tableColumnLines(node: Node, table: HTMLTableElement, scroller: HTMLElement, view: EditorView, getPos: () => number | undefined) {
  const document = table.ownerDocument
  const window = document.defaultView!
  const columns = node.firstChild?.childCount ?? 0
  const cells = () => Array.from(table.rows[0]?.cells ?? [])
  const commit = (widths: number[] | null) => {
    const pos = getPos()
    const current = pos === undefined ? undefined : view.state.doc.nodeAt(pos)
    if (!view.editable || pos === undefined || current?.type !== node.type || current.firstChild?.childCount !== columns) return
    if (JSON.stringify(tableWidths(current)) === JSON.stringify(widths)) { showColumnWidths(table, widths); return }
    view.dispatch(view.state.tr.setNodeAttribute(pos, 'columnWidths', widths))
  }
  let stop: (() => void) | undefined
  const lines = Array.from({ length: Math.max(0, columns - 1) }, (_, index) => {
    const line = document.createElement('div')
    line.className = 'table-column-line'
    line.contentEditable = 'false'
    line.dataset.pointerDragHandle = ''
    line.title = t('Drag to change the column width, double-click to reset')
    const begin = (press: MouseEvent) => {
      if (press.button !== 0 || press.defaultPrevented || stop || !view.editable || view.composing) return
      press.preventDefault()
      press.stopPropagation()
      const sizes = cells().map(cell => cell.getBoundingClientRect().width)
      if (sizes.length !== columns || sizes.some(size => !size)) return
      const direction = window.getComputedStyle(table).direction === 'rtl' ? -1 : 1
      const pointer = press instanceof PointerEvent ? press.pointerId : undefined
      const listeners = new AbortController()
      const listen = { capture: true, signal: listeners.signal }
      let next: number[] | undefined
      const finish = () => {
        listeners.abort()
        stop = undefined
        line.removeAttribute('data-dragging')
      }
      stop = () => { finish(); showColumnWidths(table, tableWidths(node)) }
      const mine = (event: MouseEvent) => event.timeStamp >= press.timeStamp && (!(event instanceof PointerEvent) || pointer === undefined || event.pointerId === pointer)
      const move = (event: MouseEvent) => {
        if (!mine(event)) return
        event.preventDefault()
        const delta = (event.clientX - press.clientX) * direction
        if (!next && Math.abs(delta) < 2) return
        next = moveColumnLine(sizes, index, delta)
        const total = next.reduce((sum, size) => sum + size, 0)
        showColumnWidths(table, next.map(size => size / total * 100))
        place()
      }
      const end = (event: MouseEvent) => {
        if (event.button !== 0 || !mine(event)) return
        move(event)
        finish()
        if (next) commit(wholePercents(next))
      }
      line.dataset.dragging = ''
      for (const type of ['pointermove', 'mousemove'] as const) window.addEventListener(type, move, listen)
      for (const type of ['pointerup', 'mouseup'] as const) window.addEventListener(type, end, listen)
      window.addEventListener('pointercancel', event => { if (mine(event)) stop?.() }, listen)
      window.addEventListener('blur', event => { if (event.target === window) stop?.() }, listen)
      window.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); stop?.() } }, listen)
    }
    // WebKit can report a trackpad press as a mouse press alone.
    line.addEventListener('pointerdown', begin)
    line.addEventListener('mousedown', event => { event.preventDefault(); begin(event) })
    line.addEventListener('dblclick', event => { event.preventDefault(); commit(null) })
    scroller.append(line)
    return line
  })
  function place() {
    const start = scroller.getBoundingClientRect().left - scroller.scrollLeft + scroller.clientLeft
    const edges = cells().map(cell => cell.getBoundingClientRect())
    const rtl = lines.length > 0 && window.getComputedStyle(table).direction === 'rtl'
    lines.forEach((line, index) => {
      const cell = edges[index]
      if (!cell) return
      line.style.left = `${(rtl ? cell.left : cell.right) - start}px`
      line.style.height = `${table.offsetHeight}px`
    })
  }
  table.style.setProperty('--table-columns', String(columns))
  showColumnWidths(table, tableWidths(node))
  return { place, owns: (target: EventTarget | null) => target instanceof Element && lines.some(line => line === target), destroy: () => stop?.() }
}
