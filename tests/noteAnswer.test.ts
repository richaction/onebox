import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isPrivate, privacyRules, setPrivate } from '../src/core/aiPrivacy'
import { findQuote, quotePlace } from '../src/core/noteQuote'
import { questionOf } from '../src/core/noteSearch'
import { moveWorkspaceMemory } from '../src/core/workspaceMemory'
import { ai } from '../src/io/ai'
import { knowledge, type FoundPassage } from '../src/io/knowledge'
import { askNotes, verify } from '../src/io/noteAnswer'
import WorkspaceSearch from '../src/ui/WorkspaceSearch'
import { afterUiEvent } from './uiEvents'

const turn = vi.fn()
vi.mock('../src/io/structuredTurn', () => ({
  preferredModel: async () => ({ model: 'm' }),
  structuredTurn: (purpose: string, text: string) => turn(purpose, JSON.parse(text)),
}))

beforeEach(() => { localStorage.clear(); turn.mockReset(); vi.spyOn(ai, 'account').mockResolvedValue({ email: 'a', plan: 'plus' }) })
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

let id = 0
const passage = (name: string, text: string, heading = ''): FoundPassage =>
  ({ path: '/w/notes/' + name, root: '/w/notes', name: name.split('/').at(-1)!, modified: 0, hit: { id: ++id, heading, nth: 0, trail: heading, text } })
const scope = { terms: [], path: [] }

it('keeps notes that look like secrets and those the user chose from the AI', () => {
  const check = (path: string) => isPrivate('/w/notes/' + path, '/w/notes')
  expect(['账号密码.md', 'work/API Keys.md', 'passwords/a.md'].map(check)).toEqual([true, true, true])
  expect(['a.md', '关键词.md', 'keyboard.md'].map(check)).toEqual([false, false, false])
  setPrivate('/w/notes/work', true)
  setPrivate('/w/notes/work/open.md', false)
  setPrivate('/w/notes/账号密码.md', false)
  expect(['work/a.md', 'work/open.md', 'work2/a.md', '账号密码.md'].map(check)).toEqual([true, false, false, false])
  // The choice follows a folder that is renamed or moved.
  moveWorkspaceMemory('/w/notes/work', '/w/notes/office')
  expect(['office/a.md', 'office/open.md', 'work/a.md'].map(check)).toEqual([true, false, false])
  expect(Object.keys(privacyRules())).toHaveLength(3)
})

it('finds quotes word for word, whatever their spacing and punctuation width', () => {
  const text = '开源协议\tApache-2.0\n当前版本 “v0.11.0”，已发布。'
  const quoted = (quote: string) => { const at = findQuote(text, quote); return at && text.slice(at.from, at.to) }
  expect(quoted('开源协议 Apache-2.0')).toBe('开源协议\tApache-2.0')
  expect(quoted('当前版本"v0.11.0",已发布')).toBe('当前版本 “v0.11.0”，已发布')
  expect(quoted('开源协议 MIT')).toBeUndefined()
  expect(quoted('开源')).toBeUndefined()
  expect(quoted('…')).toBeUndefined()
  // A document has the cells apart, so one of them leads back to it.
  expect(quotePlace({ heading: 'H', nth: 1, text }, findQuote(text, '开源协议 Apache-2.0')!)).toEqual({ heading: 'H', nth: 1, term: 'Apache-2.0', context: 'Apache-2.0' })
})

it('drops statements without a true quote and corrects a wrong passage number', () => {
  const sent = [passage('a.md', '价格是一次性买断'), passage('b.md', '发布日期未定')]
  const result = verify({ missing: '', more: [], paragraphs: [
    { text: '买断。', citations: [{ id: 2, quote: '一次性买断' }] },
    { text: '编造。', citations: [{ id: 1, quote: '每月九元订阅' }] }, { text: '没有出处。', citations: [] },
  ] }, sent)
  expect(result.dropped).toBe(2)
  expect(result.paragraphs).toMatchObject([{ text: '买断。', sources: [{ passage: sent[0], from: 3, to: 8 }] }])
})

