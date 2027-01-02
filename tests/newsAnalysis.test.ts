import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { brief, compose, newsSlot, readFeed, regroup, storyTitle, type Edition } from '../src/core/dailyNews'
import { ai } from '../src/io/ai'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import { pace, readQuestion, topicPages, topReplies } from '../src/io/newsAnalysis'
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
let dispose = () => {}
let news: DailyNews
pace.pause = 0
pace.opened = 0

function fixture(rows = readFeed('zhihu', JSON.stringify({ data: [{ title: '员工替公司贷款，债务该如何处理？', link: question }] }))) {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.spyOn(newsFeed, 'load').mockRejectedValue(new Error('offline'))
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'test' })
  vi.spyOn(ai, 'events').mockResolvedValue(() => {})
  const gpt = vi.spyOn(ai, 'start').mockRejectedValue(new Error('unexpected'))
  const stories = brief(rows, [], now).map(story => ({ ...story, digest: null }))
  const edition: Edition = { slot: newsSlot(now), fetched: now, matched: now, missing: [], stories, candidates: { zhihu: 1, zhihu_search: 1 } }
  localStorage.setItem(newsKey, JSON.stringify([edition]))
  const read = vi.spyOn(topicPages, 'read').mockResolvedValue(page(answers))
  const host = document.body.appendChild(document.createElement('div'))
  const open = vi.fn()
  const mount = () => {
    dispose = render(() => {
      news = createDailyNews()
      return createComponent(DailyNewsPanel, { news, visible: true, back() {}, open })
    }, host)
  }
  return { mount, host, read, gpt, open }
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

it('shows the most liked answers word for word, under the title of the question', async () => {
  const { mount, host, read, gpt, open } = fixture()
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-toggle')?.textContent).toContain(t('{0} more top answers', 1)))
  // The best answer is there at once, the others when the reader asks for them.
  const texts = () => [...host.querySelectorAll('.daily-reply-text')].map(node => node.textContent)
  expect(texts()).toEqual([answers[1].excerpt])
  expect(host.querySelector('.daily-reply header')?.textContent).toContain('答主2')
  expect(host.querySelector('.daily-reply header')?.textContent).toContain(t('{0} upvotes', '300'))
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-toggle')!.click())
  expect(texts()).toEqual([answers[1].excerpt, answers[0].excerpt])
  expect(read.mock.calls).toEqual([[question, false]])
  expect(gpt).not.toHaveBeenCalled()
  const story = news.editions()[0].stories[0]
  expect(storyTitle({ ...story, digest: { title: 'GPT 改写的标题', summary: '改写', source: '' } }, story.listings[0])).toBe('员工替公司贷款，债务该如何处理？')
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-reply header a')!.click())
  expect(open).toHaveBeenCalledWith(question + '/answer/2')
  // A restart and a regrouped brief keep the answers.
  dispose()
  mount()
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
  expect(regroup(news.editions()[0], news.editions(), []).stories[0].analysis).toEqual(story.analysis)
})

it('picks by votes, keeps paragraphs and jokes, and folds long answers', async () => {
  const picked = topReplies([answer(1, '短。', 900), answer(2, '哈哈哈哈', 800), answer(3, '第一段\n\n\n\n第二段', 700), answer(4, '赞同很少的回答', 3), answer(5, '字'.repeat(5000), 600), answer(6, '也不错的回答', 40), answer(7, '还可以的回答', 30), answer(8, '排不进前五', 20)])
  expect(picked.map(reply => reply.votes)).toEqual([800, 700, 600, 40, 30])
  expect(topReplies([{ ...answer(1, '一条回答'), title: '问题 · 答主\u200b \u200b' }])[0].author).toBe('答主')
  expect(picked[1].text).toBe('第一段\n\n第二段')
  expect(picked[2].text).toHaveLength(4001)
  const { mount, host, read } = fixture()
  read.mockResolvedValue(page([answer(1, '很长的回答。'.repeat(100), 50)]))
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-reply-folded')).toBeTruthy())
  afterUiEvent(() => host.querySelector<HTMLElement>('.daily-reply button')!.click())
  expect(host.querySelector('.daily-reply-folded')).toBeNull()
})

it('needs no page for search terms without a question, and reads one that joins them later', async () => {
  const term = readFeed('zhihu_search', JSON.stringify({ data: [{ title: '周末天气预报', link: search('周末天气预报'), rank: 1 }] }))
  const asked = readFeed('zhihu', JSON.stringify({ data: [{ title: '员工替公司贷款，债务该如何处理？', link: question }] }))
  const { mount, host, read } = fixture([...term, ...asked])
  mount()
  await vi.waitFor(() => expect(news.editions()[0].stories.some(story => story.analysis)).toBe(true))
  expect(read.mock.calls).toEqual([[question, false]])
  expect(news.editions()[0].stories.find(story => story.listings[0].feed === 'zhihu_search')!.analysis).toBeNull()
  await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(1))
  const joined = regroup(news.editions()[0], news.editions(), []).stories
  expect(joined).toHaveLength(2)
  const edition = { ...news.editions()[0], stories: brief(term, [], now).map(story => ({ ...story, analysis: null })) }
  const later = readFeed('zhihu', JSON.stringify({ data: [{ title: '周末天气预报准不准？', link: question + '7' }] }))
  expect(compose([...term, ...later], [edition], now).stories[0]).toMatchObject({ listings: [{}, {}] })
  expect(compose([...term, ...later], [edition], now).stories[0].analysis).toBeUndefined()
})

