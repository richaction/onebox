import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { candidates, defaultAccounts, editAccounts, fitTexts, followed, parseAccounts, readItems, xSlot, type Timeline } from '../src/core/xBrief'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { createXBriefs, xSource, type XBriefs } from '../src/io/xBrief'
import DailyNewsPanel from '../src/ui/DailyNews'
import { afterUiEvent } from './uiEvents'

const now = new Date(2026, 11, 23, 9).getTime()
const hour = 3600000
const none = { added: [], removed: [], weights: {} }
const body = (text: string) => text + ' with enough words to be worth reading'
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 1000): Timeline => ({ handle, name: handle, followers,
  posts: posts.map((post, i) => ({ id: handle.length + '' + i, text: body(handle + ' post ' + i), at: now - hour, likes: 10, ...post })) })

let dispose: (() => void) | undefined
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { dispose?.(); dispose = undefined; vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

it('starts a new brief at eight in the morning', () => {
  const at = (day: number, h: number) => new Date(2026, 11, day, h).getTime()
  expect(xSlot(at(23, 9))).toBe(at(23, 8))
  expect(xSlot(at(23, 7))).toBe(at(22, 8))
})

it('keeps the day\'s own posts, drops ads, repeats and earlier picks, and joins threads', () => {
  const rows = candidates([
    line('alice', [{ id: '1', text: body('A new open source editor') }, { id: '2', parent: '1', text: 'It is written in Rust.' },
      { id: '3', at: now - 30 * hour }, { id: '4', text: body('GIVEAWAY use code SAVE20') }, { id: '5', text: 'gm' }, { id: '6', sensitive: true }, { id: '7' }]),
    line('bob', [{ id: '8', text: body('A new open source editor') + '!', likes: 1 }]),
  ], now, {}, new Set(['7']))
  expect(rows.map(row => row.id)).toEqual(['1'])
  expect(rows[0].text).toContain('It is written in Rust.')
  expect(rows[0].url).toBe('https://x.com/alice/status/1')
})

it('lifts the breakout post of a small account, limits each account and follows ratings', () => {
  const usual = Array.from({ length: 5 }, (_, i) => ({ id: '9' + i, at: now - 50 * hour, likes: 10 }))
  const small = line('small', [{ id: '1', likes: 300 }, ...usual], 2000)
  const big = line('large', [0, 1, 2, 3, 4].map(i => ({ id: '2' + i, likes: 900, text: body(['compiler', 'database', 'keyboard', 'satellite', 'telescope'][i].repeat(5)) })), 900000)
  const order = (weights = {}) => candidates([big, small], now, weights).map(row => row.handle)
  expect(order()).toEqual(['small', 'large', 'large', 'large'])
  expect(candidates([small], now)[0].boost).toBe(30)
  expect(order({ small: -3, large: 3 })[0]).toBe('large')
})

it('lets short posts leave their share of the request to long ones', () => {
  const posts = ['a', 'b'.repeat(100), 'c'.repeat(100)].map(text => ({ text })) as never
  expect(fitTexts(posts, 300).map(text => text.length)).toEqual([1, 100, 100])
  const cut = fitTexts(posts, 101)
  expect(cut[0]).toBe('a')
  expect(cut[1]).toBe('b'.repeat(50) + ' [cut by Onebox]')
})

it('stores only changes to the built-in accounts', () => {
  expect(defaultAccounts).toHaveLength(100)
  expect(new Set(defaultAccounts.map(name => name.toLowerCase())).size).toBe(100)
  const { handles, invalid } = parseAccounts('@one\nhttps://x.com/two/\nONE, not-a-handle')
  expect([handles, invalid]).toEqual([['one', 'two'], ['not-a-handle']])
  const edited = editAccounts(none, [...defaultAccounts.slice(1), 'one'])
  expect(edited).toEqual({ added: ['one'], removed: [defaultAccounts[0]], weights: {} })
  expect(followed(edited)).toEqual([...defaultAccounts.slice(1), 'one'])
})

const item = { ids: [1], kind: 'tool', title: '新的开源编辑器', overview: '作者发布了一个用 **Rust** 编写的编辑器。', points: ['支持 Markdown'], reason: '可以直接参考实现。', action: '下载试用。' }
it('accepts only Chinese items that cite supplied posts, each once', () => {
  const posts = candidates([line('alice', [{ id: '1' }])], now)
  const items = readItems({ items: [item, item, { ...item, ids: [9] }, { ...item, title: 'English' }] }, posts)!
  expect(items).toHaveLength(1)
  expect(items[0].posts[0].id).toBe('1')
  expect(readItems({}, posts)).toBeUndefined()
})

function mount(signedIn = true) {
  let emit!: (event: AiEvent) => void
  vi.spyOn(newsFeed, 'load').mockRejectedValue(new Error('offline'))
  vi.spyOn(ai, 'events').mockImplementation(async handler => { emit = handler; return () => {} })
  vi.spyOn(ai, 'account').mockResolvedValue((signedIn ? { type: 'chatgpt', email: 'user@example.org', planType: 'plus' } : null) as never)
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'm', isDefault: true, supportedReasoningEfforts: [] }] as never)
  vi.spyOn(ai, 'newThread').mockResolvedValue('t')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined as never)
  const start = vi.spyOn(ai, 'start').mockImplementation(async () => {
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { id: 'i', type: 'agentMessage', text: JSON.stringify({ items: [item] }) } } } as never)
      emit({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } } as never)
    })
    return 'u'
  })
  const host = document.body.appendChild(document.createElement('div'))
  const open = vi.fn()
  let x!: XBriefs
  let news!: DailyNews
  localStorage.setItem('onebox.daily-news.tab', 'x')
  localStorage.setItem('onebox.x-accounts', JSON.stringify(editAccounts(none, ['alice', 'bob', 'carol'])))
  dispose = render(() => {
    news = createDailyNews()
    x = createXBriefs()
    return createComponent(DailyNewsPanel, { news, x, visible: true, back() {}, open, explore() {} })
  }, host)
  return { host, open, start, x: () => x }
}
const timelines = (...known: string[]) => vi.spyOn(xSource, 'timeline').mockImplementation(async handle => {
  if (!known.includes(handle)) throw new Error('X account unavailable')
  return JSON.stringify(line(handle, [{ id: '1' + handle.length }]))
})

