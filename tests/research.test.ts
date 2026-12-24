import { afterEach, expect, it, vi } from 'vitest'
import { createComponent, createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { checkedDraft, checkedGroups, checkedVisual, distinctPassages, limitPassage, reportMedia, reportText, type Group, type ReportVisual } from '../src/core/research'
import { ai, type AiEvent } from '../src/io/ai'
import { research, researchPages } from '../src/io/research'
import { siteSearch } from '../src/io/siteSearch'
import Research from '../src/ui/Research'
import ResearchReport, { ResearchEvidence } from '../src/ui/ResearchReport'
import { afterUiEvent } from './uiEvents'

const page = { url: 'https://example.org/release', title: 'Release notes', text: 'Faster with warm cache.' }
const thread = { url: 'https://community.example.org/updates', title: 'Test', text: 'Faster. Correction: cold builds unchanged.' }
const group: Group = { kind: 'correction', finding: 'Cold builds unchanged', citations: [{ id: 2, quote: 'cold builds unchanged' }] }
const answer = { kind: 'conclusion' as const, text: 'No demonstrated cold build benefit.', groups: [1] }
const options = { question: 'build cache', earlier: [], account: 'demo@test' }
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
  const state = { loggedIn: true, supported: true, empty: false, partial: false, repair: false,
    visual: undefined as ReportVisual | undefined, visualSupported: false }
  vi.spyOn(ai, 'account').mockImplementation(async () => state.loggedIn ? { email: options.account, plan: 'test' } : null)
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock' }])
  let threads = 0
  vi.spyOn(ai, 'newThread').mockImplementation(async () => 'research-' + ++threads)
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'login').mockResolvedValue('login')
  vi.spyOn(ai, 'events').mockImplementation(async handler => {
    listeners.add(handler)
    return () => listeners.delete(handler)
  })
  vi.spyOn(siteSearch, 'check').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'poll').mockResolvedValue('{"status":"empty"}')
  const read = vi.spyOn(researchPages, 'read').mockImplementation(async url => {
    if (url.endsWith('missing')) throw new Error()
    if (url === thread.url) return thread
    return { ...page, url }
  })
  const start = vi.spyOn(ai, 'start').mockImplementation(async (threadId, text, _model, _effort, config) => {
    const payload = JSON.parse(text)
    const data = {
      queries: { xQueries: ['上海 网约车 清退', '上海 网约车 清退', 'https://example.org'], zhihuQueries: ['上海 网约车 司机收入'] },
      discover: { xQueries: ['build cache'], zhihuQueries: ['构建缓存'], urls: state.empty ? [] : payload.phase === 'website'
        ? [page.url, page.url + '?utm_source=test', 'file:///tmp/no']
        : [thread.url, 'https://example.org/copy', 'https://example.org/missing'] },
      extract: { groups: !payload.passages || payload.passages.some((p: { id: number }) => p.id === 2) ? [group] : [{
        ...group, finding: 'Observation ' + payload.passages[0].id,
        citations: [{ id: payload.passages[0].id, quote: payload.passages[0].text.slice(0, 32) }],
      }] },
      research: { visual: state.visual, paragraphs: (state.partial || state.repair) && !payload.revision
        ? [answer, { kind: 'facts', text: 'Released on 2 June.', groups: [1] }] : [answer], gaps: ['One case only'] },
      review: { visualSupported: state.visualSupported, supported: state.supported || (state.repair && payload.draft?.paragraphs.length === 1),
        reason: 'Unverified date', confirmed: state.partial ? [1] : [], uncertainties: ['The date could not be established.'] },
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
  const previous = {
    question: 'Earlier question', created: 1, web: true, duplicates: 0, missed: [], gaps: [], paragraphs: [answer],
    sources: [{ id: 1, title: 'Private' }], groups: [{ ...group, citations: [{ id: 1, quote: 'Confidential note' }] }],
  }
  const result = await research({ ...options, earlier: [previous] },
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

it('searches again on older offline reports and checks previous evidence when no new sources are found', async () => {
  const { state, start } = fixture()
  const previous = await research(options, new AbortController().signal, () => {})
  start.mockClear()
  state.empty = true
  state.supported = false
  const result = await research({ ...options, earlier: [{ ...previous, web: false }] },
    new AbortController().signal, () => {})
  expect(result.paragraphs).toEqual([])
  expect(result.groups[0].citations[0].quote).toBe(group.citations[0].quote)
  expect(result.summary).toContain('原文')
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover', 'discover', 'extract', 'research', 'review', 'research', 'review'])
  expect(start.mock.calls[2][1]).toContain(group.citations[0].quote)
})

it('returns a search summary without inventing claims when there are no readable sources', async () => {
  const { state, start } = fixture()
  state.empty = true
  const result = await research(options, new AbortController().signal, () => {})
  expect(start).toHaveBeenCalledTimes(2)
  expect(result.paragraphs).toEqual([])
  expect(result.summary).toContain('没有读到')
})

function mount() {
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(Research, { siteSearch: true, onClose() {}, onExternal() {} }), host)
  const ask = (value: string) => {
    const input = host.querySelector('textarea')!
    input.value = value
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  }
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  return { host, ask, click }
}

it('searches online automatically for new questions and follow-ups without showing a switch', async () => {
  const { start } = fixture()
  const { host, ask } = mount()
  expect(host.querySelector('.research-intro p')).toBeNull()
  expect(host.querySelectorAll('.research-box textarea')).toHaveLength(1)
  expect(host.querySelectorAll('.research-box button')).toHaveLength(1)
  expect(host.querySelector('.research-box input')).toBeNull()
  expect(host.querySelector('.research-body')?.textContent).not.toMatch(/联网检索|搜资料|摘录|各取最多/)
  ask('build cache')
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  const order = () => [...host.querySelectorAll('.research-report, .research-box, .research-running, .research-evidence, .research-coverage')]
    .map(element => element.className)
  expect(order()).toEqual(['research-report', 'research-box', 'research-evidence', 'research-coverage'])
  ask('What about CI?')
  expect(host.querySelector('.research-box .research-submit')?.textContent).toContain('取消')
  expect(order()).toEqual(['research-report', 'research-box', 'research-running', 'research-evidence', 'research-coverage'])
  await vi.waitFor(() => expect(host.querySelectorAll('option')).toHaveLength(2))
  expect(start.mock.calls.filter(call => call[4]?.purpose === 'discover')).toHaveLength(4)
  expect(vi.mocked(siteSearch.start).mock.calls.map(call => call[0])).toEqual(['x', 'zhihu', 'x', 'zhihu'])
  expect(host.querySelector('dialog[open]')).toBeNull()
})

it('resumes a keyword after login, opens evidence and keeps prior versions when a follow-up can only show original excerpts', async () => {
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
  await vi.waitFor(() => expect(host.querySelectorAll('option')).toHaveLength(3))
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(host.querySelector('.research-answer')?.textContent).toContain('原文')
  expect(host.querySelector('details[open]')?.textContent).toContain('cold builds unchanged')
  dispose!()
  const reopened = mount()
  await vi.waitFor(() => expect(reopened.host.querySelectorAll('.research-history > div')).toHaveLength(1))
  reopened.click('.research-history button')
  expect(reopened.host.querySelector('.research-follow')?.textContent).toBe('Now what?')
  const versions = reopened.host.querySelector('select')!
  versions.value = '1'
  afterUiEvent(() => versions.dispatchEvent(new Event('change', { bubbles: true })))
  expect(reopened.host.querySelector('.research-follow')?.textContent).toBe('What about CI?')
})

it('visits actual official channels, then takes 50 X posts and 50 individual answers from one Zhihu question', async () => {
  const { read, start } = fixture()
  const order: string[] = []
  read.mockImplementation(async url => {
    order.push(url === page.url ? 'website' : 'channel')
    return url === page.url ? { ...page, links: ['https://community.example.org/updates'] } : { ...thread, url }
  })
  vi.mocked(siteSearch.start).mockImplementation(async (site, query) => { order.push(site + ':' + query) })
  const ready = (items: object[], paged = false) => JSON.stringify({ status: 'ready', items, paged })
  const list = (base: string, first: number, count: number) => Array.from({ length: count }, (_, i) => ({
    title: 'Test', excerpt: base + (first + i) + '验证条件'.repeat(500), href: base + (first + i),
  }))
  const x = 'https://x.com/test/status/'
  const zh = 'https://www.zhihu.com/question/42'
  vi.spyOn(siteSearch, 'advance').mockResolvedValue(true)
  vi.spyOn(siteSearch, 'question').mockImplementation(async id => { order.push('topic:' + id) })
  vi.mocked(siteSearch.poll)
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce(ready(list(x, 1, 25), true))
    .mockResolvedValueOnce(ready([{ title: 'Question', href: zh }, ...list(zh + '/answer/', 1, 1)]))
    .mockResolvedValueOnce(ready(list(zh + '/answer/', 1, 65)))
    .mockResolvedValueOnce(ready(list(x, 20, 40)))
  const result = await research({ ...options, connect: vi.fn() }, new AbortController().signal, () => {})
  expect(order).toEqual(['website', 'channel', 'channel', 'channel', 'x:build cache', 'zhihu:构建缓存', 'topic:42'])
  expect(JSON.parse(start.mock.calls[1][1]).publicationLinks).toEqual(['https://community.example.org/updates'])
  expect(result.coverage?.map(entry => entry.count)).toEqual([50, 50])
  const batches = start.mock.calls.filter(call => call[4]?.purpose === 'extract')
  expect(batches.length).toBeGreaterThan(1)
  expect(batches.flatMap(call => JSON.parse(call[1]).passages)).toHaveLength(102)
  for (const call of start.mock.calls) expect(new TextEncoder().encode(call[1]).length).toBeLessThan(130000)
  expect(result.groups.at(-1)!.citations[0].id).toBeGreaterThan(50)
  expect(result.sources.filter(source => source.origin === 'zhihu')).toHaveLength(50)
  expect(result.sources.some(source => source.url === zh)).toBe(false)
  expect(result.sources.some(source => source.url === zh + '/answer/50')).toBe(true)
  expect(result.sources.some(source => source.url === x + '51')).toBe(false)
})

it('resumes X after sign-in, keeps real totals when sparse and continues when a site is skipped', async () => {
  fixture()
  const sequence: string[] = []
  const connect = vi.fn(async (site: string) => {
    sequence.push('show:' + site)
    await new Promise(resolve => setTimeout(resolve, 10))
    sequence.push('close:' + site)
    return site === 'x'
  })
  vi.mocked(siteSearch.poll)
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"href":"https://x.com/user/status/123","excerpt":"short…","truncated":true}]}')
  vi.spyOn(siteSearch, 'detail').mockResolvedValue({ excerpt: 'short but useful' })
  const result = await research({ ...options, connect }, new AbortController().signal, () => {})
  expect(sequence).toEqual(['show:x', 'close:x', 'show:zhihu', 'close:zhihu'])
  expect(result.coverage).toMatchObject([{ site: 'x', count: 1, partial: 0 }, { site: 'zhihu', count: 0, issue: 'login' }])
  expect(result.gaps.join(' ')).toContain('知乎')
})

