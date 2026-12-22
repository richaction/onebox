import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { brief, feeds, newsSlot, readFeed, topicQuote, topicSummary, type Headline } from '../src/core/dailyNews'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import SourceSearch from '../src/ui/SourceSearch'
import { siteSearch } from '../src/io/siteSearch'
import { sourceStore } from '../src/io/sourceStore'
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
  localStorage.removeItem('onebox.sourceSearch.recent')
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
    expect(host.querySelector('.daily-context')?.textContent).toContain('一段新闻摘要')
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
    expect(news.editions()[0].stories.flatMap(s => s.listings).find(row => row.feed === 'weibo')?.heatLabel).toBe('67,890')
  } finally { dispose() }
})

it('targets 100 combined stories, using recent X departures only after merging and deduplication', () => {
  const now = at(12)
  const timestamp = now / 1000
  const weibo = readFeed('weibo', JSON.stringify({ data: Array.from({ length: 50 }, (_, i) => ({ title: '热词' + i })) }), now)
  const x = readFeed('x', JSON.stringify({ timestamp, data: [
    ...Array.from({ length: 120 }, (_, i) => ({ title: '#Topic' + i, rank: i % 50 + 1, timestamp: timestamp - Math.floor(i / 50) * 3600 })),
    { title: '#Expired', rank: 1, timestamp: timestamp - 24 * 3600 },
  ] }), now)
  const questions = readFeed('zhihu', JSON.stringify({ data: Array.from({ length: 30 }, (_, i) =>
    ({ title: i === 0 ? '热词0' : '问题' + i, detail: '事件经过', link: link + i })) }), now)
  expect(x).toHaveLength(120)
  const prior = { slot: at(8), fetched: at(8), stories: brief(weibo.slice(1, 35), [], at(8)), missing: [] }
  const stories = brief([...weibo, ...x, ...questions], [prior], now)
  expect(stories).toHaveLength(100)
  expect(stories[0].listings.map(row => row.feed)).toEqual(['weibo', 'zhihu'])
  expect(stories[0].listings[1].summary).toBe('事件经过')
  expect(stories.filter(s => s.listings[0].earlier)).toHaveLength(5)
  expect(stories.at(-1)!.listings[0].earlier).toBe(at(11))
  expect(stories.flatMap(s => s.listings).filter(row => row.feed === 'weibo')).toHaveLength(16)
  expect(brief(weibo.slice(1, 11), [prior], now)).toEqual([])
})

it('offers a related search and brings an attributed matching excerpt back to the same board', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => feed === 'weibo' ? hot : feed === 'x' ? worldwide(at(12)) : zhihu)
  const href = 'https://x.com/alice/status/123'
  const excerpt = '关于热门事件的具体情况，记者在现场采访了三位当事人。'
  const load = vi.spyOn(sourceStore, 'load').mockResolvedValue({ more: false, items: [
    { site: 'x', keyword: '热门事件', title: 'Alice', href, excerpt },
  ] })
  vi.spyOn(siteSearch, 'check').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'poll').mockResolvedValue('{"status":"empty"}')
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => {
    news = createDailyNews()
    return createComponent(SourceSearch, { news, siteSearch: true, onInsert: () => false, onClose() {} })
  }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(3))
    const current = () => news.editions()[0].stories.find(s => s.listings[0].feed === 'weibo')!
    const story = current()
    expect(topicQuote(story, 'https://x.com.evil.org/alice/status/123', excerpt)).toBeUndefined()
    expect(topicQuote(story, href, '完全无关的内容，无论字数多长都不应该选为该条热点的摘要。')).toBeUndefined()
    const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
    click('.source-news')
    expect(host.querySelector('.daily-filters .daily-info')!.textContent).toContain('3')
    click('.daily-filters [data-feed=weibo]')
    click('.daily-explore')
    expect(load).not.toHaveBeenCalled()
    expect(host.querySelector('.daily-context')!.textContent).toContain('热门事件')
    afterUiEvent(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await vi.waitFor(() => expect(current().quote?.url).toBe(href))
    expect(load).toHaveBeenCalledWith({ query: '热门事件', sites: ['x', 'zhihu'] }, 0)
    click('.daily-context button')
    expect(host.querySelector('.daily-filters [data-feed=weibo]')!.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.daily-quote')!.getAttribute('href')).toBe(href)
    expect(host.querySelector('.daily-story p')!.textContent).toContain(excerpt)
    news.refresh()
    await vi.waitFor(() => expect(news.busy()).toBe(false))
    expect(current().quote?.text).toBe(excerpt)
    afterUiEvent(() => news.removeQuote(href))
    expect(current().quote).toBeUndefined()
  } finally { dispose() }
})

