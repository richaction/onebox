import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { topicSummary } from '../src/core/dailyNews'
import DailyNewsPanel from '../src/ui/DailyNews'
import { afterUiEvent } from './uiEvents'

const now = new Date(2026, 11, 22, 12, 30).getTime()
const href = 'https://x.com/example/status/1234'
const generated = { title: '新芯片进入测试', summary: '新款芯片进入公开测试，首批测试结果将在下月公布。', source: href }
const makeHot = (title: string) => JSON.stringify({ data: [{ detail: title, link: href, created: now }] })
const site = 'https://www.zhihu.com/question/423'
const question = JSON.stringify({ data: [{ title: '新发现', link: site, detail: '一项由研究人员开展的新实验有了最新进展。' }] })
let dispose: () => void
let news: DailyNews

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.spyOn(newsFeed, 'load').mockImplementation(async f => f === 'x' ? makeHot('芯片测试') : f === 'zhihu' ? question : '')
  const account = vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'test' })
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'first', isDefault: true }, { model: 'preferred' }])
  localStorage.setItem('onebox.ai.model', 'preferred')
  const listeners = new Set<(event: AiEvent) => void>()
  vi.spyOn(ai, 'events').mockImplementation(async fn => { listeners.add(fn); return () => listeners.delete(fn) })
  const emit = (event: AiEvent) => listeners.forEach(fn => fn(event))
  let id = 0
  vi.spyOn(ai, 'newThread').mockImplementation(async () => 'brief-' + ++id)
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  const login = vi.spyOn(ai, 'login').mockResolvedValue('gpt')
  const start = vi.fn<typeof ai.start>().mockResolvedValue('turn')
  const match = vi.fn((_input: string): { ids: number[] }[] => [])
  vi.spyOn(ai, 'start').mockImplementation(async (...args) => {
    if (args[4]?.purpose !== 'match') return start(...args)
    const threadId = args[0]
    const groups = match(args[1])
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId, turnId: 'turn',
        item: { id: 'msg', type: 'agentMessage', text: JSON.stringify({ groups }) } } })
      emit({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } })
    })
    return 'turn'
  })
  const finish = (stories: unknown[]) => {
    const threadId = 'brief-' + id
    emit({ method: 'item/completed', params: { threadId, turnId: 'turn',
      item: { id: 'msg', type: 'agentMessage', text: JSON.stringify({ stories }) } } })
    emit({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } })
  }
  const mount = () => {
    const host = document.body.appendChild(document.createElement('div'))
    dispose = render(() => {
      news = createDailyNews()
      return createComponent(DailyNewsPanel, { news, visible: true, back() {}, open() {}, explore() {} })
    }, host)
    return host
  }
  return { mount, start, match, finish, account, emit, login }
}

afterEach(() => {
  dispose?.()
  vi.restoreAllMocks()
  for (const key of ['onebox.ai.model', 'onebox.daily-news.v3', 'onebox.daily-news.v3.read']) localStorage.removeItem(key)
  document.body.replaceChildren()
})

it('uses the selected GPT model and caches attributed summaries, preserving the original search keyword', async () => {
  const { mount, start, finish } = fixture()
  const host = mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  const [, input, model,, config] = start.mock.calls[0]
  expect(model).toBe('preferred')
  expect(config).toEqual({ purpose: 'briefing' })
  expect(input).not.toContain('user@example.org')
  const batch = JSON.parse(input).stories
  const id = batch.findIndex((row: { listings: {feed: string}[] }) => row.listings[0].feed === 'x')
  finish([{ id, ...generated }, { id: 1 - id, ...generated, title: '新实验取得进展', source: '' }])
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
  const post = () => news.editions()[0].stories.find(s => s.listings[0].feed === 'x')!
  const story = post()
  expect(story.listings[0].title).toBe('芯片测试')
  expect(topicSummary(story, story.listings[0])).toBe(generated.summary)
  expect(host.querySelector('article[data-story^="x:"] h3')?.textContent).toContain(generated.title)
  expect(host.querySelector('a[href="' + href + '"]')).toBeTruthy()
  dispose()
  mount()
  await news.digest.start()
  expect(start).toHaveBeenCalledTimes(1)
  expect(post().digest).toEqual(generated)
})

it('does not block the feed while signed out and retries only unsupported outputs', async () => {
  const { mount, start, finish, account, login, emit } = fixture()
  account.mockResolvedValueOnce(null)
  const host = mount()
  await vi.waitFor(() => expect(news.digest.status()).toBe('signedOut'))
  expect(host.querySelectorAll('.daily-story')).toHaveLength(2)
  expect(start).not.toHaveBeenCalled()
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-gpt button')!.click())
  await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1))
  emit({ method: 'account/login/completed', params: { success: true, loginId: 'gpt' } })
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  finish([{ id: 0, title: '', summary: '', source: '' }, { id: 1, ...generated, source: 'https://x.com.evil.org/user/status/34' }])
  await vi.waitFor(() => expect(news.digest.status()).toBe('failed'))
  expect(news.editions()[0].stories.find(s => s.listings[0].feed === 'x')!.digest).toBeNull()
  expect(host.textContent).not.toContain(generated.title)
  expect(host.querySelector('.daily-gpt')).toBeNull()
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-more')!.click())
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-menu button:last-child')!.click())
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  expect(JSON.parse(start.mock.calls[1][1]).stories).toHaveLength(1)
  finish([{ id: 0, ...generated }])
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
})