it('checks both sessions before discovery and never searches or prompts again for a skipped site', async () => {
  const { start } = fixture()
  vi.mocked(siteSearch.poll).mockImplementation(async site =>
    site === 'login' ? null : site === 'x' ? '{"status":"login"}' : '{"status":"empty"}')
  const { host, ask, click } = mount()
  ask('build cache')
  await vi.waitFor(() => expect(host.querySelector('.source-login[open]')?.textContent).toContain('x.com'))
  expect(vi.mocked(siteSearch.check).mock.calls).toEqual([['x'], ['zhihu']])
  expect(start).not.toHaveBeenCalled()
  expect(siteSearch.start).toHaveBeenCalledOnce()
  expect(siteSearch.start).toHaveBeenCalledWith('x', '', expect.any(Object))
  expect(host.querySelector('.source-login button')?.textContent).toBe('跳过此平台')
  click('.source-login button')
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  expect(host.querySelector('.source-login')).toBeNull()
  expect(siteSearch.start).toHaveBeenCalledTimes(2)
  expect(siteSearch.start).toHaveBeenLastCalledWith('zhihu', '构建缓存', undefined)
  expect(host.querySelector('.research-meta')?.textContent).toContain('X 0')
})

it('keeps the research running when a login prompt is left open beyond 15 minutes', async () => {
  fixture()
  vi.mocked(siteSearch.poll).mockImplementation(async site =>
    site === 'login' ? new Promise<string>(() => {}) : site === 'x' ? '{"status":"login"}' : '{"status":"empty"}')
  const { host, ask, click } = mount()
  vi.useFakeTimers()
  try {
    ask('rattle')
    await vi.advanceTimersByTimeAsync(100)
    afterUiEvent(() => {})
    expect(host.querySelector('.source-login[open]')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(16 * 60000)
    afterUiEvent(() => {})
    expect(host.querySelector('.source-login[open]')).not.toBeNull()
  } finally {
    vi.useRealTimers()
  }
  // Fingerprinting completes asynchronously outside the simulated clock.
  click('.source-login button')
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  expect(host.querySelector('[role=alert]')).toBeNull()
})

it('continues to Zhihu and reviews the evidence even if X stops responding', async () => {
  fixture()
  vi.mocked(siteSearch.poll)
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce(JSON.stringify({
      status: 'ready', paged: true, items: [{ href: 'https://x.com/user/status/123', excerpt: 'An earlier result' }],
    }))
  vi.spyOn(siteSearch, 'advance').mockImplementation(() => new Promise<boolean>(() => {}))
  vi.useFakeTimers()
  try {
    const result = research({ ...options, connect: vi.fn() }, new AbortController().signal, () => {})
    await vi.advanceTimersByTimeAsync(18001)
    expect(siteSearch.start).toHaveBeenLastCalledWith('zhihu', '构建缓存', undefined)
    const report = await result
    expect(report.coverage?.[0]).toMatchObject({ site: 'x', count: 1, issue: 'timeout' })
    expect(report.gaps.join(' ')).toContain('X · 搜索超时')
    expect(report.paragraphs).toEqual([answer])
  } finally {
    vi.useRealTimers()
  }
})

it('guides sign-in one site at a time before running the first discovery turn', async () => {
  const { start } = fixture()
  vi.mocked(siteSearch.poll)
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"connected"}')
  const { host, ask } = mount()
  ask('rattle')
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  const calls = vi.mocked(siteSearch.start).mock
  expect(calls.calls.map(([site, query]) => [site, query])).toEqual([
    ['x', ''], ['zhihu', ''], ['x', 'build cache'], ['zhihu', '构建缓存'],
  ])
  expect(calls.invocationCallOrder[1]).toBeLessThan(start.mock.invocationCallOrder[0])
  expect(host.querySelector('.source-login')).toBeNull()
})

