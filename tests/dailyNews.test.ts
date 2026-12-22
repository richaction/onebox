import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { brief, feeds, newsSlot, readFeed, type Headline } from '../src/core/dailyNews'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import SourceSearch from '../src/ui/SourceSearch'
import { afterUiEvent } from './uiEvents'

const at = (h: number, m = 0, d = 2) => new Date(2026, 11, d, h, m).getTime()
const link = 'https://www.zhihu.com/question/123'
const zhihu = JSON.stringify({ data: [{ title: '世界新闻有哪些最新进展？', detail: '<b>一段新闻摘要</b>',
  answer_cnt: '29', hot_value_desc: '750 万热度', link }] })
const hot = JSON.stringify({ data: [{ title: '热门事件', hot_value: 56789 }] })
const worldwide = (now: number) => JSON.stringify({ timestamp: now / 1000, data: [
  { title: '#Hello', rank: 1, previous: 4, count: 93877 },
] })

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem('onebox.daily-news.v2')
  localStorage.removeItem('onebox.daily-news.v2.read')
  document.body.replaceChildren()
})

it('uses local scheduled editions across midnight and wakes into the latest slot only', () => {
  expect(newsSlot(at(7, 59))).toBe(at(18, 0, 1))
  expect(newsSlot(at(8))).toBe(at(8))
  expect(newsSlot(at(11, 59))).toBe(at(8))
  expect(newsSlot(at(12))).toBe(at(12))
  expect(newsSlot(at(17, 59))).toBe(at(12))
  expect(newsSlot(at(23))).toBe(at(18))
})

it('keeps real board metrics and summaries, rejecting stale snapshots and untrusted links', () => {
  expect(feeds).toEqual(['weibo', 'x', 'zhihu'])
  expect(readFeed('zhihu', zhihu, at(12))[0]).toMatchObject({ summary: '一段新闻摘要', url: link, answers: 29, heatLabel: '750 万热度' })
  expect(readFeed('zhihu', zhihu.replace(link, 'https://www.zhihu.com.evil.org/question/123'), at(12))).toEqual([])
  expect(readFeed('zhihu', zhihu.replace(link, 'javascript:alert(1)'), at(12))).toEqual([])
  expect(readFeed('weibo', hot, at(8))[0]).toMatchObject({ heatLabel: '56,789', rank: 1, summary: '' })
  expect(readFeed('x', worldwide(at(8)), at(8))[0]).toMatchObject({
    url: 'https://x.com/search?q=%23Hello', rank: 1, posts: 93877, previous: 4,
  })
  expect(readFeed('x', worldwide(at(8)), at(18))).toEqual([])
})

it('combines cross-platform headlines, grades heat, and only repeats a revised figure', () => {
  const story: Headline = { title: '台风过后撤离人数增至30人', feed: 'weibo', summary: '', url: 'https://s.weibo.com/weibo?q=abc', rank: 2 }
  const other = { ...story, title: '台风过后撤离人数已增至30人', url: link, feed: 'zhihu' as const, summary: '救援仍在继续' }
  const single = { ...other, title: '城市运动会开幕', summary: '首日举行了六场比赛', url: link + '2', rank: 12 }
  const stories = brief([story, other, single], [], at(8))
  expect(stories).toHaveLength(2)
  expect(stories[0]).toMatchObject({ listings: [story, other], heat: 3 })
  expect(stories[1].heat).toBe(1)
  const history = [{ slot: at(8), fetched: at(8), stories, missing: [] }]
  expect(brief([other, single], history, at(12))).toEqual([])
  expect(brief([{ ...other, title: '台风过后撤离人数增至45人' }], history, at(12))[0].update).toBe(true)
})

it('keeps distinct short tags and does not compare platform counts directly', () => {
  const [first] = readFeed('x', worldwide(at(8)), at(8))
  const next = { ...first, title: '#HelloX', url: first.url + 'X', rank: 7, posts: 9999999 }
  const items = brief([next, first], [], at(8))
  expect(items.map(item => item.listings[0].title)).toEqual(['#Hello', '#HelloX'])
})