it('reads an opened question with the sign-in of the reader and says what is missing', async () => {
  const many = Array.from({ length: 12 }, (_, i) => answer(i + 1, String.fromCharCode(0x4e00 + i * 50).repeat(3) + '第几条', (i + 1) * 1000))
  const read = vi.spyOn(topicPages, 'read').mockResolvedValue(page(many))
  expect((await readQuestion(question + '?a=1')).replies.map(reply => reply.votes)).toHaveLength(5)
  expect(read.mock.calls).toEqual([[question, true]])
  // What the page opens with comes at once, and stays in front when better answers follow.
  const first = vi.fn()
  read.mockImplementationOnce(async (_url, _session, early) => {
    early!(JSON.stringify({ status: 'ready', items: many.slice(0, 5), detail: { text: '说明', html: '<p>说明</p>' } }))
    expect(first).toHaveBeenCalledTimes(1)
    return page(many)
  })
  const all = await readQuestion(question, first)
  const { detail, replies } = first.mock.calls[0][0]
  expect(detail.text).toBe('说明')
  expect(replies).toHaveLength(3)
  expect(all.replies).toHaveLength(5)
  expect(all.replies.slice(0, 3)).toEqual(replies)
  expect(new Set(all.replies.map(reply => reply.url)).size).toBe(5)
  read.mockResolvedValue('{"status":"login"}')
  await expect(readQuestion(question)).rejects.toThrow('site-login:zhihu')
  read.mockResolvedValue('{"status":"blocked"}')
  await expect(readQuestion(question)).rejects.toThrow('site-verify')
})

it('goes on after being turned away, shows how far it is and fills topics in place while they are read', async () => {
  const link = (id: number) => 'https://www.zhihu.com/question/' + id
  const { mount, host, read } = fixture(readFeed('zhihu', JSON.stringify({ data: [1, 2, 3].map(id => ({ title: ['员工替公司贷款如何处理？', '新能源汽车冬天续航缩水怎么办？', '第一次去西藏旅行要准备什么？'][id - 1], link: link(id) })) })))
  read.mockResolvedValue('{"status":"login"}')
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-info button')).toBeTruthy())
  expect(news.analysis.status()).toBe('blocked')
  // An account is never asked for.
  expect(host.querySelector('.sign-in-prompt')).toBeNull()
  expect(host.querySelector('.daily-progress, .daily-expected')).toBeNull()
  const cards = [...host.querySelectorAll('article')]
  expect(cards).toHaveLength(3)
  const replies: ((value: string) => void)[] = []
  read.mockImplementation(() => new Promise(resolve => { replies.push(resolve) }))
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.daily-info button')!.click())
  await vi.waitFor(() => expect(host.querySelector('.daily-progress')?.textContent).toContain('0/3'))
  expect(host.querySelector('.daily-info')).toBeNull()
  expect(host.querySelectorAll('.daily-expected')).toHaveLength(3)
  // Scrolling pins the order of the list, but summaries still arrive in it.
  const scroller = host.querySelector('.daily-scroll')!
  scroller.scrollTop = 40
  afterUiEvent(() => scroller.dispatchEvent(new Event('scroll')))
  await vi.waitFor(() => expect(replies).toHaveLength(1))
  replies[0]!(page(answers))
  await vi.waitFor(() => expect(host.querySelector('.daily-progress')?.textContent).toContain('1/3'))
  await vi.waitFor(() => expect(host.textContent).toContain(answers[1].excerpt))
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
    stories: [{ ...saved[0].stories[0], analysis: { version: 3, title: '中午', overview: '中午的总结。', points: [], views: [], answers: 3 }, listings: [{ ...saved[0].stories[0].listings[0], title: '中午的话题', url: question + '0' }] }] }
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
  const { mount, host, read } = fixture(rows)
  read.mockResolvedValueOnce('{"status":"empty"}')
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
  await news.analysis.start()
  expect(read).toHaveBeenCalledTimes(1)
})

it('replaces a summary by GPT in the current brief once', async () => {
  const { mount, host, read } = fixture()
  const saved = JSON.parse(localStorage.getItem(newsKey)!)
  saved[0].stories[0].analysis = { version: 3, title: '旧标题', overview: '旧的总结。', points: [], views: [], answers: 5 }
  localStorage.setItem(newsKey, JSON.stringify(saved))
  mount()
  await vi.waitFor(() => expect(host.querySelector('.daily-reply')).toBeTruthy())
  expect(host.textContent).not.toMatch(/旧标题|旧的总结/)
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
  const { mount, read } = fixture()
  read.mockResolvedValue('{"status":"login"}')
  mount()
  await vi.waitFor(() => expect(news.analysis.status()).toBe('blocked'))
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