it('shows the brief with its originals, and says how many accounts could be read', async () => {
  timelines('alice', 'bob')
  const { host, open, start, x } = mount()
  await vi.waitFor(() => expect(host.querySelector('article[data-x-post]')).toBeTruthy())
  expect(start.mock.calls[0][1]).not.toContain('user@example')
  expect(start.mock.calls[0][4]).toEqual({ purpose: 'posts' })
  expect(host.textContent).toContain('已读取 2 / 3 个账号')
  expect(host.querySelector('article strong')?.textContent).toBe('Rust')
  expect(host.querySelector('.x-original')).toBeNull()
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  const { handle, url, text } = x().latest()!.items[0].posts[0]
  expect(host.querySelector('.x-original')?.textContent).toContain(text)
  afterUiEvent(() => host.querySelector<HTMLElement>('.x-original a')!.click())
  expect(open).toHaveBeenCalledWith(url)
  afterUiEvent(() => host.querySelector<HTMLElement>('.x-rating button')!.click())
  expect(x().accounts().weights).toEqual({ [handle]: 1 })
  expect(x().unread()).toBe(false)
  afterUiEvent(() => host.querySelectorAll<HTMLElement>('[role=tab]')[0].click())
  expect(host.querySelector('article[data-x-post]')).toBeNull()
})

it('never passes a failed fetch off as a quiet day', async () => {
  timelines()
  const { host, start, x } = mount()
  await vi.waitFor(() => expect(x().status()).toBe('failed'))
  expect(x().latest()).toBeUndefined()
  expect(start).not.toHaveBeenCalled()
  expect(host.textContent).toContain('暂时无法获取最新一期')
})

it('reads nothing while signed out of ChatGPT', async () => {
  const load = timelines('alice')
  const { host, x } = mount(false)
  await vi.waitFor(() => expect(x().status()).toBe('signedOut'))
  expect(load).not.toHaveBeenCalled()
  expect(host.querySelector('.daily-gpt button')).toBeTruthy()
})