it('bounds inconclusive sign-in checks and prompts only if the actual search needs sign-in', async () => {
  fixture()
  vi.mocked(siteSearch.check).mockImplementation(() => new Promise<void>(() => {}))
  vi.mocked(siteSearch.poll).mockResolvedValueOnce('{"status":"login"}')
  const connect = vi.fn(async () => true)
  vi.useFakeTimers()
  try {
    const pending = research({ ...options, connect }, new AbortController().signal, () => {})
    await vi.advanceTimersByTimeAsync(5999)
    expect(connect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    expect(connect).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledWith('x', 'build cache', expect.any(AbortSignal))
    expect((await pending).paragraphs).toEqual([answer])
  } finally {
    vi.useRealTimers()
  }
})

it('resumes the remaining research budget after sign-in and reports the timed-out step', async () => {
  const { start } = fixture()
  vi.mocked(siteSearch.check).mockImplementation(async () => new Promise<void>(resolve => setTimeout(resolve, 4000)))
  vi.mocked(siteSearch.poll).mockImplementation(async site =>
    site === 'login' ? new Promise<string>(() => {}) : site === 'x' ? '{"status":"login"}' : '{"status":"connected"}')
  start.mockResolvedValueOnce('slow-discovery')
  vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  const { host, ask, click } = mount()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
  try {
    ask('rattle')
    await vi.advanceTimersByTimeAsync(64000)
    afterUiEvent(() => {})
    click('.source-login button')
    await vi.advanceTimersByTimeAsync(895900)
    afterUiEvent(() => {})
    expect(host.querySelector('[role=alert]')).toBeNull()
    await vi.advanceTimersByTimeAsync(200)
    afterUiEvent(() => {})
    expect(host.querySelector('[role=alert]')?.textContent).toContain('15 分钟')
    expect(host.querySelector('[role=alert]')?.textContent).toContain('核对官网')
    expect(ai.stop).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a verified conclusion when only the date is unsupported and sends source metadata to review', async () => {
  const { state, start, read } = fixture()
  state.supported = false
  state.partial = true
  read.mockImplementation(async url => url === thread.url
    ? { ...thread, publishedAt: '2026-06-01T00:00:00Z' } : page)
  const result = await research(options, new AbortController().signal, () => {})
  expect(result.paragraphs).toEqual([answer])
  expect(result.gaps).toContain('The date could not be established.')
  const review = JSON.parse(start.mock.calls.at(-1)![1])
  expect(review.sources[0]).toMatchObject({ origin: 'official', publishedAt: '2026-06-01T00:00:00Z' })
  expect(JSON.stringify(result)).not.toContain('Released on 2 June')
})

it('revises an unsupported draft once, independently verifies it and does not repeat searches', async () => {
  const { state, start } = fixture()
  state.supported = false
  state.repair = true
  const result = await research(options, new AbortController().signal, () => {})
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover', 'discover', 'extract', 'research', 'review', 'research', 'review'])
  expect(JSON.parse(start.mock.calls[5][1]).revision.feedback).toBe('Unverified date')
  expect(result.paragraphs).toEqual([answer])
  expect(JSON.stringify(result)).not.toContain('Released on 2 June')
})

it('finishes sparse feeds early even when scrolling moves but the same text keeps returning', async () => {
  fixture()
  let id = 0
  vi.mocked(siteSearch.poll).mockImplementation(async site => site === 'x'
    ? JSON.stringify({ status: 'ready', paged: true, items: [{ href: 'https://x.com/u/status/' + ++id, excerpt: 'Repeated text' }] })
    : '{"status":"empty"}')
  const advance = vi.spyOn(siteSearch, 'advance').mockResolvedValue(true)
  vi.useFakeTimers()
  try {
    const pending = research({ ...options, connect: vi.fn() }, new AbortController().signal, () => {})
    await vi.advanceTimersByTimeAsync(2000)
    expect(advance).toHaveBeenCalledTimes(3)
    const report = await pending
    expect(report.coverage?.map(c => c.count)).toEqual([1, 0])
    expect(report.coverage?.[0].issue).toBeUndefined()
    expect(report.paragraphs).toEqual([answer])
  } finally {
    vi.useRealTimers()
  }
})

it('defers a background sign-in prompt until the panel returns, then resumes without restarting', async () => {
  const { start } = fixture()
  const [visible, show] = createSignal(true)
  const activity = vi.fn()
  const check = Promise.withResolvers<void>()
  vi.mocked(siteSearch.check).mockImplementation(async () => check.promise)
  vi.mocked(siteSearch.poll).mockImplementation(async site =>
    site === 'login' ? null : site === 'zhihu' ? '{"status":"login"}' : '{"status":"empty"}')
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(Research, {
    siteSearch: true, get visible() { return visible() }, onClose: () => show(false), onExternal() {}, onActivity: activity,
  }), host)
  const input = host.querySelector('textarea')!
  input.value = 'Test'
  afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  afterUiEvent(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await vi.waitFor(() => expect(siteSearch.check).toHaveBeenCalledTimes(2))
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.sources-heading button')!.click())
  check.resolve()
  await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('login'))
  expect(host.querySelector('.source-login')).toBeNull()
  expect(start).not.toHaveBeenCalled()
  afterUiEvent(() => show(true))
  await vi.waitFor(() => expect(host.querySelector('.zhihu-login[open]')).not.toBeNull())
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.zhihu-method')!.click())
  expect(host.querySelector('.zhihu-full')).not.toBeNull()
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-login button')!.click())
  await vi.waitFor(() => expect(host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  expect(siteSearch.check).toHaveBeenCalledTimes(2)
})

it('keeps source excerpts on a late timeout but respects cancellation and account changes', async () => {
  const { state } = fixture()
  for (const reason of ['timeout', 'cancel', 'account']) {
    const task = new AbortController()
    const run = research(options, task.signal, stage => {
      if (!stage.includes('复核')) return
      if (reason === 'account') state.loggedIn = false
      else task.abort(reason)
    })
    if (reason === 'timeout') {
      const report = await run
      expect(report.summary).toContain('中断')
      expect(report.paragraphs).toEqual([])
      expect(report.groups[0].citations[0].quote).toBe(page.text)
      expect(JSON.stringify(report)).not.toContain(answer.text)
    } else if (reason === 'cancel') await expect(run).rejects.toBe('cancel')
    else await expect(run).rejects.toThrow()
  }
})

it('overlaps both site readers while preserving platform order and only stores stable media references', async () => {
  const { start } = fixture()
  const x = 'https://x.com/user/status/10'
  const zhihu = 'https://zhuanlan.zhihu.com/p/42'
  const teaser = (href: string) => JSON.stringify({ status: 'ready', items: [{ href, truncated: true, excerpt: 'Preview' }] })
  vi.mocked(siteSearch.poll)
    .mockResolvedValueOnce('{"status":"connected"}').mockResolvedValueOnce('{"status":"connected"}')
    .mockImplementation(async site => teaser(site === 'x' ? x : zhihu))
  const seen: string[] = []
  const release = Promise.withResolvers<void>()
  vi.spyOn(siteSearch, 'detail').mockImplementation(async href => {
    seen.push(href)
    if (href === x) await release.promise
    return { excerpt: 'Preview and more about ' + href, media: href === x
      ? [{ kind: 'video', index: 1, stream: 'https://video.twimg.com/demo.mp4?secret=private', poster: 'https://pbs.twimg.com/media/cover.jpg' }]
      : [{ kind: 'image', url: 'https://pic.zhimg.com/real.jpg' }, { kind: 'image', url: 'https://untrusted.example/other.png' }] }
  })
  const pending = research({ ...options, connect: vi.fn() }, new AbortController().signal, () => {})
  try {
    await vi.waitFor(() => expect(seen).toEqual([x, zhihu]))
  } finally { release.resolve() }
  const result = await pending
  expect(result.coverage?.map(c => c.site)).toEqual(['x', 'zhihu'])
  expect(result.sources.slice(-2).map(s => s.url)).toEqual([x, zhihu])
  expect(result.sources.at(-2)?.media).toEqual([{ kind: 'video', url: x + '/video/1', poster: 'https://pbs.twimg.com/media/cover.jpg' }])
  expect(result.sources.at(-1)?.media).toEqual([{ kind: 'image', url: 'https://pic.zhimg.com/real.jpg' }])
  expect(JSON.stringify(result)).not.toContain('secret')
  for (const call of start.mock.calls) expect(call[1]).not.toMatch(/real\.jpg|cover\.jpg|secret/)
})

it('processes two batches concurrently and reassembles evidence in source order', async () => {
  const { start } = fixture()
  const release = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  let threads = 0
  vi.mocked(ai.newThread).mockImplementation(async purpose => {
    const id = ++threads
    if (purpose === 'extract') {
      peak = Math.max(peak, ++active)
      await release.promise
      active--
    }
    return 'thread-' + id
  })
  const items = Array.from({ length: 50 }, (_, i) => ({
    href: 'https://x.com/user/status/' + (i + 1), excerpt: 'Post ' + i + ' ' + 'a'.repeat(5900),
  }))
  vi.mocked(siteSearch.poll).mockResolvedValueOnce('{"status":"connected"}').mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce(JSON.stringify({ status: 'ready', items }))
  const pending = research({ ...options, connect: vi.fn() }, new AbortController().signal, () => {})
  try {
    await vi.waitFor(() => expect(active).toBe(2))
  } finally { release.resolve() }
  const report = await pending
  expect(peak).toBe(2)
  expect(start.mock.calls.filter(call => call[4]?.purpose === 'extract').length).toBeGreaterThan(2)
  const ids = report.groups.map(g => g.citations[0].id)
  expect(ids.length).toBeGreaterThan(2)
  expect(ids).toEqual([...ids].sort((a, b) => a - b))
})

it('binds images and video to cited evidence, deduplicates them and opens only original links', async () => {
  const { read, start } = fixture()
  const image = 'https://community.example.org/demo.png'
  const video = 'https://www.youtube.com/watch?v=ABcd1234567'
  read.mockImplementation(async url => url === thread.url ? { ...thread, media: [
    { kind: 'image' as const, url: image, title: 'Architecture' },
    { kind: 'video' as const, url: 'https://www.youtube.com/embed/ABcd1234567?utm_source=abc', title: 'Demo' },
    { kind: 'video' as const, url: 'https://www.youtube.com.evil.org/watch?v=ABcd1234567' },
  ] } : page)
  const report = await research(options, new AbortController().signal, () => {})
  const prompt = start.mock.calls.find(call => call[4]?.purpose === 'research')![1]
  expect(JSON.parse(prompt).sources[0].media).toEqual([
    { kind: 'image', id: '2.1', title: 'Architecture' }, { kind: 'video', id: '2.2', title: 'Demo' },
  ])
  expect(prompt).not.toContain('youtube.com')
  report.sources[0].media = [{ kind: 'image', url: 'https://example.org/unrelated.jpg' }]
  report.paragraphs[0].media = ['1.1', '9.9', 'https://example.org/fake', '2.1', '2.2']
  report.paragraphs.push({ ...answer, kind: 'analysis', text: 'Details', media: ['2.2'] })
  expect(reportMedia(report).map(items => items.length)).toEqual([2, 0])
  expect(reportText(report.question, report)).toContain(video)
  const open = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(ResearchReport, { report, question: report.question, onExternal: open }), host)
  expect(host.querySelector('.research-media img')?.getAttribute('src')).toBe(image)
  expect(host.querySelector('video, iframe')).toBeNull()
  expect(host.querySelectorAll('figure')).toHaveLength(2)
  host.querySelectorAll<HTMLAnchorElement>('.research-media > a')[1].click()
  expect(open).toHaveBeenCalledWith(video)
})

it('reopens a normalized keyword from local history and only checks for changes when requested', async () => {
  const { start } = fixture()
  const initial = mount()
  initial.ask('Build cache')
  await vi.waitFor(() => expect(initial.host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  dispose!()
  start.mockClear()
  vi.mocked(siteSearch.check).mockClear()
  const next = mount()
  await vi.waitFor(() => expect(next.host.querySelector('.research-history')?.textContent).toContain(answer.text))
  next.ask('  BUILD   Cache ')
  await vi.waitFor(() => expect(next.host.querySelector('.research-answer')?.textContent).toContain(answer.text))
  expect(start).not.toHaveBeenCalled()
  expect(siteSearch.check).not.toHaveBeenCalled()
  next.click('.research-actions button:first-child')
  expect(next.host.querySelector('.research-history strong')?.textContent).toBe('Build cache')
  next.click('.research-actions button:nth-child(2)')
  await vi.waitFor(() => expect(next.host.querySelector('.research-update')?.textContent).toContain('没有变化'))
  expect(next.host.querySelector('.research-timing')?.textContent).toContain('撰写 0.0 秒 · 复核 0.0 秒')
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover'])
  expect(next.host.querySelector('select')).toBeNull()
  expect(JSON.parse(localStorage.getItem('onebox.research.v1.demo@test')!)[0].versions).toHaveLength(1)
})

it('retains the report and identifies blocked sources when an update cannot read any material', async () => {
  const { read, start } = fixture()
  const first = await research(options, new AbortController().signal, () => {})
  start.mockClear()
  read.mockRejectedValue(new Error('offline'))
  vi.mocked(siteSearch.poll).mockResolvedValue('{"status":"login"}')
  const result = await research({ ...options, earlier: [first], refresh: true, connect: async () => false },
    new AbortController().signal, () => {})
  expect(result.paragraphs).toEqual(first.paragraphs)
  expect(result.created).toBe(first.created)
  expect(result.update?.read).toBe(0)
  expect(result.update?.unchecked).toEqual(expect.arrayContaining(['example.org', 'community.example.org', 'X', '知乎']))
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover'])
})

it('only extracts changed pages on refresh, remaps retained evidence and removes superseded claims', async () => {
  const { read, start } = fixture()
  const first = await research(options, new AbortController().signal, () => {})
  start.mockClear()
  read.mockImplementation(async url => url === thread.url ? thread : { ...page, url, text: 'A new release adds an option.' })
  const update = await research({ ...options, earlier: [first], refresh: true }, new AbortController().signal, () => {})
  const extract = start.mock.calls.find(call => call[4]?.purpose === 'extract')!
  expect(JSON.parse(extract[1]).passages.map((p: { text: string }) => p.text)).toEqual(['A new release adds an option.'])
  expect(update.update?.changed).toBe(1)
  expect(update.groups[0].citations[0].quote).toBe(group.citations[0].quote)
  expect(update.groups).toHaveLength(2)
  expect(JSON.parse(start.mock.calls.find(call => call[4]?.purpose === 'research')![1]).newEvidence).toEqual([2])
  start.mockClear()
  read.mockImplementation(async url => url === page.url ? page : { ...thread, url, text: 'A newly corrected measurement.' })
  const changed = await research({ ...options, earlier: [first], refresh: true }, new AbortController().signal, () => {})
  expect(changed.groups.flatMap(g => g.citations).some(c => c.quote === group.citations[0].quote)).toBe(false)
})

it('only charts measurements and dates that appear in each row’s own evidence', () => {
  const evidence = ['2024 · 120 ms', '2025 · 60ms'].map(quote => ({ ...group, citations: [{ id: 1, quote }] }))
  const bars: ReportVisual = { kind: 'bars', title: 'Build time', unit: 'ms', rows: [
    { label: 'Before', value: '120', group: 1 }, { label: 'After', value: '60', group: 2 },
  ] }
  expect(checkedVisual(bars, evidence)).toEqual(bars)
  expect(checkedVisual({ ...bars, unit: 'm' }, evidence)).toBeUndefined()
  for (const change of [{ value: '20' }, { value: '-120' }, { group: 3 }, { group: 2 }, { label: 'After' }]) {
    expect(checkedVisual({ ...bars, rows: [{ ...bars.rows[0], ...change }, bars.rows[1]] }, evidence)).toBeUndefined()
  }
  const dates: ReportVisual = { kind: 'timeline', title: 'Changes', unit: '', rows: [
    { label: '2024', value: 'Initial measurement', group: 1 }, { label: '2025', value: 'Follow-up', group: 2 },
  ] }
  expect(checkedVisual(dates, evidence)).toEqual(dates)
  expect(checkedVisual(dates, evidence.reverse())).toBeUndefined()
})

it('reviews a comparison separately without a new turn or losing the verified report', async () => {
  const { state, start } = fixture()
  state.visual = { kind: 'comparison', title: 'Cache behavior', unit: '', rows: [
    { label: 'Warm', value: 'Improved', group: 1 }, { label: 'Cold', value: 'Unchanged', group: 1 },
  ] }
  const run = () => research(options, new AbortController().signal, () => {})
  const result = await run()
  expect(result.paragraphs).toEqual([answer])
  expect(result.visual).toBeUndefined()
  expect(JSON.parse(start.mock.calls.at(-1)![1]).draft.visual).toEqual(state.visual)
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['discover', 'discover', 'extract', 'research', 'review'])
  state.visualSupported = true
  const verified = await run()
  expect(verified.visual).toEqual(state.visual)
  expect(reportText(options.question, verified)).toContain('Cold · Unchanged [1]')
})

it('renders proportional bars with clickable evidence and handles a saved timeline', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const visual: ReportVisual = { kind: 'bars', title: 'Build time', unit: 'ms', rows: [
    { label: 'A', value: '20', group: 1 }, { label: 'B', value: '10', group: 2 },
  ] }
  const groups = ['20ms', '10ms'].map(quote => ({ ...group, citations: [{ id: 1, quote }] }))
  const report = { question: 'Timing', created: 1, web: true, duplicates: 0, missed: [], gaps: [], paragraphs: [answer],
    sources: [{ id: 1, title: 'Results' }], groups, visual }
  const show = () => render(() => [
    createComponent(ResearchReport, { report, question: report.question, onExternal: vi.fn() }),
    createComponent(ResearchEvidence, { report, onExternal: vi.fn() }),
  ], host)
  dispose = show()
  expect([...host.querySelectorAll<HTMLElement>('.research-track span')].map(node => node.style.width)).toEqual(['100%', '50%'])
  host.querySelectorAll<HTMLButtonElement>('.research-visual button')[1].click()
  expect(host.querySelector<HTMLDetailsElement>('#research-group-2')?.open).toBe(true)
  dispose()
  report.visual = { ...visual, kind: 'timeline', unit: '', rows: [
    { label: '2024', value: 'Initial test', group: 1 }, { label: '2025', value: 'Follow-up', group: 2 },
  ] }
  dispose = show()
  expect(host.querySelector('[data-kind="timeline"]')?.textContent).toContain('Follow-up')
  expect(host.querySelector('.research-track')).toBeNull()
})

it('plans once before searching both platforms and saves rows under the original question', async () => {
  const { start } = fixture()
  const { researchResults } = await import('../src/io/researchResults')
  const question = '请帮我分析上海清退网约车对司机收入的影响'
  const save = vi.fn()
  vi.mocked(siteSearch.poll).mockImplementation(async (site, query) => !query ? '{"status":"connected"}'
    : site === 'x' ? JSON.stringify({ status: 'ready', items: [
      { href: 'https://x.com/demo/status/111', title: 'Demo', excerpt: '上海网约车' },
    ] }) : '{"status":"empty"}')
  let latest!: import('../src/io/sourceSession').SearchSnapshot
  const session = researchResults(question, ['x', 'zhihu'], state => { latest = state }, [], save)
  session.start()
  try {
    expect(latest.plan).toBe('pending')
    await vi.waitFor(() => expect(latest.busy).toBe(false))
    expect(start).toHaveBeenCalledOnce()
    expect(start.mock.calls[0][4]?.purpose).toBe('queries')
    expect(JSON.parse(start.mock.calls[0][1])).toEqual({ question })
    expect(siteSearch.start).toHaveBeenCalledTimes(2)
    expect(siteSearch.start).toHaveBeenCalledWith('x', '上海 网约车 清退', undefined)
    expect(siteSearch.start).toHaveBeenCalledWith('zhihu', '上海 网约车 司机收入', undefined)
    expect(save).toHaveBeenCalledWith([expect.objectContaining({ keyword: question, matchedQuery: '上海 网约车 清退' })])
  } finally { await session.close() }
})

it('bounds planning time and never starts a late search after cancellation', async () => {
  fixture()
  const { researchResults } = await import('../src/io/researchResults')
  vi.mocked(ai.account).mockImplementation(() => new Promise(() => {}))
  vi.useFakeTimers()
  const session = () => researchResults('请帮我分析 Rattle', ['zhihu'], () => {}, [], vi.fn())
  const stopped = session()
  const active = session()
  try {
    stopped.start()
    await stopped.close()
    active.start()
    await vi.advanceTimersByTimeAsync(10001)
    expect(siteSearch.start).toHaveBeenCalledOnce()
    expect(siteSearch.start).toHaveBeenCalledWith('zhihu', 'Rattle', undefined)
  } finally {
    await active.close()
    vi.useRealTimers()
  }
})

it('falls back to the subject without the prompt when signed out', async () => {
  const { state, start } = fixture()
  state.loggedIn = false
  const { researchResults } = await import('../src/io/researchResults')
  const session = researchResults('请帮我分析一下 Rattle？', ['x'], () => {}, [], vi.fn())
  session.start()
  try {
    await vi.waitFor(() => expect(siteSearch.start).toHaveBeenCalledWith('x', 'Rattle', undefined))
    expect(start).not.toHaveBeenCalled()
  } finally { await session.close() }
})

it('streams original X and Zhihu hits without starting official discovery or summaries', async () => {
  const { start, read } = fixture()
  const { researchResults } = await import('../src/io/researchResults')
  const x = 'https://x.com/author/status/123'
  const zh = 'https://www.zhihu.com/question/555'
  const ready = (items: object[]) => JSON.stringify({ status: 'ready', items })
  const checked = new Set<string>()
  vi.spyOn(siteSearch, 'question').mockResolvedValue(undefined)
  vi.mocked(siteSearch.poll).mockImplementation(async site => {
    if (!checked.has(site)) {
      checked.add(site)
      return '{"status":"connected"}'
    }
    return site === 'x'
      ? ready([{ href: x, title: 'Demo', excerpt: '', media: [{ kind: 'video', index: 1, poster: 'https://pbs.twimg.com/media/poster.jpg' }] }])
      : vi.mocked(siteSearch.question).mock.calls.length
        ? ready([1, 2].map(id => ({ href: zh + '/answer/' + id, title: 'Topic', excerpt: 'Same text, distinct sources' })))
        : ready([{ href: zh, title: 'Topic' }])
  })
  const save = vi.fn()
  let latest!: import('../src/io/sourceSession').SearchSnapshot
  const session = researchResults('Rattle', ['x', 'zhihu'], state => { latest = state }, [], save)
  session.start()
  try {
    await vi.waitFor(() => expect(latest.rows).toHaveLength(3))
    expect(siteSearch.start).toHaveBeenCalledWith('x', 'Rattle', undefined)
    expect(siteSearch.start).toHaveBeenCalledWith('zhihu', 'Rattle', undefined)
    expect(latest.rows.find(item => item.href === x)?.media?.[0].kind).toBe('video')
    expect(latest.rows.filter(item => item.site === 'zhihu')).toHaveLength(2)
    expect(save).toHaveBeenCalled()
    await vi.waitFor(() => expect(latest.busy).toBe(false))
    expect(latest.rows.some(item => item.site === 'official')).toBe(false)
    expect(read).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  } finally { await session.close() }
})

it('opens the selected cached excerpt first, then reopens full text without another lookup or completion badge', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const x = { site: 'x' as const, keyword: 'Demo', href: 'https://x.com/demo/status/123', title: 'Demo', excerpt: 'First…', truncated: true }
  const zh = { ...x, site: 'zhihu' as const, href: 'https://www.zhihu.com/question/12/answer/34', excerpt: 'Answer…阅读全文' }
  const cache: import('../src/io/siteSearch').SearchItem[] = [x, zh]
  vi.spyOn(sourceStore, 'load').mockImplementation(async () => ({ items: structuredClone(cache), more: false }))
  const save = vi.spyOn(sourceStore, 'save').mockImplementation(async (_, items) => {
    for (const item of items) cache[cache.findIndex(old => old.href === item.href)] = structuredClone(item)
  })
  const post = vi.spyOn(siteSearch, 'post').mockResolvedValue({ ...x, excerpt: 'First full post', truncated: false })
  const detail = vi.spyOn(siteSearch, 'detail').mockResolvedValue({ excerpt: 'Answer in full' })
  const onActivity = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const mount = () => render(() => createComponent(SourceSearch, { siteSearch: true, onActivity, onClose() {}, onInsert: () => false }), host)
  const open = (index: number) => afterUiEvent(() => host.querySelectorAll<HTMLButtonElement>('.source-row button')[index].click())
  const body = () => host.querySelector('.source-prose')?.textContent
  saveSearches([{ query: 'Demo', sites: ['x', 'zhihu'] }])
  try {
    dispose = mount()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
    await vi.waitFor(() => expect(body()).toBe('First full post'))
    expect(post).toHaveBeenCalledExactlyOnceWith(x.href)
    expect(detail).not.toHaveBeenCalled()
    open(1)
    await vi.waitFor(() => expect(body()).toBe('Answer in full'))
    expect(cache.every(item => !item.truncated)).toBe(true)
    expect(host.textContent).not.toContain('联网查看全文')
    dispose()
    dispose = mount()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
    await vi.waitFor(() => expect(body()).toBe('First full post'))
    open(1)
    await vi.waitFor(() => expect(body()).toBe('Answer in full'))
    expect(save).toHaveBeenCalledTimes(2)
    expect(detail).toHaveBeenCalledExactlyOnceWith(zh.href)
    expect(post).toHaveBeenCalledTimes(1)
    expect(siteSearch.start).not.toHaveBeenCalled()
    expect(onActivity).not.toHaveBeenCalledWith('running')
    expect(onActivity).not.toHaveBeenCalledWith('ready')
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('reads just the next two filtered results and slides forward by one without waiting for SQLite', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const rows = Array.from({ length: 7 }, (_, index) => ({
    site: 'zhihu' as const, keyword: 'Demo', title: 'Topic', href: 'https://www.zhihu.com/question/1/answer/' + index,
    excerpt: '正文' + index, truncated: index !== 0 && index !== 2,
  }))
  const x = { ...rows[1], site: 'x' as const, href: 'https://x.com/test/status/12' }
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [...rows.slice(0, 3), x, ...rows.slice(3)], more: false })
  const writing = Promise.withResolvers<void>()
  const save = vi.spyOn(sourceStore, 'save').mockReturnValue(writing.promise)
  const post = vi.spyOn(siteSearch, 'post')
  const detail = vi.spyOn(siteSearch, 'detail').mockImplementation(async href => ({ excerpt: '全文内容' + href.at(-1) }))
  const host = document.body.appendChild(document.createElement('div'))
  saveSearches([{ query: 'Demo', sites: ['x', 'zhihu'] }])
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  const open = (index: number) => click('.source-row:nth-child(' + (index + 1) + ') button')
  const requests = () => detail.mock.calls.map(([href]) => href)
  const body = () => host.querySelector('.source-prose')?.textContent
  try {
    await vi.waitFor(() => expect(body()).toBe('正文0'))
    click('.source-tabs button:last-child')
    open(2)
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(requests()).toEqual([rows[3].href, rows[4].href])
    expect(body()).toBe('正文2')
    expect(host.querySelector('.source-reading')).toBeNull()
    open(3)
    expect(body()).toBe('全文内容3')
    expect(host.querySelector('.source-reading')).toBeNull()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3))
    expect(requests()).toEqual([rows[3].href, rows[4].href, rows[5].href])
    expect(post).not.toHaveBeenCalled()
    expect(siteSearch.start).not.toHaveBeenCalled()
  } finally {
    writing.resolve()
    localStorage.removeItem('onebox.sourceSearch.recent')
  }
})