it('puts AI and technology ahead of comparable headlines without losing general news or original ranks', () => {
  const titles = ['暴雨预警', 'Shanghai', '量子计算芯片', 'AI模型发布', '体育决赛']
  const rows = readFeed('weibo', JSON.stringify({ data: titles.map(title => ({ title })) }), at(8))
  const stories = brief(rows, [], at(8))
  expect(stories.map(story => story.listings[0].rank)).toEqual([4, 1, 3, 2, 5])
  expect(stories.map(story => story.listings[0].title)).toContain('体育决赛')
})

it('combines complementary sentences once and keeps the same summary in Research', () => {
  const row = { feed: 'weibo' as const, title: '发布新款芯片', summary: '发布新款芯片。采用新工艺。', url: 'https://s.weibo.com/weibo?q=1', rank: 1 }
  const other = { ...row, feed: 'zhihu' as const, url: link, summary: '采用新工艺。预计下月上市。' }
  const [story] = brief([row, other], [], at(8))
  expect(topicSummary(story, row)).toBe('采用新工艺。 预计下月上市。')
  expect(story.listings).toHaveLength(2)
})

it('uses the 24h reserve only below 50 and never repeats stories to fill the next edition', () => {
  const board = (start: number, length: number, earlier?: number) => Array.from({ length }, (_, i) => ({
    feed: 'x' as const, title: '#Daily' + (start + i), rank: i % 50 + 1, summary: '', earlier,
    url: 'https://x.com/search?q=' + (start + i),
  }))
  const pool = board(0, 100, at(2))
  const morning = brief(board(0, 40).concat(pool), [], at(8))
  expect(morning).toHaveLength(100)
  const history = [{ slot: at(8), fetched: at(8), stories: morning, missing: [] }]
  const midday = brief([...pool, ...board(100, 30), ...board(130, 50, at(3))], history, at(12))
  expect(midday).toHaveLength(50)
  expect(midday.filter(s => s.listings[0].earlier)).toHaveLength(20)
  history.push({ slot: at(12), fetched: at(12), stories: midday, missing: [] })
  const evening = brief([...pool, ...board(100, 80, at(3))], history, at(18))
  expect(evening).toHaveLength(30)
  expect(new Set([...morning, ...midday, ...evening].map(s => s.listings[0].url)).size).toBe(180)
})

it('rechecks a short edition after 15 minutes and keeps earlier results without duplicate unread alerts', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(at(8))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed =>
    feed === 'weibo' ? hot : feed === 'x' ? worldwide(Date.now()) : zhihu)
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => { news = createDailyNews(); return null }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(3))
    afterUiEvent(() => news.markRead(at(8)))
    now.mockReturnValue(at(8, 14))
    window.dispatchEvent(new Event('focus'))
    expect(load).toHaveBeenCalledTimes(3)
    now.mockReturnValue(at(8, 15))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(news.editions()[0].fetched).toBe(at(8, 15)))
    expect(news.unread()).toBe(false)
    load.mockImplementation(async feed => feed === 'weibo' ? hot.replace('热门事件', '另一件事') : feed === 'x' ? worldwide(Date.now()) : zhihu)
    now.mockReturnValue(at(8, 30))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(news.editions()[0].stories).toHaveLength(4))
    expect(news.unread()).toBe(true)
    expect(news.editions()[0].stories.at(-1)?.listings[0].earlier).toBe(at(8, 15))
  } finally { dispose() }
})