it('sends only passages that may be sent, and searches again when they do not answer', async () => {
  const search = vi.spyOn(knowledge, 'passages')
    .mockResolvedValueOnce([passage('账号密码.md', '密码 123456'), passage('a.md', '项目代号叫北极星')])
    .mockResolvedValueOnce([passage('b.md', '北极星定于三月上线')])
  turn.mockResolvedValueOnce({ terms: ['上线', '发布', 7, 'x'.repeat(60)] })
    .mockResolvedValueOnce({ paragraphs: [], missing: '没有日期', more: ['北极星', '上线'] })
    .mockResolvedValueOnce({ paragraphs: [{ text: '三月。', citations: [{ id: 2, quote: '定于三月上线' }] }], missing: '', more: [] })
  const stages: string[] = []
  const answer = await askNotes('什么时候上线？', { ...scope, folder: '/w/notes' }, new AbortController().signal, stage => stages.push(stage))
  if (answer === 'signedOut') throw new Error('signed out')
  expect(search.mock.calls.map(([query]) => query.terms.map(term => term.text))).toEqual([['上线', '发布'], ['北极星']])
  expect(search.mock.calls[0][0].folder).toBe('/w/notes')
  expect(JSON.stringify(turn.mock.calls)).not.toContain('123456')
  expect(JSON.stringify(turn.mock.calls)).not.toContain('账号密码')
  expect(stages).toEqual(['terms', 'reading', 'again'])
  expect(answer).toMatchObject({ withheld: 1, dropped: 0, missing: '', paragraphs: [{ text: '三月。' }] })
  expect(answer.sent.map(item => item.name)).toEqual(['a.md', 'b.md'])
})

it('asks nothing when no passage matches or the user is signed out', async () => {
  vi.spyOn(knowledge, 'passages').mockResolvedValue([])
  turn.mockResolvedValue({ terms: ['火星'] })
  expect(await askNotes('火星？', scope, new AbortController().signal, () => {})).toMatchObject({ paragraphs: [], sent: [] })
  expect(turn).toHaveBeenCalledTimes(1)
  vi.spyOn(ai, 'account').mockResolvedValue(null)
  expect(await askNotes('火星？', scope, new AbortController().signal, () => {})).toBe('signedOut')
  expect(turn).toHaveBeenCalledTimes(1)
})

it('answers a question on Enter, opens its source, and shows the answer again on return', async () => {
  expect(questionOf('folder:项目 什么时候上线？ after:2026')).toBe('什么时候上线？')
  vi.spyOn(knowledge, 'scan').mockResolvedValue(false)
  vi.spyOn(knowledge, 'search').mockResolvedValue([])
  vi.spyOn(knowledge, 'passages').mockResolvedValue([passage('plan.md', '先内测\n北极星定于三月上线', '计划')])
  let reply!: (output: unknown) => void
  turn.mockResolvedValueOnce({ terms: ['上线'] }).mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
  const onOpen = vi.fn()
  const close = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const mount = () => render(() => createComponent(WorkspaceSearch, { prepare: async () => {}, onOpen, close }), host)
  let dispose = mount()
  const type = (text: string) => {
    const field = host.querySelector('input')!
    field.value = text
    afterUiEvent(() => field.dispatchEvent(new InputEvent('input', { bubbles: true })))
    return field
  }
  try {
    const field = type('什么时候上线？')
    await vi.waitFor(() => expect(host.querySelector('.note-search-ask')?.getAttribute('aria-selected')).toBe('true'))
    expect(host.querySelector('.note-search-empty')).toBeNull()
    afterUiEvent(() => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    // The list on the left shows what the AI reads. Progress and the answer appear on the right.
    expect(host.querySelector('.note-search-preview')?.textContent).toContain('正在')
    expect(host.querySelector('.note-search-asked')?.textContent).toBe('什么时候上线？')
    await vi.waitFor(() => expect(host.querySelector('.note-sent')?.textContent).toContain('plan.md'))
    reply({ paragraphs: [{ text: '**三月**上线。', citations: [{ id: 1, quote: '定于三月上线' }] }], missing: '没有具体日期。', more: [] })
    const ref = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('.note-answer-ref')
      expect(button).toBeTruthy()
      return button!
    })
    expect(host.querySelector('.note-answer strong')?.textContent).toBe('三月')
    expect(host.querySelector('.note-answer')?.textContent).toContain('没有具体日期。')
    const quoted = host.querySelector<HTMLButtonElement>('.note-search-results .note-source')!
    expect(quoted.querySelector('q')?.textContent).toBe('定于三月上线')
    afterUiEvent(() => ref.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })))
    expect(quoted.getAttribute('aria-pressed')).toBe('true')
    afterUiEvent(() => ref.click())
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ path: '/w/notes/plan.md' }), { heading: '计划', nth: 0, term: '定于三月上线', context: '定于三月上线' })
    dispose()
    dispose = mount()
    await vi.waitFor(() => expect(host.querySelector('.note-answer-ref')).toBeTruthy())
    expect(turn).toHaveBeenCalledTimes(2)
    // Escape leaves the answer first, then the panel.
    const cancel = () => afterUiEvent(() => host.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })))
    cancel()
    expect(host.querySelector('.note-answer')).toBeNull()
    expect(close).not.toHaveBeenCalled()
    cancel()
    expect(close).toHaveBeenCalled()
  } finally { dispose() }
})
