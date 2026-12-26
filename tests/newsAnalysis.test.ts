import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { brief, newsSlot, readFeed, regroup, storyTitle, topicSummary, type Edition } from '../src/core/dailyNews'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { pace, topicPages } from '../src/io/newsAnalysis'
import { newsKey } from '../src/io/newsArchive'
import { t } from '../src/i18n'
import DailyNewsPanel from '../src/ui/DailyNews'
import { afterUiEvent } from './uiEvents'

const now = new Date(2026, 11, 22, 18, 30).getTime()
const question = 'https://www.zhihu.com/question/42'
const search = (query: string) => 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent(query)
const answer = (id: number, excerpt: string, votes = 0) => ({ title: '员工替公司贷款，债务该如何处理？ · 答主' + id, href: `${question}/answer/${id}`, excerpt, metrics: { votes } })
const answers = [answer(1, '合同是员工自己签的，银行起诉时首先看的就是签字，法院一般会认定贷款有效。', 20),
  answer(2, '如果公司组织员工骗贷，应当先报案，刑事立案以后民事部分可能中止审理。', 300)]
const page = (items: unknown[]) => JSON.stringify({ status: 'ready', items })
const generated = { title: '员工替公司背上贷款', overview: '一家公司的员工以个人名义贷款买车，公司资金链断裂后被银行追债，债务由谁承担成了争论焦点。',
  points: ['共涉及41名员工'], open: '公司负责人是否涉嫌犯罪尚无结论。', views: [
    { stance: '合同有效', detail: '**签字的是员工本人**，银行可以直接向员工追偿。', quote: '银行起诉时首先看的就是签字', ids: [2] },
    { stance: '先报案', detail: '公司可能涉嫌骗贷，立案后民事案件会中止。', quote: '这句话没有人说过', ids: [1] },
    { stance: '无依据', detail: '没有任何回答支持的观点。', quote: '', ids: [9] }] }
let dispose = () => {}
let news: DailyNews
pace.pause = 0

function fixture(rows = readFeed('zhihu', JSON.stringify({ data: [{ title: '员工替公司贷款，债务该如何处理？', link: question }] }))) {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.spyOn(newsFeed, 'load').mockRejectedValue(new Error('offline'))
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'test' })
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'first', isDefault: true }])
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  const listeners = new Set<(event: AiEvent) => void>()
  vi.spyOn(ai, 'events').mockImplementation(async fn => { listeners.add(fn); return () => listeners.delete(fn) })
  let id = 0
  vi.spyOn(ai, 'newThread').mockImplementation(async () => 'topic-' + ++id)
  const reply = vi.fn((_input: string): unknown => generated)
  vi.spyOn(ai, 'start').mockImplementation(async (threadId, input) => {
    const text = JSON.stringify(reply(input))
    queueMicrotask(() => listeners.forEach(fn => {
      fn({ method: 'item/completed', params: { threadId, turnId: 'turn', item: { id: 'msg', type: 'agentMessage', text } } })
      fn({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } })
    }))
    return 'turn'
  })
  const stories = brief(rows, [], now).map(story => ({ ...story, digest: null }))
  const edition: Edition = { slot: newsSlot(now), fetched: now, matched: now, missing: [], stories, candidates: { zhihu: 1, zhihu_search: 1 } }
  localStorage.setItem(newsKey, JSON.stringify([edition]))
  const read = vi.spyOn(topicPages, 'read').mockResolvedValue(page(answers))
  const host = document.body.appendChild(document.createElement('div'))
  const open = vi.fn()
  const mount = () => {
    dispose = render(() => {
      news = createDailyNews()
      return createComponent(DailyNewsPanel, { news, visible: true, back() {}, open, explore() {} })
    }, host)
  }
  return { mount, host, read, reply, open }
}

afterEach(() => {
  dispose()
  dispose = () => {}
  vi.restoreAllMocks()
  localStorage.removeItem('onebox.daily-news.places.zhihu')
  localStorage.removeItem(newsKey)
  localStorage.removeItem(newsKey + '.read')
  document.body.replaceChildren()
})

