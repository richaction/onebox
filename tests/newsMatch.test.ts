import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { pace, topicPages } from '../src/io/newsAnalysis'
import { newsKey } from '../src/io/newsArchive'
import DailyNewsPanel from '../src/ui/DailyNews'

const now = new Date(2026, 11, 22, 12, 30).getTime()
const link = 'https://www.zhihu.com/question/423'
let dispose = () => {}
let news: DailyNews
pace.pause = 0

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => JSON.stringify({ data: [feed === 'zhihu'
    ? { title: '本应研发芯片的智能体在做什么？', link, detail: '一项由研究人员开展的新实验有了最新进展。' }
    : { title: '内部AI给自己办婚礼', link: 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent('内部AI给自己办婚礼'), rank: 1 }] }))
  const account = vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'test' })
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'first', isDefault: true }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  const listeners = new Set<(event: AiEvent) => void>()
  vi.spyOn(ai, 'events').mockImplementation(async fn => { listeners.add(fn); return () => listeners.delete(fn) })
  const emit = (event: AiEvent) => listeners.forEach(fn => fn(event))
  const start = vi.spyOn(ai, 'start').mockImplementation(async threadId => {
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId, turnId: 'turn', item: { id: 'msg', type: 'agentMessage', text: '{"groups":[{"ids":[0,1]},{"ids":[99,0]}]}' } } })
      emit({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } })
    })
    return 'turn'
  })
  const read = vi.spyOn(topicPages, 'read').mockImplementation(async url => JSON.stringify({ status: 'ready', items: [
    { title: '本应研发芯片的智能体在做什么？ · 甲', href: (url.includes('/question/') ? url : link) + '/answer/1', excerpt: '它们在筹备一场婚礼。', metrics: { votes: 90 } }] }))
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(() => {
    news = createDailyNews()
    return createComponent(DailyNewsPanel, { news, visible: true, back() {}, open() {} })
  }, host)
  return { start, read, account, emit, host }
}

afterEach(() => {
  dispose()
  vi.restoreAllMocks()
  for (const key of [newsKey, newsKey + '.read']) localStorage.removeItem(key)
  document.body.replaceChildren()
})

it('joins headlines about one event with a single request, and reads that event once', async () => {
  const { start, read } = fixture()
  await vi.waitFor(() => expect(news.editions()[0]?.stories[0]?.analysis?.replies).toHaveLength(1))
  expect(news.editions()[0].stories).toHaveLength(1)
  expect(news.editions()[0].stories[0].listings).toHaveLength(2)
  expect(read.mock.calls).toEqual([[link, false]])
  // Nothing but the headlines goes to GPT, and only for this.
  expect(start).toHaveBeenCalledTimes(1)
  expect(start.mock.calls[0][4]).toEqual({ purpose: 'match' })
  expect(start.mock.calls[0][1]).not.toMatch(/user@example\.org|婚礼。/)
  await news.matching.start()
  expect(start).toHaveBeenCalledTimes(1)
})

it.each([['signed out', null], ['offline', new Error('offline')]])('reads the answers all the same while GPT is %s', async (_, reply) => {
  const { account, start, host } = fixture()
  if (reply) account.mockRejectedValue(reply)
  else account.mockResolvedValue(null)
  await vi.waitFor(() => expect(host.querySelectorAll('.daily-reply')).toHaveLength(1))
  expect(start).not.toHaveBeenCalled()
})

it.each([['401 Unauthorized', 'expired'], ['429 usage limit reached', 'limited'], ['timeout', 'ready']])('does not repeat a request that failed with %s', async (reason, state) => {
  const { start, host } = fixture()
  start.mockRejectedValue(new Error(reason))
  await vi.waitFor(() => expect(host.querySelectorAll('.daily-reply')).toHaveLength(1))
  expect(news.session.state()).toBe(state)
  await news.matching.start()
  expect(start).toHaveBeenCalledTimes(1)
})