it('does not attach late results to a replacement headline or run two batches concurrently', async () => {
  const { mount, start, finish } = fixture()
  mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  vi.spyOn(newsFeed, 'load').mockImplementation(async f => f === 'x' ? makeHot('体育赛事') : '')
  news.refresh()
  await vi.waitFor(() => expect(news.editions()[0].stories.some(s => s.listings[0].title === '体育赛事')).toBe(true))
  expect(start).toHaveBeenCalledTimes(1)
  finish([{ id: 0, ...generated }, { id: 1, ...generated }])
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
  expect(news.editions()[0].stories.find(s => s.listings[0].title === '体育赛事')!.digest).toBeUndefined()
})

it('saves each completed batch and resumes only missing summaries after restarting', async () => {
  const { mount, start, finish } = fixture()
  const data = Array.from({ length: 13 }, (_, i) => ({ detail: '新闻' + i, link: href + i, created: now }))
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => feed === 'x' ? JSON.stringify({ data }) : '')
  mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(JSON.parse(start.mock.calls[0][1]).stories).toHaveLength(12)
  finish(data.slice(0, 12).map((_, id) => ({ id, ...generated })))
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  expect(news.editions()[0].stories.filter(s => s.digest)).toHaveLength(12)
  dispose()
  await vi.waitFor(() => expect(ai.stop).toHaveBeenCalledWith('brief-2', 'turn'))
  mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3))
  expect(JSON.parse(start.mock.calls[2][1]).stories).toHaveLength(1)
  finish([{ id: 0, ...generated }])
  await vi.waitFor(() => expect(news.editions()[0].stories.filter(s => s.digest)).toHaveLength(13))
})

it('prioritizes original X posts and also summarizes fresh material outside the combined cutoff', async () => {
  const { mount, start, finish } = fixture()
  const rows = Array.from({ length: 100 }, (_, i) => ({ title: '话题' + i, link: site + i }))
  vi.spyOn(newsFeed, 'load').mockImplementation(async f => f === 'x' ? makeHot('芯片测试') : JSON.stringify({ data: rows }))
  mount()
  for (let i = 1; i <= 9; i++) {
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(i))
    const batch = JSON.parse(start.mock.calls[i - 1][1]).stories
    if (i === 1) expect(batch[0].listings[0]).toMatchObject({ url: href, at: new Date(now).toISOString() })
    finish(batch.map(({ id }: { id: number }) => ({ id, ...generated })))
  }
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
  expect(news.editions()[0].stories).toHaveLength(100)
  expect(news.editions()[0].extra?.[0].digest).toEqual(generated)
})

it('continues after a broken batch and can fill only the missing summaries from More', async () => {
  const { mount, start, finish } = fixture()
  const data = Array.from({ length: 13 }, (_, i) => ({ detail: '新闻' + i, link: href + i, created: now }))
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => feed === 'x' ? JSON.stringify({ data }) : '')
  start.mockRejectedValueOnce(new Error('timeout'))
  const host = mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  expect(host.querySelector('.daily-gpt')).toBeNull()
  finish([{ id: 0, ...generated }])
  await vi.waitFor(() => expect(news.digest.status()).toBe('failed'))
  expect(host.querySelector('.daily-gpt')).toBeNull()
  expect(host.querySelectorAll('.daily-story')).toHaveLength(13)
  expect(news.editions()[0].stories[12].digest).toEqual(generated)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-more')!.click())
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-menu button:last-child')!.click())
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3))
  expect(JSON.parse(start.mock.calls[2][1]).stories).toHaveLength(12)
  finish(data.slice(0, 12).map((_, id) => ({ id, ...generated })))
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
})

it('translates posts without enough context, then joins the same event across languages once', async () => {
  const { mount, start, match, finish } = fixture()
  const english = 'AI agents were supposed to be working on computer chips'
  const query = '内部AI给自己办婚礼'
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => feed === 'x' ? makeHot(english)
    : feed === 'zhihu' ? question : JSON.stringify({ data: [{ title: query, link: 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent(query), rank: 1 }] }))
  match.mockImplementation(input => {
    const { stories } = JSON.parse(input) as { stories: { id: number; titles: string[] }[] }
    const find = (text: string) => stories.find(story => story.titles.some(title => title.includes(text)))!.id
    return [{ ids: [find('本应研发芯片'), find(query)] }, { ids: [99, 0] }]
  })
  const host = mount()
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  const batch: { id: number; listings: { feed: string }[] }[] = JSON.parse(start.mock.calls[0][1]).stories
  finish(batch.map(({ id, listings }) => listings[0].feed === 'zhihu' ? { id, ...generated, source: '', translation: '' }
    : { id, title: '', summary: '', source: '', translation: listings[0].feed === 'x' ? '智能体本应研发芯片' : '' }))
  await vi.waitFor(() => expect(news.digest.status()).toBe('idle'))
  expect(match).toHaveBeenCalledTimes(1)
  expect(news.editions()[0].stories).toHaveLength(2)
  const joined = news.editions()[0].stories.find(story => story.listings.length === 2)!
  expect(joined.translation).toBe('智能体本应研发芯片')
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-filters [data-feed=x]')!.click())
  expect(host.querySelector('.daily-story h3')?.textContent).toContain('智能体本应研发芯片')
  expect(host.querySelector('.daily-story h3 a')?.getAttribute('title')).toBe(english)
  await news.digest.start()
  expect(start).toHaveBeenCalledTimes(1)
  expect(match).toHaveBeenCalledTimes(1)
})