it('summarizes the discussion in the list with checked quotes and links to the answers', async () => {
  const { mount, host, read, reply, open } = fixture()
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-toggle')?.textContent).toContain(t('{0} viewpoints', 2)))
  // Only the title and overview are open until the reader asks for more.
  expect(host.querySelector('.daily-story')!.textContent).toContain(generated.overview)
  expect(host.querySelector('.daily-discussion, .daily-meta')).toBeNull()
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  expect(read.mock.calls).toEqual([[question]])
  const input = JSON.parse(reply.mock.calls[0][0])
  expect(input.answers.map((item: { votes: number }) => item.votes)).toEqual([300, 20])
  expect(reply.mock.calls[0][0]).not.toContain('user@example.org')
  const story = news.editions()[0].stories[0]
  expect(storyTitle(story, story.listings[0])).toBe(generated.title)
  expect(topicSummary(story, story.listings[0])).toBe(generated.overview)
  expect(story.analysis?.views.map(view => view.quote?.text)).toEqual(['银行起诉时首先看的就是签字', undefined])
  const text = host.querySelector('.daily-story')!.textContent
  expect(text).toContain('共涉及41名员工')
  expect(text).toContain(t('{0} upvotes', '20'))
  expect(text).not.toContain('**')
  expect(host.querySelector('.daily-discussion ol strong')?.textContent).toBe('签字的是员工本人')
  expect(text).not.toContain('这句话没有人说过')
  expect(text).not.toContain('没有任何回答支持的观点')
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-discussion blockquote a')!.click())
  expect(open).toHaveBeenCalledWith(question + '/answer/1')
  // A restart and a regrouped brief keep the finished reading.
  dispose()
  mount()
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
  expect(regroup(news.editions()[0], news.editions(), []).stories[0].analysis).toEqual(story.analysis)
})

it('finds the question behind a trending search, and leaves an unrelated one alone', async () => {
  const rows = readFeed('zhihu_search', JSON.stringify({ data: [{ title: '员工替公司贷款', link: search('员工替公司贷款'), rank: 1 }] }))
  const { mount, read } = fixture(rows)
  const other = { title: '周末去哪里玩？', href: 'https://www.zhihu.com/question/7/answer/8', excerpt: '推荐大家去郊外的湿地公园散步，人少而且空气很好。' }
  read.mockImplementation(async url => url === question ? page(answers) : page([other, answers[0]]))
  mount()
  await vi.waitFor(() => expect(news.editions()[0].stories[0].analysis).toBeTruthy())
  expect(read.mock.calls.map(call => call[0])).toEqual([rows[0].url, question])
})

it('asks for a Zhihu sign-in once and continues afterwards', async () => {
  const { mount, host, read, reply } = fixture()
  read.mockResolvedValue('{"status":"login"}')
  mount()
  await vi.waitFor(() => expect(news.analysis.status()).toBe('login'))
  await vi.waitFor(() => expect(host.querySelector('.daily-reading button')?.textContent).toBe(t('Sign in on {0}', '知乎')))
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
  expect(reply).not.toHaveBeenCalled()
  read.mockResolvedValue(page(answers))
  news.analysis.retry()
  await vi.waitFor(() => expect(news.editions()[0].stories[0].analysis).toBeTruthy())
  expect(news.analysis.status()).toBe('idle')
})