it('drops the old lookahead on navigation and leaves cached neighbors in their slots', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const rows = Array.from({ length: 7 }, (_, index) => ({
    site: 'zhihu' as const, keyword: 'Demo', title: 'Topic', href: 'https://www.zhihu.com/question/1/answer/' + index,
    excerpt: '正文' + index, truncated: ![0, 3, 4].includes(index),
  }))
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: rows, more: false })
  vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const pending = Promise.withResolvers<{ excerpt: string }>()
  const detail = vi.spyOn(siteSearch, 'detail').mockReturnValueOnce(pending.promise).mockResolvedValue({ excerpt: '完整正文' })
  const host = document.body.appendChild(document.createElement('div'))
  saveSearches([{ query: 'Demo', sites: ['zhihu'] }])
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const open = (index: number) => afterUiEvent(() => host.querySelectorAll<HTMLButtonElement>('.source-row button')[index].click())
  try {
    await vi.waitFor(() => expect(detail).toHaveBeenCalledExactlyOnceWith(rows[1].href))
    open(1)
    expect(host.querySelector('.source-reading[role=status]')?.textContent).toBe('读取中…')
    open(3)
    pending.resolve({ excerpt: '先前文章的全文' })
    await vi.waitFor(() => expect(detail).toHaveBeenCalledTimes(2))
    expect(detail.mock.calls.map(([href]) => href)).toEqual([rows[1].href, rows[5].href])
    expect(host.querySelector('.source-prose')?.textContent).toBe('正文3')
    expect(host.querySelector('.source-reading')).toBeNull()
  } finally {
    pending.resolve({ excerpt: '先前文章的全文' })
    localStorage.removeItem('onebox.sourceSearch.recent')
  }
})