it('fetches before opening Research, preserves the draft and reuses the edition on restart', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(at(8))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    return feed === 'weibo' ? hot : feed === 'x' ? worldwide(Date.now()) : zhihu
  })
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const open = vi.fn()
  const mount = () => render(() => {
    news = createDailyNews()
    return createComponent(SourceSearch, { news, siteSearch: true, onInsert: () => false, onClose() {}, onExternal: open })
  }, host)
  let dispose = mount()
  try {
    await vi.waitFor(() => expect(news.unread()).toBe(true))
    expect(load).toHaveBeenCalledTimes(feeds.length)
    const search = host.querySelector<HTMLInputElement>('.source-field input')!
    search.value = '上海'
    afterUiEvent(() => search.dispatchEvent(new Event('input', { bubbles: true })))
    const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
    click('.source-news')
    expect(host.querySelector('.daily-news')?.textContent).toContain('一段新闻摘要')
    expect(news.unread()).toBe(false)
    expect(host.querySelectorAll('.daily-story')).toHaveLength(3)
    click('.daily-filters [data-feed=x]')
    expect(host.querySelectorAll('.daily-story')).toHaveLength(1)
    expect(host.querySelector('.daily-story')?.textContent).toContain('93,877')
    click('.daily-body h3 a')
    expect(open).toHaveBeenCalledWith('https://x.com/search?q=%23Hello')
    click('.daily-news header button')
    expect(search.value).toBe('上海')
    click('.source-news')
    click('.daily-filters [data-feed=zhihu]')
    click('.daily-explore')
    expect(search.value).toBe('世界新闻有哪些最新进展？')
    expect(host.querySelector('.daily-news')).toBeNull()
    expect(host.querySelectorAll('.source-tabs button')).toHaveLength(2)
    expect(host.querySelector('.source-field button')?.getAttribute('aria-busy')).toBe('false')
    dispose()
    dispose = mount()
    expect(news.editions()).toHaveLength(1)
    expect(news.unread()).toBe(false)
    expect(load).toHaveBeenCalledTimes(feeds.length)
    now.mockReturnValue(at(12))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(news.editions()).toHaveLength(2))
    expect(load).toHaveBeenCalledTimes(2 * feeds.length)
    expect(news.editions()[0].stories).toEqual([])
  } finally { dispose() }
})

it('retries only unavailable feeds, preserving published stories even when a retry fails', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    if (feed === 'weibo') return hot
    throw new Error('offline')
  })
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => { news = createDailyNews(); return null }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories.length).toBe(1))
    load.mockClear()
    window.dispatchEvent(new Event('focus'))
    expect(load).not.toHaveBeenCalled()
    load.mockImplementation(async feed => feed === 'zhihu' ? zhihu : '')
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(news.editions()[0].stories.length).toBe(2))
    expect(load.mock.calls.map(c => c[0])).toEqual(['x', 'zhihu'])
    expect(news.editions()).toHaveLength(1)
  } finally { dispose() }
})

it('keeps cached rankings through a failed refresh and retries all three boards', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed =>
    feed === 'weibo' ? hot : feed === 'x' ? worldwide(Date.now()) : zhihu)
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => { news = createDailyNews(); return null }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(3))
    const cached = news.editions()[0]
    load.mockRejectedValue(new Error('offline'))
    news.refresh()
    await vi.waitFor(() => expect(news.failed()).toBe(true))
    expect(news.editions()[0]).toBe(cached)
    load.mockClear().mockImplementation(async feed => feed === 'weibo' ? hot.replace('56789', '67890') : '')
    news.retry()
    await vi.waitFor(() => expect(news.editions()[0].missing).toEqual(['x', 'zhihu']))
    expect(load.mock.calls.map(call => call[0])).toEqual(feeds)
    expect(news.editions()[0].stories).toHaveLength(3)
    expect(news.editions()[0].stories[0].listings[0].heatLabel).toBe('67,890')
  } finally { dispose() }
})