it('goes on after a sign-in anywhere, shows how far it is and fills topics in place while they are read', async () => {
  const link = (id: number) => 'https://www.zhihu.com/question/' + id
  const { mount, host, read } = fixture(readFeed('zhihu', JSON.stringify({ data: [1, 2, 3].map(id => ({ title: ['员工替公司贷款如何处理？', '新能源汽车冬天续航缩水怎么办？', '第一次去西藏旅行要准备什么？'][id - 1], link: link(id) })) })))
  read.mockResolvedValue('{"status":"login"}')
  mount()
  await vi.waitFor(() => expect(host.querySelector('.sign-in-prompt')).toBeTruthy())
  expect(host.querySelector('.daily-progress, .daily-expected')).toBeNull()
  const cards = [...host.querySelectorAll('article')]
  expect(cards).toHaveLength(3)
  const replies: ((value: string) => void)[] = []
  read.mockImplementation(() => new Promise(resolve => { replies.push(resolve) }))
  // Signing in for something else, or to another site, does nothing here.
  window.dispatchEvent(new CustomEvent('onebox:signed-in', { detail: 'x' }))
  expect(news.analysis.status()).toBe('login')
  window.dispatchEvent(new CustomEvent('onebox:signed-in', { detail: 'zhihu' }))
  await vi.waitFor(() => expect(host.querySelector('.daily-progress')?.textContent).toContain('0/3'))
  expect(host.querySelector('.sign-in-prompt')).toBeNull()
  expect(host.querySelectorAll('.daily-expected')).toHaveLength(3)
  // Scrolling pins the order of the list, but summaries still arrive in it.
  const scroller = host.querySelector('.daily-scroll')!
  scroller.scrollTop = 40
  afterUiEvent(() => scroller.dispatchEvent(new Event('scroll')))
  await vi.waitFor(() => expect(replies).toHaveLength(1))
  replies[0]!(page(answers))
  await vi.waitFor(() => expect(host.querySelector('.daily-progress')?.textContent).toContain('1/3'))
  await vi.waitFor(() => expect(host.textContent).toContain(generated.overview))
  expect(host.querySelectorAll('.daily-expected')).toHaveLength(2)
  // The cards are the same ones, so what is open or selected in them stays.
  expect([...host.querySelectorAll('article')]).toEqual(cards)
  // One that cannot be read stops waiting.
  await vi.waitFor(() => expect(replies).toHaveLength(2))
  replies[1]!('{"status":"odd"}')
  await vi.waitFor(() => expect(host.querySelectorAll('.daily-expected')).toHaveLength(1))
  await vi.waitFor(() => expect(replies).toHaveLength(3))
  replies[2]!(page(answers))
  await vi.waitFor(() => expect(host.querySelector('.daily-progress')).toBeNull())
  expect(host.querySelector('.daily-expected')).toBeNull()
})

it('shows a new brief at once, and leaves the one being read alone', async () => {
  const { mount, host, read } = fixture()
  const waiting = Promise.withResolvers<string>()
  const saved = JSON.parse(localStorage.getItem(newsKey)!)
  const older = { ...saved[0], slot: new Date(2026, 11, 22, 12).getTime(), fetched: now - 6 * 3600000,
    stories: [{ ...saved[0].stories[0], analysis: { ...generated, version: 3, views: [], answers: 3 }, listings: [{ ...saved[0].stories[0].listings[0], title: '中午的话题', url: question + '0' }] }] }
  localStorage.setItem(newsKey, JSON.stringify([saved[0], older]))
  read.mockReturnValue(waiting.promise)
  mount()
  const pressed = () => host.querySelector('.source-tabs [aria-pressed=true]')?.textContent
  // Only headlines so far, but it is the one on screen, with its summaries on the way.
  await vi.waitFor(() => expect(host.querySelector('.daily-expected')).toBeTruthy())
  expect(pressed()).toContain('18:00')
  expect(news.unread()).toBe(false)
  const noon = [...host.querySelectorAll<HTMLButtonElement>('.source-tabs button')].find(button => button.textContent!.includes('12:00'))!
  afterUiEvent(() => noon.click())
  await vi.waitFor(() => expect(pressed()).toContain('12:00'))
  expect(host.querySelector('.daily-progress')).toBeNull()
  waiting.resolve(page(answers))
  await vi.waitFor(() => expect(news.unread()).toBe(true))
  expect(pressed()).toContain('12:00')
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-updates')!.click())
  await vi.waitFor(() => expect(pressed()).toContain('18:00'))
})

it('fills the list with topics people discuss, and stops when pages keep failing or Zhihu asks for a check', async () => {
  const rows = readFeed('zhihu', JSON.stringify({ data: Array.from({ length: 30 }, (_, i) => ({ title: '话题' + String.fromCharCode(0x4e00 + i * 9), link: question + i })) }))
  const { mount, host, read, reply } = fixture(rows)
  reply.mockReturnValueOnce({ title: '', overview: '', points: [], views: [], open: '' })
  mount()
  await vi.waitFor(() => expect(news.editions()[0].stories.filter(story => story.analysis)).toHaveLength(25))
  await vi.waitFor(() => expect(news.analysis.status()).toBe('idle'))
  expect(read).toHaveBeenCalledTimes(26)
  expect(host.querySelectorAll('article')).toHaveLength(25)
  const restart = (result: string | null) => {
    dispose()
    const saved = JSON.parse(localStorage.getItem(newsKey)!)
    for (const story of saved[0].stories) delete story.analysis
    localStorage.setItem(newsKey, JSON.stringify(saved))
    read.mockClear().mockResolvedValue(result)
    mount()
  }
  restart(null)
  await vi.waitFor(() => expect(news.analysis.status()).toBe('failed'))
  expect(read).toHaveBeenCalledTimes(3)
  restart('{"status":"blocked"}')
  await vi.waitFor(() => expect(news.analysis.status()).toBe('blocked'))
  await vi.waitFor(() => expect(host.querySelector('.daily-reading button')?.textContent).toContain(t('Verify on Zhihu')))
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
})