it('fills only missing fields after refresh and shares the background read with an article click', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const query = '上海清退网约车'
  const time = '2026-12-20T07:21:00.000Z'
  const rows = [1, 2, 3, 4, 5].map(id => ({
    site: 'zhihu' as const, keyword: query, href: 'https://www.zhihu.com/question/12/answer/' + id,
    excerpt: '正文' + id, title: query, publishedAt: id === 1 || id === 4 ? time : undefined, truncated: id === 2 || id === 5,
  }))
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: rows, more: false })
  const missing = vi.spyOn(sourceStore, 'missing').mockResolvedValueOnce(rows.filter(row => !row.publishedAt).map(row => row.href)).mockResolvedValue([])
  const save = vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const published = vi.spyOn(sourceStore, 'published').mockResolvedValue(undefined)
  const reading = Promise.withResolvers<{ excerpt: string; publishedAt: string }>()
  const detail = vi.spyOn(siteSearch, 'detail').mockImplementationOnce(() => reading.promise)
    .mockResolvedValue({ excerpt: '不替换已有正文', publishedAt: time })
  vi.mocked(siteSearch.poll).mockResolvedValueOnce('{"status":"connected"}').mockResolvedValueOnce('{"status":"empty"}')
    .mockResolvedValueOnce('{"status":"connected"}').mockResolvedValueOnce('{"status":"empty"}')
  saveSearches([{ query, sites: ['zhihu'] }])
  const host = document.body.appendChild(document.createElement('div'))
  const onActivity = vi.fn()
  const [visible, show] = createSignal(true)
  dispose = render(() => createComponent(SourceSearch, {
    siteSearch: true, get visible() { return visible() }, onActivity, onClose() {}, onInsert: () => false,
  }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe('正文1'))
    expect(missing).not.toHaveBeenCalled()
    click('.source-field button')
    await vi.waitFor(() => expect(detail).toHaveBeenCalledExactlyOnceWith(rows[1].href))
    expect(siteSearch.poll).toHaveBeenCalledWith('zhihu', query)
    expect(onActivity).toHaveBeenCalledWith('running', true)
    expect(onActivity).toHaveBeenLastCalledWith('ready')
    expect(host.querySelector('.source-updates')).toBeNull()
    click('.source-row:nth-child(2) button')
    reading.resolve({ excerpt: '正文2补齐', publishedAt: time })
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe('正文2补齐'))
    expect(save).toHaveBeenCalledExactlyOnceWith(query, [expect.objectContaining({ truncated: false, publishedAt: time })])
    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith(rows[2], time))
    expect(rows[2].excerpt).toBe('正文3')
    expect(detail.mock.calls.map(args => args[0])).toEqual([rows[1].href, rows[2].href])
    afterUiEvent(() => show(false))
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    afterUiEvent(() => show(true))
    click('.source-field button')
    await vi.waitFor(() => expect(missing).toHaveBeenCalledTimes(2))
    expect(detail.mock.calls.map(args => args[0])).toEqual([rows[1].href, rows[2].href, rows[4].href])
    expect(onActivity.mock.calls.filter(([activity]) => activity === 'ready')).toHaveLength(2)
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('returns to a focused new search with default sources and keeps history available offline', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { recentSearches } = await import('../src/io/siteSearch')
  const row = { site: 'x' as const, keyword: 'Demo', title: 'Demo', href: 'https://x.com/demo/status/123', excerpt: 'Saved text' }
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [row], more: false })
  const clear = vi.spyOn(sourceStore, 'clear').mockResolvedValue(undefined)
  const host = document.body.appendChild(document.createElement('div'))
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  localStorage.setItem('onebox.sourceSearch.recent', JSON.stringify([
    { query: 'Demo', sites: ['x'], resume: true }, { query: 'Earlier', sites: ['zhihu'] },
  ]))
  try {
    dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
    expect(host.querySelector<HTMLInputElement>('.source-field input')!.value).toBe('')
    expect(host.querySelectorAll('.source-tabs button[aria-pressed=true]')).toHaveLength(2)
    expect(host.querySelectorAll('.source-repeat')).toHaveLength(2)
    expect(sourceStore.load).not.toHaveBeenCalled()
    click('.source-repeat')
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe('Saved text'))
    const button = host.querySelector<HTMLButtonElement>('.sources-heading .source-new')!
    expect(button.textContent).toContain('新搜索')
    button.focus()
    click('.source-new')
    const input = host.querySelector<HTMLInputElement>('.source-field input')!
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(host.querySelector('.source-results')).toBeNull()
    expect(host.querySelectorAll('.source-tabs button[aria-pressed=true]')).toHaveLength(2)
    expect([...host.querySelectorAll('.source-repeat')].map(el => el.textContent)).toEqual(['Demo', 'Earlier'])
    expect(recentSearches()[0]).toEqual({ query: 'Demo', sites: ['x'] })
    expect(clear).not.toHaveBeenCalled()
    click('.source-repeat')
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe('Saved text'))
    expect(input.value).toBe('Demo')
    expect(siteSearch.start).not.toHaveBeenCalled()
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('loads the entire keyword from history and only saves unseen hits on explicit search', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const rows = Array.from({ length: 143 }, (_, i) => ({
    site: i < 88 ? 'x' as const : 'zhihu' as const, keyword: 'Demo', title: 'Saved ' + i,
    href: i < 88 ? 'https://x.com/old/status/' + i : 'https://www.zhihu.com/question/12/answer/' + i,
    excerpt: 'Saved text ' + i, truncated: i === 1,
  }))
  const load = vi.spyOn(sourceStore, 'load').mockImplementation(async (_, offset = 0) => ({
    items: rows.slice(offset, offset + 40), more: offset + 40 < rows.length,
    remembered: offset === 0 ? rows.length : 0, dismissed: ['https://x.com/i/status/999'],
  }))
  const save = vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  vi.spyOn(sourceStore, 'missing').mockResolvedValue([])
  const detail = vi.spyOn(siteSearch, 'post')
  const question = vi.spyOn(siteSearch, 'question').mockResolvedValue(undefined)
  const checks = new Set<string>()
  const fresh = { href: 'https://x.com/new/status/1000', title: 'New', excerpt: 'New hit' }
  vi.mocked(siteSearch.poll).mockImplementation(async site => {
    if (!checks.has(site)) { checks.add(site); return '{"status":"connected"}' }
    if (site === 'zhihu') return JSON.stringify({ status: 'ready', items: [rows[142]] })
    return JSON.stringify({ status: 'ready', items: [
      { ...fresh, href: 'https://x.com/renamed/status/11' },
      { ...fresh, href: 'https://x.com/deleted/status/999' }, fresh,
    ] })
  })
  saveSearches([{ query: 'Demo', sites: ['x', 'zhihu'] }])
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const count = () => host.querySelector('.source-cached')?.textContent
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    await vi.waitFor(() => expect(count()).toContain('143/143'))
    expect(load.mock.calls.map(call => call[1])).toEqual([0, 40, 80, 120])
    expect(host.querySelector('.source-tabs')?.textContent).toContain('知乎 55')
    expect(host.querySelector('.source-pages')).toBeNull()
    click('.source-tabs button:last-child')
    const list = host.querySelector<HTMLElement>('.source-list')!
    Object.defineProperties(list, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => list.querySelectorAll('.source-row').length * 100 },
    })
    const scroll = (to: number) => {
      list.scrollTop = to
      afterUiEvent(() => list.dispatchEvent(new Event('scroll')))
    }
    click('.source-row:nth-child(17) button')
    const reading = host.querySelector('.source-prose')
    scroll(200)
    expect(list.querySelectorAll('.source-row')).toHaveLength(20)
    scroll(1400)
    expect(list.querySelectorAll('.source-row')).toHaveLength(40)
    expect(list.scrollTop).toBe(1400)
    scroll(3450)
    expect(list.querySelectorAll('.source-row')).toHaveLength(55)
    expect(host.querySelector('.source-prose')).toBe(reading)
    expect(list.querySelectorAll('.source-row')[16].getAttribute('data-active')).toBe('true')
    click('.source-tabs button:first-child')
    expect(list.querySelectorAll('.source-row')).toHaveLength(20)
    expect(list.scrollTop).toBe(0)
    expect(host.querySelector<HTMLInputElement>('.source-field input')?.value).toBe('Demo')
    expect(siteSearch.check).not.toHaveBeenCalled()
    expect(siteSearch.start).not.toHaveBeenCalled()
    expect(detail).not.toHaveBeenCalled()
    expect(host.textContent).not.toContain('历史报告')
    click('.source-tabs button:last-child')
    click('.source-row:nth-child(12) button')
    const article = host.querySelector<HTMLElement>('.source-detail')!
    article.scrollTop = 100
    scroll(600)
    click('.source-field button')
    await vi.waitFor(() => expect(count()).toContain('144/144'))
    expect(load).toHaveBeenCalledTimes(4)
    expect(host.querySelector('.source-detail')).toBe(article)
    expect(article.scrollTop).toBe(100)
    expect(list.scrollTop).toBe(600)
    expect(host.querySelector('.source-tabs [aria-pressed=true]')?.textContent).toContain('知乎')
    expect(host.querySelector('.source-updates')?.textContent).toContain('新增 1 条')
    expect(siteSearch.start).toHaveBeenCalledTimes(2)
    expect(question).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledExactlyOnceWith('Demo', [expect.objectContaining(fresh)])
    click('.source-updates')
    expect(host.querySelector('.source-updates')).toBeNull()
    expect(host.querySelector('.source-prose')?.textContent).toContain('New hit')
    expect(list.scrollTop).toBe(0)
    expect(host.querySelector('.source-row')?.textContent).toContain('New hit')
    expect(host.querySelectorAll('.source-row')[1].textContent).toContain('Saved 0')
    expect(detail).not.toHaveBeenCalled()
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('lets a reader filter unranked sources and load a video only on click', async () => {
  const { start } = fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [], more: false })
  vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const stream = vi.spyOn(siteSearch, 'stream').mockResolvedValue({ urls: ['https://video.twimg.com/sample.mp4'] })
  const checked = new Set<string>()
  vi.mocked(siteSearch.poll).mockImplementation(async site => {
    if (!checked.has(site)) {
      checked.add(site)
      return '{"status":"connected"}'
    }
    return JSON.stringify({ status: 'ready', items: site === 'x' ? [
      { title: 'Video', href: 'https://x.com/user/status/123', excerpt: 'Demo', media: [
        { kind: 'image', url: 'https://pbs.twimg.com/media/figure.jpg' },
        { kind: 'video', index: 1, poster: 'https://pbs.twimg.com/media/poster.jpg' },
      ] },
    ] : [{ title: 'Article', href: 'https://zhuanlan.zhihu.com/p/13', excerpt: 'Different result' }] })
  })
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  const input = host.querySelector('input')!
  input.value = 'Rattle'
  afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  click('.source-field button')
  await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(2))
  await vi.waitFor(() => expect(host.querySelector('.source-cached')?.textContent).toContain('2/2'))
  expect(host.querySelectorAll('.source-row input')).toHaveLength(0)
  expect([...host.querySelectorAll('.source-tabs button')].map(button => button.textContent)).toEqual(['全部 2', 'X 1', '知乎 1'])
  click('.source-tabs button:last-child')
  expect(host.querySelectorAll('.source-row')).toHaveLength(1)
  expect(host.querySelector('.source-prose')?.textContent).toContain('Different result')
  click('.source-tabs button:nth-child(2)')
  expect(host.querySelector('.source-photo img')?.getAttribute('src')).toContain('figure.jpg')
  expect(host.querySelector('.source-video img')?.getAttribute('src')).toContain('poster.jpg')
  expect(stream).not.toHaveBeenCalled()
  expect(host.querySelector('video')).toBeNull()
  click('.source-video button')
  await vi.waitFor(() => expect(host.querySelector('video')?.src).toContain('sample.mp4'))
  expect(start).not.toHaveBeenCalled()
  localStorage.removeItem('onebox.sourceSearch.recent')
})

