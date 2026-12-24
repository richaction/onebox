import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountWeights, candidates, defaultAccounts, editAccounts, findAccounts, fitTexts, followed, mergeAccounts, parseAccounts, readItems, readSince, type Timeline } from '../src/core/xBrief'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { createXBriefs, xSource, xStore, type XBriefs } from '../src/io/xBrief'
import { announceRestore } from '../src/io/newsBackup'
import { addXAccounts } from '../src/ui/AddXAccounts'
import DailyNewsPanel from '../src/ui/DailyNews'
import { afterUiEvent, layStoriesOut, scrollStories } from './uiEvents'

const now = new Date(2026, 11, 23, 9).getTime()
const hour = 3600000
const body = (text: string) => text + ' with enough words to be worth reading'
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 1000): Timeline => ({ handle, name: handle, followers,
  posts: posts.map((post, i) => ({ id: handle.length + '' + i, text: body(handle + ' post ' + i), at: now - hour, likes: 10, ...post })) })

let dispose: (() => void) | undefined
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { dispose?.(); dispose = undefined; vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

it('reads from a little before the previous brief, and at most a day back', () => {
  const previous = (ago: number) => ({ fetched: now - ago * hour }) as never
  expect(readSince(now)).toBe(now - 24 * hour)
  expect(readSince(now, previous(4))).toBe(now - 10 * hour)
  expect(readSince(now, previous(60))).toBe(now - 24 * hour)
  const rows = [line('alice', [{ id: '1', at: now - 12 * hour }, { id: '2', at: now - 2 * hour }])]
  expect(candidates(rows, now, {}, undefined, readSince(now, previous(4))).map(row => row.id)).toEqual(['2'])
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
  const edited = editAccounts([], [...defaultAccounts.slice(1), 'one'], 5)
  expect(edited).toEqual([{ handle: 'one', following: true, by: 'manual', trial: 0, updated: 5 }, { handle: defaultAccounts[0], following: false, by: 'manual', trial: 0, updated: 5 }])
  expect(followed(edited)).toEqual([...defaultAccounts.slice(1), 'one'])
  // Another copy of the list: the newer change of each account wins, and keeps what it does not mention.
  const merged = mergeAccounts([...edited, { handle: 'two', following: true, name: 'Two', updated: 9 }],
    [{ handle: 'ONE', following: false, updated: 7 }, { handle: 'two', following: false, updated: 8 }, { handle: 'two', weight: 1, updated: 10 }])
  expect(followed(merged)).toEqual([...defaultAccounts.slice(1), 'two'])
  expect(merged.find(row => row.handle === 'two')).toEqual({ handle: 'two', following: true, name: 'Two', weight: 1, updated: 10 })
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
  localStorage.setItem('onebox.x-accounts', JSON.stringify(editAccounts([], ['alice', 'bob', 'carol'], 1)))
  dispose = render(() => {
    news = createDailyNews()
    x = createXBriefs(news.session)
    return createComponent(DailyNewsPanel, { news, x, visible: true, back() {}, open, explore() {} })
  }, host)
  return { host, open, start, x: () => x, notify: (event: AiEvent) => emit(event) }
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
  expect(accountWeights(x().accounts())).toEqual({ [handle]: 1 })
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

it('shows originals without GPT and enriches the same brief on sign-in without refetching posts', async () => {
  const load = timelines('alice')
  const { host, x, start, notify } = mount(false)
  await vi.waitFor(() => expect(x().latest()?.items[0].original).toBe(true))
  expect(host.textContent).toContain('alice post')
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  expect(host.querySelector('.x-original')).toBeTruthy()
  expect(host.querySelector('.daily-gpt')).toBeNull()
  expect(start).not.toHaveBeenCalled()
  expect(load).toHaveBeenCalledTimes(3)
  vi.mocked(ai.account).mockResolvedValue({ email: 'user@example.org', plan: 'plus' })
  notify({ method: 'account/login/completed', params: { success: true, loginId: 'id' } })
  await vi.waitFor(() => expect(x().latest()?.items[0].title).toBe(item.title))
  expect(load).toHaveBeenCalledTimes(3)
  expect(start).toHaveBeenCalledOnce()
  expect(host.querySelector('.x-original')?.textContent).toContain('alice post')
  afterUiEvent(() => host.querySelector<HTMLElement>('nav button')!.click())
  await vi.waitFor(() => expect(host.querySelector('h3')?.textContent).toBe(item.title))
})

it('makes three briefs a day without repeating posts, and tells GPT what was covered', async () => {
  timelines('alice', 'bob', 'carol')
  const { host, start, x } = mount()
  await vi.waitFor(() => expect(x().latest()).toBeTruthy())
  const first = x().latest()!
  const noon = new Date(2026, 11, 23, 12, 1).getTime()
  vi.mocked(Date.now).mockReturnValue(noon)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(x().latest()!.slot).toBe(new Date(2026, 11, 23, 12).getTime()))
  const sent = JSON.parse(start.mock.calls[1][1])
  expect(sent.covered).toEqual([item.title])
  expect(sent.posts.map((post: { author: string }) => post.author)).not.toContain('@' + first.items[0].posts[0].handle)
  // The morning brief stays open until the reader moves on.
  await vi.waitFor(() => expect(host.querySelector('.source-updates')).toBeTruthy())
  expect(host.querySelector('nav button')!.getAttribute('aria-pressed')).toBe('true')
  afterUiEvent(() => host.querySelector<HTMLElement>('.source-updates')!.click())
  await vi.waitFor(() => expect(host.querySelectorAll('nav button')[1].getAttribute('aria-pressed')).toBe('true'))
  expect(host.querySelector('.source-updates')).toBeNull()
  afterUiEvent(() => host.querySelector<HTMLElement>('nav button')!.click())
  await vi.waitFor(() => expect(host.querySelector('nav button')!.getAttribute('aria-pressed')).toBe('true'))
  expect(host.querySelector('article')?.getAttribute('data-x-post')).toBe(first.items[0].posts[0].id)
  expect(host.querySelectorAll<HTMLButtonElement>('nav button')[2].disabled).toBe(true)
})

it('finds accounts in whatever is pasted, and nothing that only looks like one', () => {
  const names = (text: string) => findAccounts(text).map(item => item.handle ?? 'post ' + item.post)
  expect(names('https://x.com/dotey?s=21&t=abc')).toEqual(['dotey'])
  expect(names('看看这个 x.com/simonw/status/2135105357316071447/photo/1，还有twitter.com/karpathy。')).toEqual(['simonw', 'karpathy'])
  expect(names('https://x.com/i/status/2135105357316071447')).toEqual(['post 2135105357316071447'])
  expect(names('https://x.com/intent/follow?screen_name=levelsio')).toEqual(['levelsio'])
  expect(names('宝玉\n@dotey\nPrompt Engineer, ex-＠Microsoft\n@DOTEY')).toEqual(['dotey', 'Microsoft'])
  expect(names('me@example.org https://medium.com/@someone netflix.com/title https://x.com/home @user.bsky.social')).toEqual([])
  expect(names('dotey, op7418\nvista8')).toEqual(['dotey', 'op7418', 'vista8'])
  expect(names('这是一段没有账号的话 with words')).toEqual([])
  expect(findAccounts('@dotey https://x.com/dotey')).toEqual([{ handle: 'dotey', sure: true, post: undefined }])
})

it('shows who the pasted accounts are, adds the chosen ones and saves them to the database', async () => {
  vi.spyOn(xStore, 'enabled').mockReturnValue(true)
  localStorage.setItem('onebox.x-accounts', JSON.stringify({ added: ['kept'], removed: [], weights: { theo: -1 } }))
  const saved = vi.spyOn(xStore, 'accounts').mockResolvedValue()
  vi.spyOn(xStore, 'open').mockResolvedValue({ slots: [], recent: [], accounts: [] })
  vi.spyOn(ai, 'account').mockResolvedValue(null as never)
  const profile = vi.spyOn(xSource, 'profile').mockImplementation(async ({ handle, post }) => {
    if (handle === 'missing') throw new Error('X account unavailable')
    return JSON.stringify({ handle: post ? 'author' : handle, name: 'Name of ' + (handle ?? 'author'), followers: 1234, description: 'Bio' })
  })
  let x!: XBriefs
  dispose = render(() => { x = createXBriefs(); return undefined as never }, document.body.appendChild(document.createElement('div')))
  // Accounts kept by an earlier version move into the database first.
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
  expect(saved.mock.calls[0][0].map(row => row.handle)).toEqual(['kept', 'theo'])
  await vi.waitFor(() => expect(localStorage.getItem('onebox.x-accounts')).toBeNull())

  addXAccounts(x)
  const dialog = document.querySelector<HTMLDialogElement>('dialog.x-add')!
  const input = dialog.querySelector('textarea')!
  const rows = () => [...dialog.querySelectorAll<HTMLLabelElement>('.x-found label')]
  const add = dialog.querySelector<HTMLButtonElement>('.ob-button-primary')!
  input.value = '@fresh @missing https://x.com/i/status/77 @OpenAI'
  input.dispatchEvent(new Event('paste'))
  await vi.waitFor(() => expect(rows()).toHaveLength(4))
  await vi.waitFor(() => expect(dialog.textContent).not.toContain('正在查询'))
  expect(rows()[1].textContent).toContain('Name of fresh@fresh · 1,234 粉丝')
  expect(rows().map(row => { const box = row.querySelector('input')!; return [box.checked, box.disabled] }))
    .toEqual([[true, false], [true, false], [false, false], [true, true]])
  expect(add.textContent).toBe('添加 2 个账号')
  add.click()
  expect(followed(x.accounts()).slice(-3).sort()).toEqual(['author', 'fresh', 'kept'])
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  expect(saved.mock.calls[1][0].find(row => row.handle === 'fresh')).toMatchObject({ following: true, name: 'Name of fresh', followers: 1234 })
  expect(dialog.textContent).toContain('已添加 2 个账号')
  expect(profile).toHaveBeenCalledTimes(4)

  input.value = 'https://x.com/missing'
  input.dispatchEvent(new Event('paste'))
  await vi.waitFor(() => expect(rows()[0]?.textContent).toContain('仍可添加'))
  expect(add.disabled).toBe(false)
  dialog.close()
})

it('searches saved briefs, groups what it finds, and returns to the open brief', async () => {
  timelines('alice', 'bob', 'carol')
  const { host, x } = mount()
  await vi.waitFor(() => expect(x().latest()).toBeTruthy())
  const old = { ...x().latest()!.items[0], title: '旧的编辑器新闻' }
  const search = vi.spyOn(xStore, 'search').mockResolvedValue([{ slot: new Date(2026, 11, 20, 18).getTime(), items: [old] }])
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-more')!.click())
  const entry = [...document.querySelectorAll<HTMLElement>('.daily-menu button')].find(button => button.textContent?.includes('搜索 X 历史热点'))!
  afterUiEvent(() => entry.click())
  const form = host.querySelector<HTMLFormElement>('.daily-history')!
  form.querySelector('input')!.value = ' 编辑器 '
  afterUiEvent(() => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  await vi.waitFor(() => expect(host.textContent).toContain('找到 1 条'))
  expect(search).toHaveBeenCalledWith('编辑器')
  expect(host.querySelector('.x-found-brief')?.textContent).toContain('晚报')
  expect(host.querySelector('h3')?.textContent).toBe('旧的编辑器新闻')
  afterUiEvent(() => form.querySelector<HTMLElement>('button[type=button]')!.click())
  await vi.waitFor(() => expect(host.querySelector('h3')?.textContent).toBe(item.title))
  expect(host.querySelector('.daily-history')).toBeNull()
})

it('reads the database again after a backup is restored', async () => {
  vi.spyOn(xStore, 'enabled').mockReturnValue(true)
  vi.spyOn(xStore, 'accounts').mockResolvedValue()
  vi.spyOn(ai, 'account').mockResolvedValue(null as never)
  const load = vi.spyOn(xStore, 'open').mockResolvedValue({ slots: [], recent: [], accounts: [] })
  let x!: XBriefs
  dispose = render(() => { x = createXBriefs(); return undefined as never }, document.body.appendChild(document.createElement('div')))
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1))
  load.mockResolvedValue({ slots: [5], recent: [], accounts: [{ handle: 'restored', following: true, updated: 3 }] })
  announceRestore()
  await vi.waitFor(() => expect(followed(x.accounts())).toContain('restored'))
  expect(x.slots()).toEqual([5])
})

it('returns to the same post after a look at the other tab', async () => {
  timelines('alice')
  layStoriesOut()
  const { host } = mount()
  await vi.waitFor(() => expect(host.querySelector('article[data-x-post]')).toBeTruthy())
  const tab = (i: number) => afterUiEvent(() => host.querySelectorAll<HTMLElement>('[role=tab]')[i].click())
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  scrollStories(host, 70)
  tab(0)
  tab(1)
  expect(host.querySelector('.daily-scroll')!.scrollTop).toBe(70)
  expect(host.querySelector('.x-original')).toBeTruthy()
})