it('keeps up to ten views and rewrites a summary from an older format once', async () => {
  const { mount, host, reply, read } = fixture()
  reply.mockReturnValue({ ...generated, views: Array.from({ length: 14 }, (_, i) => ({ ...generated.views[0], stance: '观点' + i })) })
  const saved = JSON.parse(localStorage.getItem(newsKey)!)
  saved[0].stories[0].analysis = { title: '旧标题', overview: '旧的总结。', points: [], views: [], open: '', answers: 5 }
  localStorage.setItem(newsKey, JSON.stringify(saved))
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-toggle')?.textContent).toContain(t('{0} viewpoints', 10)))
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  expect(host.querySelectorAll('.daily-discussion ol > li')).toHaveLength(10)
  expect(host.textContent).not.toContain('旧标题')
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
})

it('announces a brief once its summaries are there, even if it was opened before', async () => {
  const { mount, read } = fixture()
  const page1 = Promise.withResolvers<string>()
  read.mockReturnValue(page1.promise)
  mount()
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  expect(news.unread()).toBe(false)
  expect(news.done(news.editions()[0])).toBe(false)
  // The panel is open, but nothing has been marked as read yet.
  expect(localStorage.getItem(newsKey + '.read')).toBeNull()
  page1.resolve(page(answers))
  await vi.waitFor(() => expect(news.done(news.editions()[0])).toBe(true))
  // Now that it is complete and on screen, it counts as read.
  await vi.waitFor(() => expect(localStorage.getItem(newsKey + '.read')).toBe(String(now)))
})

it('does not announce a brief when the reader has to act or a summary never comes', async () => {
  const { mount, host, read } = fixture()
  read.mockResolvedValue('{"status":"login"}')
  mount()
  await vi.waitFor(() => expect(news.analysis.status()).toBe('login'))
  dispose()
  localStorage.removeItem(newsKey + '.read')
  read.mockResolvedValue(null)
  mount()
  await vi.waitFor(() => expect(news.analysis.status()).toBe('failed'))
  vi.mocked(Date.now).mockReturnValue(now + 45 * 60000)
  afterUiEvent(() => window.dispatchEvent(new Event('focus')))
  // It can be read by now, but a brief without any summary is not worth an alert.
  expect(news.unread()).toBe(false)
  expect(localStorage.getItem(newsKey + '.read')).toBeNull()
  dispose()
  vi.mocked(Date.now).mockReturnValue(now)
  vi.mocked(ai.account).mockResolvedValue(null)
  mount()
  await vi.waitFor(() => expect(host.querySelector('article')).toBeTruthy())
})

it('does not announce a brief while the account does not answer', async () => {
  const { mount, read } = fixture()
  vi.mocked(ai.account).mockRejectedValue(new Error('timeout'))
  mount()
  await vi.waitFor(() => expect(news.session.state()).toBe('offline'))
  // It can be opened and read, but it is neither announced nor used up.
  expect(news.unread()).toBe(false)
  expect(localStorage.getItem(newsKey + '.read')).toBeNull()
  expect(read).not.toHaveBeenCalled()
})

it('leaves out the few topics whose summaries never come, and announces the rest once', async () => {
  const rows = readFeed('zhihu', JSON.stringify({ data: Array.from({ length: 6 }, (_, i) => ({ title: '话题' + String.fromCharCode(0x4e00 + i * 9), link: question + i })) }))
  const { mount, host, read } = fixture(rows)
  read.mockImplementation(async url => url === question + 2 ? null : page(answers))
  mount()
  await vi.waitFor(() => expect(news.analysis.status()).toBe('failed'))
  expect(news.done(news.editions()[0])).toBe(false)
  expect(localStorage.getItem(newsKey + '.read')).toBeNull()
  expect(host.querySelectorAll('article')).toHaveLength(5)
  vi.mocked(Date.now).mockReturnValue(now + 45 * 60000)
  afterUiEvent(() => window.dispatchEvent(new Event('focus')))
  await vi.waitFor(() => expect(localStorage.getItem(newsKey + '.read')).toBe(String(now)))
  expect(news.unread()).toBe(false)
})