it('signals completion once after both sites and the final save, never for a filter change, failed site or cancel', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const zhihu = Promise.withResolvers<string>()
  const commit = Promise.withResolvers<void>()
  const canceled = Promise.withResolvers<string>()
  const old = { site: 'x' as const, keyword: 'Demo', title: 'Old', excerpt: 'Saved', href: 'https://x.com/old/status/1' }
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [old], more: false })
  const save = vi.spyOn(sourceStore, 'save').mockImplementation(() => commit.promise)
  vi.spyOn(sourceStore, 'missing').mockResolvedValue([])
  const checking = new Set<string>()
  vi.mocked(siteSearch.check).mockImplementation(async site => { checking.add(site) })
  let phase = 0
  vi.mocked(siteSearch.poll).mockImplementation(async site => {
    if (checking.delete(site)) return '{"status":"connected"}'
    if (phase === 2) return canceled.promise
    if (phase === 1) return site === 'x' ? '{"status":"error"}' : '{"status":"empty"}'
    if (site === 'zhihu') return zhihu.promise
    return JSON.stringify({ status: 'ready', items: [{ ...old, href: 'https://x.com/new/status/2' }] })
  })
  const onActivity = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onActivity, onClose() {}, onInsert: () => false }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  const completions = () => onActivity.mock.calls.filter(([state]) => state === 'ready').length
  try {
    const input = host.querySelector('input')!
    input.value = 'Demo'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    click('.source-field button')
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(onActivity).toHaveBeenLastCalledWith('running')
    expect(host.querySelector('.source-field button[aria-busy=true]')?.textContent).toContain('正在搜索')
    zhihu.resolve('{"status":"empty"}')
    await vi.waitFor(() => expect(host.querySelector('.source-running')).toBeNull())
    expect(completions()).toBe(0)
    commit.resolve()
    await vi.waitFor(() => expect(completions()).toBe(1))
    expect(host.querySelector('.source-field button')?.textContent).toBe('搜索')
    click('.source-tabs button:last-child')
    expect(completions()).toBe(1)
    phase = 1
    click('.source-field button')
    await vi.waitFor(() => expect(onActivity).toHaveBeenLastCalledWith('failed'))
    expect(completions()).toBe(1)
    phase = 2
    click('.source-field button')
    await vi.waitFor(() => expect(host.querySelector('.source-running button')).toBeTruthy())
    click('.source-running button')
    canceled.resolve('{"status":"empty"}')
    expect(onActivity.mock.calls.at(-1)?.[0]).toBeUndefined()
    expect(completions()).toBe(1)
  } finally {
    commit.resolve()
    zhihu.resolve('{"status":"empty"}')
    canceled.resolve('{"status":"empty"}')
    localStorage.removeItem('onebox.sourceSearch.recent')
  }
})

