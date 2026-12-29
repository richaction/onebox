import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { TextSelection } from '@tiptap/pm/state'
import { listCommands } from '../src/core/blockCommands'
import { enableButtonClickTolerance } from '../src/core/buttonClickTolerance'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { ListRowsSelection } from '../src/core/listSelection'
import EditorShell from '../src/ui/EditorShell'
import { afterUiEvent } from './uiEvents'

let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks() })
const commands = { bullet: listCommands[0], ordered: listCommands[1], task: listCommands[2] }

/** The editor writes `*` and leaves lines empty between items, which is not what this is about. */
const tidy = (text: string) => text.trim().replace(/\n{2,}/g, '\n').replace(/^(\s*)\* /gm, '$1- ')

function open(markdown: string) {
  const root = document.body.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({ element: root, scrollRoot: root, markdown, onUpdate() {} })
  cleanup = () => { handle.destroy(); root.remove() }
  const { editor } = handle
  const find = (text: string) => { let at = -1; editor.state.doc.descendants((node, pos) => { if (at < 0 && node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text) }); return at }
  return {
    editor,
    select: (from: string, to = from) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(from) + 1, find(to) + 1))),
    find,
    run: (kind: keyof typeof commands) => { expect(commands[kind].run(editor.chain()).run()).toBe(true); return tidy(handle.toMarkdown()) },
  }
}

const lists = { bullet: '- one\n- two\n- three', ordered: '1. one\n2. two\n3. three', task: '- [ ] one\n- [ ] two\n- [ ] three' }
it.each((['bullet', 'ordered', 'task'] as const).flatMap(from => (['bullet', 'ordered', 'task'] as const).filter(to => to !== from).map(to => [from, to] as const)))(
  'turns a %s list into a %s list, wherever it was clicked', (from, to) => {
    const { editor, select, run } = open(lists[from])
    select('two')
    expect(run(to)).toBe(lists[to])
    // The caret stays in its item, and one step takes it back.
    expect(editor.state.selection.$from.parent.textContent).toBe('two')
    editor.commands.undo()
    expect(run(from === 'task' ? 'ordered' : 'task')).toBe(lists[from === 'task' ? 'ordered' : 'task'])
  })

it('keeps what is ticked while a list becomes tasks, and drops it when it becomes numbers', () => {
  const { select, run } = open('- [x] done\n- [ ] open\n- plain')
  select('plain')
  expect(run('task')).toBe('- [x] done\n- [ ] open\n- [ ] plain')
  expect(run('ordered')).toBe('1. done\n2. open\n3. plain')
})

it('leaves the lists around and inside alone', () => {
  const { select, run } = open('- [ ] outer\n  - [x] inner\n    - deep\n- [ ] last')
  select('inner')
  expect(run('ordered')).toBe('- [ ] outer\n  1. inner\n     - deep\n- [ ] last')
  select('outer')
  expect(run('bullet')).toBe('- outer\n  1. inner\n     - deep\n- last')
})

it('makes a list of text, and text of a list of the same kind', () => {
  for (const kind of ['bullet', 'ordered', 'task'] as const) {
    const { select, run } = open('one\n\ntwo\n\nthree')
    select('one', 'three')
    expect(run(kind)).toBe(lists[kind])
    select('one', 'three')
    expect(run(kind)).toBe('one\ntwo\nthree')
    cleanup()
  }
  cleanup = () => {}
})

it('works with selected rows, and joins a list of the same kind next to it', () => {
  const { editor, find, select, run } = open(lists.task)
  const row = (text: string) => { const $pos = editor.state.doc.resolve(find(text)); return editor.state.doc.resolve($pos.before(2)) }
  editor.view.dispatch(editor.state.tr.setSelection(ListRowsSelection.between(row('one'), row('two'))!))
  expect(run('ordered')).toBe('1. one\n2. two\n- [ ] three')
  cleanup()
  const next = open('1. one\n2. two\n\n- [ ] three\n- [ ] four')
  next.select('three')
  expect(next.run('ordered')).toBe('1. one\n2. two\n3. three\n4. four')
  void select
})

