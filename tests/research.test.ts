import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { checkedDraft, checkedGroups, distinctPassages, limitPassage, type Group } from '../src/core/research'
import { ai, type AiEvent } from '../src/io/ai'
import { research, researchPages } from '../src/io/research'
import Research from '../src/ui/Research'
import { afterUiEvent } from './uiEvents'

const page = { url: 'https://example.org/release', title: 'Release notes', text: 'Faster with warm cache.' }
const thread = { url: 'https://news.ycombinator.com/item?id=123', title: 'Test', text: 'Faster. Correction: cold builds unchanged.' }
const group: Group = { kind: 'correction', finding: 'Cold builds unchanged', citations: [{ id: 2, quote: 'cold builds unchanged' }] }
const answer = { kind: 'conclusion' as const, text: 'No demonstrated cold build benefit.', groups: [1] }
const options = { question: 'build cache', attachments: [], earlier: [], web: true, account: 'demo@test' }
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  localStorage.removeItem('onebox.research.v1.demo@test')
  vi.restoreAllMocks()
})

function fixture() {
  const listeners = new Set<(event: AiEvent) => void>()
  const emit = (event: AiEvent) => listeners.forEach(handler => handler(event))
  const state = { loggedIn: true, supported: true, empty: false }
  vi.spyOn(ai, 'account').mockImplementation(async () => state.loggedIn ? { email: options.account, plan: 'test' } : null)
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock' }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('research')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'login').mockResolvedValue('login')
  vi.spyOn(ai, 'events').mockImplementation(async handler => {
    listeners.add(handler)
    return () => listeners.delete(handler)
  })
  const read = vi.spyOn(researchPages, 'read').mockImplementation(async url => {
    if (url.endsWith('missing')) throw new Error()
    if (url === thread.url) return thread
    return { ...page, url }
  })
  const start = vi.spyOn(ai, 'start').mockImplementation(async (threadId, text, _model, _effort, config) => {
    const payload = JSON.parse(text)
    const data = {
      discover: { urls: state.empty ? [] : payload.phase === 'primary'
        ? [page.url, page.url + '?utm_source=test', 'file:///tmp/no']
        : [thread.url, 'https://example.org/copy', 'https://example.org/missing'] },
      extract: { groups: [group] },
      research: { paragraphs: [answer], gaps: ['One case only'] },
      review: { supported: state.supported, reason: 'Reversed claim' },
    }
    const response = data[config?.purpose as keyof typeof data]
    emit({ method: 'item/completed', params: { threadId, turnId: 'turn',
      item: { id: 'msg', type: 'agentMessage', text: JSON.stringify(response) } } })
    emit({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } })
    return 'turn'
  })
  return { state, emit, read, start }
}

it('merges identical links and text while preserving different conditions and corrective replies', () => {
  expect(distinctPassages([page, { ...page, url: page.url + '#notes' },
    { ...page, url: 'https://example.org/copy', text: 'Faster  with warm cache.' }, thread])).toHaveLength(2)
  expect(checkedGroups([group, group], [page, thread])).toEqual([group])
  expect(() => checkedGroups([group], [page, { ...thread, text: 'Faster.' }])).toThrow()
  expect(() => checkedGroups([{ ...group, citations: [{ id: 99, quote: 'Faster' }] }], [page])).toThrow()
  expect(() => checkedDraft({ paragraphs: [{ ...answer, groups: [2] }], gaps: [] }, 1)).toThrow()
  const repeated = { ...answer, kind: 'analysis' as const, groups: [1, 2] }
  expect(checkedDraft({ paragraphs: [answer, repeated], gaps: [] }, 2).paragraphs)
    .toEqual([{ ...answer, groups: [1, 2] }])
})

it('keeps late corrections without allowing a quote spanning a cut, and combines corroborating citations', () => {
  const text = limitPassage('First report. ' + '无关内容'.repeat(500) + 'Correction: cold builds unchanged.', 200)
  expect(text).toContain('First report.')
  expect(text).toContain('Correction: cold builds unchanged.')
  expect(() => checkedGroups([{ ...group, citations: [{ id: 1, quote: text }] }], [{ ...page, text }])).toThrow()
  const other = { ...group, citations: [{ id: 1, quote: 'cold builds unchanged' }] }
  expect(checkedGroups([group, other], [{ ...page, text }, thread])[0].citations).toHaveLength(2)
})

it('reads originals before discussions, keeps private excerpts out of discovery and verifies before returning', async () => {
  const { start, read } = fixture()
  const result = await research({ ...options, attachments: [{ title: 'Private', text: 'Confidential note', supplied: true }] },
    new AbortController().signal, () => {})
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover', 'discover', 'extract', 'research', 'review'])
  expect(start.mock.calls[1][1]).toContain(page.text)
  expect(start.mock.calls[1][1]).not.toContain('Confidential')
  expect(start.mock.calls[2][1]).toContain('Confidential')
  expect(read).toHaveBeenCalledTimes(4)
  expect(result.duplicates).toBe(2)
  expect(result.sources).toHaveLength(3)
  expect(result.missed).toEqual(['https://example.org/missing'])
  expect(result.paragraphs).toEqual([answer])
})

it('skips web discovery in materials mode and withholds contradicted claims', async () => {
  const { state, read } = fixture()
  state.supported = false
  await expect(research({ ...options, attachments: [page, thread], web: false },
    new AbortController().signal, () => {})).rejects.toThrow('Reversed claim')
  expect(read).not.toHaveBeenCalled()
})

it('does not generate a report if there are no readable sources', async () => {
  const { state, start } = fixture()
  state.empty = true
  const result = await research(options, new AbortController().signal, () => {})
  expect(start).toHaveBeenCalledTimes(2)
  expect(result.paragraphs).toEqual([])
  expect(result.gaps.length).toBeGreaterThan(0)
})

function mount() {
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(Research, { siteSearch: true, onClose() {}, onInsert: () => true }), host)
  const ask = (value: string) => {
    const input = host.querySelector('textarea')!
    input.value = value
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  }
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  return { host, ask, click }
}

it('resumes a keyword after login, opens evidence and revises one local project without overwriting on failure', async () => {
  const { state, emit, start } = fixture()
  state.loggedIn = false
  const { host, ask, click } = mount()
  ask('build cache')
  await vi.waitFor(() => expect(host.querySelector('dialog')?.open).toBe(true))
  expect(start).not.toHaveBeenCalled()
  click('dialog .research-submit')
  await vi.waitFor(() => expect(ai.login).toHaveBeenCalledOnce())
  state.loggedIn = true
  emit({ method: 'account/login/completed', params: { loginId: 'login', success: true } })
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  click('.research-ref')
  expect(host.querySelector('details[open]')?.textContent).toContain('cold builds unchanged')
  ask('What about CI?')
  await vi.waitFor(() => expect(host.querySelectorAll('option')).toHaveLength(2))
  state.supported = false
  ask('Now what?')
  await vi.waitFor(() => expect(host.querySelector('[role=alert]')?.textContent).toContain('Reversed claim'))
  expect(host.querySelectorAll('option')).toHaveLength(2)
  dispose!()
  const reopened = mount()
  await vi.waitFor(() => expect(reopened.host.querySelectorAll('.research-history > div')).toHaveLength(1))
  reopened.click('.research-history button')
  expect(reopened.host.querySelector('.research-follow')?.textContent).toBe('What about CI?')
})