it('counts distinct committed results during refresh and reports an unsuccessful write', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const engine = await import('../src/io/research')
  const existing = { site: 'official' as const, keyword: 'Demo', title: page.title, href: page.url, excerpt: page.text }
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [existing], more: false })
  const commit = Promise.withResolvers<void>()
  const save = vi.spyOn(sourceStore, 'save').mockImplementationOnce(() => commit.promise)
    .mockRejectedValueOnce(new Error('search cache full'))
  vi.spyOn(engine, 'searchOfficial').mockImplementation(async (_, __, publish) => {
    publish(page)
    publish(thread)
    publish({ ...thread, url: 'https://example.org/another' })
  })
  const host = document.body.appendChild(document.createElement('div'))
  const onActivity = vi.fn()
  dispose = render(() => createComponent(SourceSearch, { siteSearch: false, onActivity, onClose() {}, onInsert: () => false }), host)
  try {
    const input = host.querySelector('input')!
    input.value = 'Demo'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-field button')!.click())
    await vi.waitFor(() => expect(host.querySelector('.source-cached')?.textContent).toContain('1/3'))
    expect(save).toHaveBeenCalledTimes(2)
    expect(onActivity).toHaveBeenLastCalledWith('running')
    expect(host.querySelector('[role=alert]')?.textContent).toContain('搜索缓存已满')
    commit.resolve()
    await vi.waitFor(() => expect(host.querySelector('.source-cached')?.textContent).toContain('2/3'))
    expect(onActivity).toHaveBeenLastCalledWith('failed')
  } finally {
    commit.resolve()
    localStorage.removeItem('onebox.sourceSearch.recent')
  }
})

it('silently deletes only the right-clicked result and keeps it hidden on refresh', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const engine = await import('../src/io/research')
  const ipc = await import('../src/io/invoke')
  const wait = Promise.withResolvers<void>()
  vi.spyOn(engine, 'searchOfficial').mockImplementation(async (_, __, publish) => {
    await wait.promise
    publish(page)
  })
  const cached = [page, thread].map(p => ({ site: 'official', title: p.title, href: p.url, excerpt: p.text }))
  const native = vi.spyOn(ipc, 'invoke').mockResolvedValue({ items: cached, dismissed: [] })
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: false, onClose() {}, onInsert: () => false }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  const type = (text: string) => {
    const input = host.querySelector('input')!
    input.value = text
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  const remove = (index: number) => {
    const target = host.querySelectorAll('.source-row button')[index]
    expect(afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu',
      { bubbles: true, cancelable: true, clientX: 123, clientY: 45 })))).toBe(false)
    expect(host.querySelector('.source-context-menu')?.textContent).toBe('删除')
    click('.source-context-menu [role=menuitem]')
  }
  try {
    type('Rattle')
    click('.source-field button')
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(2))
    type('different draft')
    remove(0)
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(1))
    await vi.waitFor(() => expect(native).toHaveBeenCalledWith('source_store', { request: {
      action: 'dismiss', term: 'rattle', rows: [{ site: 'official', permalink: page.url }], hidden: true,
    } }))
    wait.resolve()
    await vi.waitFor(() => expect(host.querySelector('.source-running')).toBeNull())
    expect(host.querySelector('.source-prose')?.textContent).toContain(thread.text)
    expect(host.querySelector('.source-cached')?.textContent).toContain('1/1')
    expect(host.querySelector('.source-save-status')).toBeNull()
    native.mockResolvedValue({ items: cached, dismissed: [page.url] })
    type('Rattle')
    click('.source-field button')
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(1))
    expect(host.querySelector('.source-prose')?.textContent).toContain(thread.text)
    remove(0)
    await vi.waitFor(() => expect(host.querySelector('.source-row')).toBeNull())
    expect(host.querySelector('.source-save-status')).toBeNull()
  } finally {
    wait.resolve()
    localStorage.removeItem('onebox.sourceSearch.recent')
  }
})

