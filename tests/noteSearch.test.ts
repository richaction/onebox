import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { excerpt, findTerms, locate, markTerms, parseNoteQuery, placeOf } from '../src/core/noteSearch'
import { knowledge, type FoundNote } from '../src/io/knowledge'
import WorkspaceSearch from '../src/ui/WorkspaceSearch'
import { afterUiEvent } from './uiEvents'

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

const word = (text: string, exact = false) => ({ text, exact })

it('reads terms, phrases and filters, and ignores filters still being typed', () => {
  expect(parseNoteQuery('定价 “two words” folder:项目 after:2026-12-01 before：2026-12')).toEqual({
    terms: [word('定价'), word('two words', true)], path: ['项目'],
    after: new Date(2026, 11, 1).getTime(), before: new Date(2027, 0, 1).getTime(),
  })
  expect(parseNoteQuery('before:2026-12-31').before).toBe(new Date(2027, 0, 1).getTime())
  expect(parseNoteQuery('folder:"my notes" x')).toEqual({ terms: [word('x')], path: ['my notes'] })
  expect(parseNoteQuery('folder: after:20 - "open')).toMatchObject({ terms: [word('open')], path: [] })
})

it('marks what the index matched', () => {
  expect(findTerms('bookmark Markdown mark', [word('mark')]).map(part => part.from)).toEqual([9, 18])
  expect(findTerms('Markdown mark', [word('mark', true)]).map(part => part.from)).toEqual([9])
  expect(markTerms('产品定价策略', [word('定价'), word('价策')])).toEqual([
    { text: '产品', hit: false }, { text: '定价', hit: true }, { text: '策略', hit: false }])
  expect(excerpt('前'.repeat(200) + '定价' + '后'.repeat(200), [word('定价')])).toMatch(/^…前{20}定价后+…$/u)
})

it('locates a match below the right one of several equal headings', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const heading = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Same' }] }
  const line = (...texts: string[]) => ({ type: 'paragraph', content: texts.map((text, index) => ({ type: 'text', text, ...index % 2 ? { marks: [{ type: 'bold' }] } : {} })) })
  const handle = createEditor({ element: host.appendChild(document.createElement('div')), scrollRoot: host, markdown: '', onUpdate: () => {} })
  try {
    handle.loadBlocks([line('定价 here'), heading, line('定价 here'), heading, line('other'), line('see ', '定价', ' here')])
    const { doc } = handle.editor.state
    const at = (place: Parameters<typeof locate>[1]) => locate(doc, place)
    const pos = at(placeOf({ heading: 'Same', nth: 1, text: 'other\nsee 定价 here' }, [word('定价')]))
    expect(doc.textBetween(pos, pos + 7)).toBe('定价 here')
    expect(doc.resolve(pos).index(0)).toBe(5)
    expect(doc.nodeAt(at(placeOf({ heading: 'Same', nth: 1, text: '' }, [word('same')])))?.type.name).toBe('heading')
    expect(at({ heading: 'Gone', nth: 0, term: 'x', context: 'nowhere' })).toBe(0)
  } finally { handle.editor.destroy() }
})

const note = (name: string, hits: FoundNote['hits'] = []): FoundNote =>
  ({ path: '/w/notes/work/' + name, root: '/w/notes', name, modified: 0, matches: hits.length, hits })

it('searches while typing, follows the keyboard and opens the chosen place', async () => {
  const hit = { id: 1, heading: '策略', nth: 0, trail: '产品 › 策略', text: '先谈定价再谈渠道' }
  const search = vi.spyOn(knowledge, 'search').mockImplementation(async ({ terms }) => terms.length ? [note('a.md', [hit]), note('定价.md')] : [note('recent.md')])
  const scan = vi.spyOn(knowledge, 'scan').mockResolvedValue(true)
  const order: string[] = []
  const prepare = vi.fn(async () => { order.push('saved') })
  scan.mockImplementation(async () => { order.push('scanned'); return true })
  const onOpen = vi.fn()
  const close = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(WorkspaceSearch, { folder: '/w/notes/work', prepare, onOpen, close }), host)
  try {
    await vi.waitFor(() => expect(host.textContent).toContain('最近修改'))
    await vi.waitFor(() => expect(order).toEqual(['saved', 'scanned']))
    const field = host.querySelector('input')!
    field.value = '定价'
    afterUiEvent(() => field.dispatchEvent(new InputEvent('input', { bubbles: true })))
    await vi.waitFor(() => expect(host.querySelectorAll('[role=option]:not(.note-search-ask)')).toHaveLength(2))
    expect(search.mock.lastCall![0]).toMatchObject({ folder: '/w/notes/work', terms: [word('定价')] })
    expect(host.querySelector('.note-search-note')?.textContent).toContain('notes / work')
    expect(host.querySelector('.note-search-preview mark')?.textContent).toBe('定价')
    const press = (key: string) => afterUiEvent(() => field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
    press('Enter')
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'a.md' }), { heading: '策略', nth: 0, term: '定价', context: '定价再谈渠道' })
    press('ArrowDown')
    press('Enter')
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ name: '定价.md' }), undefined)
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.note-search-scope')!.click())
    await vi.waitFor(() => expect(search.mock.lastCall![0].folder).toBeUndefined())
    expect(host.querySelector('.note-search-scope')).toBeNull()
  } finally { dispose() }
})