it('changes only the selected items, and leaves those before and after as they are', () => {
  const five = (mark: (i: number) => string) => ['a', 'b', 'c', 'd', 'e'].map((name, i) => mark(i) + ' item ' + name).join('\n')
  let list = open(five(() => '- [x]'))
  list.select('m b', 'm d')
  expect(list.run('ordered')).toBe('- [x] item a\n1. item b\n2. item c\n3. item d\n- [x] item e')
  // The same items are still selected. Another kind joins them with their neighbours again.
  expect(list.run('task')).toBe('- [x] item a\n- [ ] item b\n- [ ] item c\n- [ ] item d\n- [x] item e')
  expect(list.editor.state.doc.childCount).toBe(1)
  cleanup()
  // Numbers behind go on as they were.
  list = open(five(i => i + 1 + '.'))
  list.select('m b', 'm c')
  expect(list.run('bullet')).toBe('1. item a\n- item b\n- item c\n4. item d\n5. item e')
  cleanup()
  // Bullets and tasks stay one list. A word selected in one item means this item.
  list = open(five(() => '-'))
  const at = list.find('item c')
  list.editor.view.dispatch(list.editor.state.tr.setSelection(TextSelection.create(list.editor.state.doc, at, at + 4)))
  expect(list.run('task')).toBe('- item a\n- item b\n- [ ] item c\n- item d\n- item e')
  expect(list.editor.state.doc.childCount).toBe(1)
  // A drag that ends before the first letter of the next item does not mean that one.
  list.editor.view.dispatch(list.editor.state.tr.setSelection(TextSelection.create(list.editor.state.doc, list.find('item a'), list.find('item b'))))
  expect(list.run('ordered')).toBe('1. item a\n- item b\n- [ ] item c\n- item d\n- item e')
})

it('is what the context menu of a task list does', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, { markdown: lists.task, onReady: value => { handle = value }, onUpdate() {} }), host)
  cleanup = () => { dispose(); host.remove() }
  const { view } = handle.editor
  const text = view.dom.querySelectorAll('li p')[1]
  vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: view.posAtDOM(text, 0) + 1, inside: 0, affinity: 0 })
  afterUiEvent(() => text.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })))
  const item = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-item')].find(button => button.textContent?.includes('有序列表'))!
  afterUiEvent(() => item.click())
  expect(tidy(handle.toMarkdown())).toBe(lists.ordered)
  expect(view.dom.querySelectorAll('ol > li:not([data-checked])')).toHaveLength(3)
  expect(view.dom.querySelector('.task-toggle')).toBeNull()
})

it.each(['有序列表', '任务列表', '无序列表'])('runs %s from the menu when a trackpad tap arrives in reverse', label => {
  const host = document.body.appendChild(document.createElement('div'))
  const disable = enableButtonClickTolerance(document)
  let handle!: EditorHandle
  const markdown = label === '有序列表' ? '- one\n- two\n- three\n\ntext' : '1. one\n2. two\n3. three\n\ntext'
  const dispose = render(() => createComponent(EditorShell, { markdown, onReady: value => { handle = value }, onUpdate() {} }), host)
  cleanup = () => { dispose(); disable(); host.remove() }
  const { view } = handle.editor
  const text = view.dom.querySelectorAll('li p')[1]
  const at = view.posAtDOM(text, 0)
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at + 1, at + 3)))
  vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: at + 2, inside: 0, affinity: 0 })
  afterUiEvent(() => text.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })))
  const item = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-item')].find(button => button.textContent?.includes(label))!
  // Recorded in the app: release, a click on the body, and only then the press, on whatever is there by now.
  const time = performance.now()
  const send = (target: Element, type: string, timeStamp: number) => {
    const options = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 0, detail: 1, clientX: 587, clientY: 382 }
    const event = type.startsWith('pointer') ? new PointerEvent(type, { ...options, pointerType: 'mouse', pointerId: 1, isPrimary: true }) : new MouseEvent(type, options)
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    afterUiEvent(() => target.dispatchEvent(event))
  }
  send(item, 'pointerup', time + 1)
  send(document.body, 'click', time + 1)
  expect(item.isConnected).toBe(true)
  send(item, 'pointerdown', time)
  expect(item.isConnected).toBe(false)
  expect(tidy(handle.toMarkdown())).toBe({
    有序列表: '- one\n1. two\n- three\ntext', 任务列表: '1. one\n- [ ] two\n3. three\ntext', 无序列表: '1. one\n- two\n3. three\ntext',
  }[label]!)
})