it('skips a dismissed cached page and leaves a platform filter when its last hit is deleted', async () => {
  fixture().state.loggedIn = false
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const x = { site: 'x' as const, keyword: 'demo', title: 'Demo', excerpt: 'test', href: 'https://x.com/name/status/123' }
  const load = vi.spyOn(sourceStore, 'load')
    .mockResolvedValueOnce({ items: [x], more: true, dismissed: ['https://x.com/i/status/123'] })
    .mockResolvedValue({ items: [
      { ...x, href: 'https://x.com/author/status/124' },
      { ...x, site: 'zhihu', excerpt: 'Other answer', href: 'https://www.zhihu.com/question/1/answer/2' },
    ], more: false })
  vi.spyOn(sourceStore, 'dismiss').mockResolvedValue(undefined)
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    const input = host.querySelector('input')!
    input.value = 'demo'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    click('.source-field button')
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(2))
    expect(load.mock.calls.map(call => call[1])).toEqual([0, 1])
    click('.source-tabs button:nth-child(2)')
    expect(host.querySelectorAll('.source-row')).toHaveLength(1)
    afterUiEvent(() => host.querySelector('.source-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    click('.source-context-menu button')
    expect(host.querySelector('.source-tabs button[aria-pressed=true]')?.textContent).toContain('全部 1')
    expect(host.querySelector('.source-prose')?.textContent).toContain('Other answer')
  } finally { localStorage.removeItem('onebox.sourceSearch.recent') }
})

it('restores photos and posters from saved links without persisting playback URLs or fetching video', async () => {
  fixture().state.loggedIn = false
  const ipc = await import('../src/io/invoke')
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const { saveSearches } = await import('../src/io/siteSearch')
  const stream = vi.spyOn(siteSearch, 'stream')
  const native = vi.spyOn(ipc, 'invoke').mockResolvedValue([])
  const photo = 'https://pic1.zhimg.com/photo.jpg'
  const poster = 'https://pic1.zhimg.com/cover.jpg'
  await sourceStore.save('Rattle', [
    { site: 'zhihu', keyword: 'Rattle', title: 'Demo', excerpt: 'Video', href: 'https://www.zhihu.com/question/12/answer/34', media: [
      { kind: 'image', url: photo + '?token=private' },
      { kind: 'video', index: 1, poster: poster + '?token=private', stream: 'https://video.zhihu.com/private.mp4' },
    ] },
    { site: 'official', keyword: 'Rattle', title: 'Demo', excerpt: 'Official', href: page.url, media: [
      { kind: 'video', index: 1, poster: 'https://example.org/poster.jpg', page: 'https://example.org/demo.mp4' },
    ] },
  ])
  const args = native.mock.calls.find(call => call[0] === 'source_store')![1] as { request: { rows: { item: unknown }[] } }
  expect(JSON.stringify(args)).not.toContain('private')
  native.mockResolvedValue({ items: [args.request.rows[0].item], dismissed: [] })
  saveSearches([{ query: 'Rattle', sites: ['zhihu'], official: true }])
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  await vi.waitFor(() => expect(host.querySelectorAll('.source-thumbnails img')).toHaveLength(2))
  expect(native).toHaveBeenLastCalledWith('source_store', { request: expect.objectContaining({
    action: 'load', search: expect.objectContaining({ sites: ['zhihu'] }),
  }) })
  expect(siteSearch.check).not.toHaveBeenCalled()
  expect(host.querySelector('.source-photo img')?.getAttribute('src')).toBe(photo)
  expect(host.querySelector('.source-video img')?.getAttribute('src')).toBe(poster)
  expect(host.querySelector('video')).toBeNull()
  expect(stream).not.toHaveBeenCalled()
  localStorage.removeItem('onebox.sourceSearch.recent')
})

it('sorts hits by meaning, narrows the search to the chosen one and deletes many at once', async () => {
  fixture()
  const { default: SourceSearch } = await import('../src/ui/SourceSearch')
  const { sourceStore } = await import('../src/io/sourceStore')
  const senses = await import('../src/io/sourceSenses')
  const turns = await import('../src/io/structuredTurn')
  const row = (id: number, title: string) => ({ site: 'zhihu' as const, keyword: 'NSH', title, excerpt: 'NSH ' + title,
    href: 'https://www.zhihu.com/question/12/answer/' + id })
  const rows = [row(1, '框架一'), row(2, '框架二'), row(3, '同人文一'), row(4, '同人文二'), row(5, '同人文三'), row(6, '贷款广告'), row(7, '框架三')]
  vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: rows, more: false, remembered: 7, dismissed: [], senses: { [rows[6].href]: '原生 UI 框架' } })
  vi.spyOn(sourceStore, 'missing').mockResolvedValue([])
  vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const dismiss = vi.spyOn(sourceStore, 'dismiss').mockResolvedValue(undefined)
  const store = vi.spyOn(sourceStore, 'sort').mockResolvedValue(undefined)
  vi.spyOn(ai, 'account').mockResolvedValue({} as never)
  vi.spyOn(turns, 'preferredModel').mockResolvedValue({} as never)
  const turn = vi.spyOn(turns, 'structuredTurn').mockResolvedValue({ groups: [
    { label: '同人文', query: 'NSH 同人文', ids: [3, 4, 5] }, { label: '原生 UI 框架', query: 'NSH Rust UI', ids: [1, 2, 99] }, { label: '', query: '', ids: [6] }] })
  const { saveSearches } = await import('../src/io/siteSearch')
  saveSearches([{ query: 'NSH', sites: ['zhihu'] }])
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const titles = () => [...host.querySelectorAll('.source-row strong')].map(node => node.textContent)
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes(text))!
  const click = (text: string) => afterUiEvent(() => button(text).click())
  try {
    await vi.waitFor(() => expect(button('同人文 3')).toBeTruthy())
    // Known hits are not sent again, and their meanings are offered for reuse.
    const sent = JSON.parse(turn.mock.calls[0][1])
    expect(sent.results).toHaveLength(6)
    expect(sent.meanings).toEqual(['原生 UI 框架'])
    expect(store).toHaveBeenCalledTimes(1)
    // Irrelevant hits are out of the way without being deleted.
    expect(titles()).toEqual(['框架一', '框架二', '同人文一', '同人文二', '同人文三', '框架三'])
    click('无关 1')
    expect(titles()).toEqual(['贷款广告'])
    expect(senses.keptSense('nsh')).toBeUndefined()
    click('原生 UI 框架 3')
    expect(titles()).toEqual(['框架一', '框架二', '框架三'])
    expect(senses.keptSense('nsh')).toEqual({ label: '原生 UI 框架', query: 'NSH Rust UI' })

    click('删除其余 4 条')
    expect(dismiss.mock.calls[0][1].map(item => item.title)).toEqual(['同人文一', '同人文二', '同人文三', '贷款广告'])
    expect(host.querySelector('.source-senses')).toBeNull()
    click('撤销')
    expect(dismiss).toHaveBeenLastCalledWith('NSH', expect.arrayContaining([rows[2]]), false)
    expect(button('同人文 3')).toBeTruthy()

    click('全部意思')
    expect(senses.keptSense('nsh')).toBeUndefined()
    click('批量删除')
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>('.source-row input')]
    afterUiEvent(() => boxes()[0].click())
    afterUiEvent(() => boxes()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })))
    expect(boxes().map(box => box.checked)).toEqual([true, true, true, false, false, false])
    click('删除 3 条')
    expect(titles()).toEqual(['同人文二', '同人文三', '框架三'])
    expect(boxes()).toHaveLength(0)

    // The chosen meaning, not the bare keyword, is searched for first.
    click('原生 UI 框架 1')
    vi.mocked(siteSearch.start).mockClear()
    click('按「原生 UI 框架」重新搜索')
    await vi.waitFor(() => expect(vi.mocked(siteSearch.start).mock.calls[0]?.[1]).toBe('NSH Rust UI'))
  } finally {
    localStorage.removeItem('onebox.sourceSearch.recent')
    localStorage.removeItem('onebox.source-senses')
  }
})
