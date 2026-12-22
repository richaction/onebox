import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { allStories, boardExtras, brief, feeds, newsSlot, readFeed, topicQuote, topicSummary, type Headline } from '../src/core/dailyNews'
import { parseAccounts, createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import ResearchPanels, { createResearchNavigation } from '../src/ui/ResearchPanels'
import { createArchive, newsArchive, newsKey } from '../src/io/newsArchive'
import { siteSearch } from '../src/io/siteSearch'
import { sourceStore } from '../src/io/sourceStore'
import { t } from '../src/i18n'
import { afterUiEvent } from './uiEvents'

const at = (h: number, m = 0, d = 2) => new Date(2026, 11, d, h, m).getTime()
const link = 'https://www.zhihu.com/question/123'
const zhihu = JSON.stringify({ data: [{ title: '世界新闻有哪些最新进展？', detail: '<b>一段新闻摘要</b>',
  answer_cnt: '29', hot_value_desc: '750 万热度', link }] })
const post = 'https://x.com/alice/status/1234'
const worldwide = (now: number) => JSON.stringify({ data: [
  { link: post, detail: '#Hello', created: now, likes: 93877, reposts: 415, boost: 3.1 },
] })

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem('onebox.sourceSearch.recent')
  localStorage.removeItem('onebox.daily-news.v3.accounts')
  localStorage.removeItem('onebox.daily-news.v3')
  localStorage.removeItem('onebox.daily-news.v3.read')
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
  expect(feeds).toEqual(['x', 'zhihu'])
  expect(readFeed('zhihu', zhihu, at(12))[0]).toMatchObject({ summary: '一段新闻摘要', url: link, answers: 29, heatLabel: '750 万热度' })
  expect(readFeed('zhihu', zhihu.replace(link, 'https://www.zhihu.com.evil.org/question/123'), at(12))).toEqual([])
  expect(readFeed('zhihu', zhihu.replace(link, 'javascript:alert(1)'), at(12))).toEqual([])
  expect(readFeed('x', worldwide(at(8)), at(8))[0]).toMatchObject({
    url: post, rank: 1, likes: 93877, reposts: 415, boost: 3.1,
  })
  expect(readFeed('x', worldwide(at(8)), at(9, 0, 4))).toEqual([])
  expect(readFeed('x', worldwide(at(8)).replace(post, 'https://x.com/search?q=test'), at(8))).toEqual([])
  expect(readFeed('x', worldwide(at(8)).replace(post, 'https://x.com.evil.org/a/status/3'), at(8))).toEqual([])
})

it('reads only public X originals with permalinks and engagement from the search view', () => {
  const script = readFileSync(new URL('../src-tauri/src/news-posts.js', import.meta.url), 'utf8')
  const read = new Function('document', 'location', 'return ' + script.slice(script.indexOf('(() =>')))
  const page = document.implementation.createHTMLDocument('')
  const tweet = (other: string) => `<article data-testid="tweet">
    <a href="${post}"><time></time></a><div data-testid="tweetText">A new release</div>
    <button data-testid="like" aria-label="2,310 Likes"></button>
    <button data-testid="retweet" aria-label="1.2万 转发"></button>${other}</article>`
  const lean = tweet('').replace(' data-testid="tweet"', '').replace('data-testid="tweetText"', 'lang="en" dir="auto"').replace('data-testid="like"', '')
  page.body.innerHTML = lean + tweet('<span data-testid="icon-lock"></span>') + tweet('<span data-testid="placementTracking"></span>')
  expect(read(page, new URL('https://x.com/home'))).toBeNull()
  expect(read(page, new URL('https://evil.test/search'))).toBeNull()
  const result = JSON.parse(read(page, new URL('https://x.com/search?q=from:alice')))
  expect(result.posts).toHaveLength(1)
  expect(result.posts[0]).toMatchObject({ id_str: '1234', favorite_count: 2310, retweet_count: 12000, full_text: 'A new release' })
})

it('normalizes account handles without accepting operators or extra requests', () => {
  expect(parseAccounts(' @alice,BOB  @Alice ')).toEqual(['Alice', 'BOB'])
  expect(parseAccounts('alice from:bob')).toBeUndefined()
  expect(parseAccounts('')).toBeUndefined()
  expect(parseAccounts(Array.from({ length: 25 }, (_, i) => 'a' + i).join(' '))).toBeUndefined()
})

it('combines cross-platform headlines, grades heat, and only repeats a revised figure', () => {
  const story: Headline = { title: '台风过后撤离人数增至30人', feed: 'x', summary: '', url: 'https://x.com/abc/status/12', rank: 2 }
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
  const next = { ...first, title: '#HelloX', url: first.url + '5', externalId: '12345', rank: 7, posts: 9999999 }
  const items = brief([next, first], [], at(8))
  expect(items.map(item => item.listings[0].title)).toEqual(['#Hello', '#HelloX'])
})

it('fetches before opening Research, preserves the draft and reuses the edition on restart', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(at(8))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    return feed === 'x' ? worldwide(Date.now()) : zhihu
  })
  const host = document.body.appendChild(document.createElement('div'))
  const navigation = createResearchNavigation()
  let news!: DailyNews
  const open = vi.fn()
  const mount = () => render(() => {
    news = createDailyNews()
    navigation.search()
    return createComponent(ResearchPanels, { navigation, news, siteSearch: true, onInsert: () => false, onExternal: open })
  }, host)
  let dispose = mount()
  try {
    await vi.waitFor(() => expect(news.unread()).toBe(true))
    expect(load).toHaveBeenCalledTimes(feeds.length)
    const search = host.querySelector<HTMLInputElement>('.source-field input')!
    search.value = '上海'
    afterUiEvent(() => search.dispatchEvent(new Event('input', { bubbles: true })))
    const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
    afterUiEvent(() => navigation.news())
    expect(host.querySelector('.daily-news')?.textContent).toContain('一段新闻摘要')
    expect(news.unread()).toBe(false)
    expect(host.querySelectorAll('.daily-story')).toHaveLength(2)
    click('.daily-filters [data-feed=x]')
    expect(host.querySelectorAll('.daily-story')).toHaveLength(1)
    expect(host.querySelector('.daily-story')?.textContent).toContain('93,877')
    click('.daily-body h3 a')
    expect(open).toHaveBeenCalledWith('https://x.com/alice/status/1234')
    click('.daily-news header button')
    expect(search.value).toBe('上海')
    afterUiEvent(() => navigation.news())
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
    afterUiEvent(() => navigation.news())
    click('.daily-filters [data-feed=zhihu]')
    expect(host.querySelectorAll('.daily-story')).toHaveLength(1)
    load.mockClear()
    expect(host.querySelector('.daily-news header')?.textContent).not.toContain('X 账号')
    expect(host.querySelector('.daily-menu')).toBeNull()
    click('.daily-more')
    expect(host.querySelector('.daily-menu')?.textContent).toContain(t('Refresh trends'))
    expect(host.querySelector('.daily-menu button')?.textContent).toBe(t('Manage tracked X accounts'))
    click('.daily-menu button')
    expect(host.querySelector('.daily-menu')).toBeNull()
    const accounts = host.querySelector<HTMLTextAreaElement>('.daily-settings textarea')!
    accounts.value = '@alice'
    afterUiEvent(() => accounts.dispatchEvent(new Event('input', { bubbles: true })))
    click('.daily-settings button[type=submit]')
    await vi.waitFor(() => expect(load.mock.calls).toEqual([['x', ['alice']]]))
    expect(allStories(news.editions()[0])).toHaveLength(2)
  } finally { dispose() }
})

it('retries only unavailable feeds, preserving published stories even when a retry fails', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    if (feed === 'x') return worldwide(Date.now())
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
    expect(load.mock.calls.map(c => c[0])).toEqual(['zhihu'])
    expect(news.editions()).toHaveLength(1)
  } finally { dispose() }
})

it('keeps cached rankings through a failed refresh and retries both boards', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed =>
    feed === 'x' ? worldwide(Date.now()) : zhihu)
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => { news = createDailyNews(); return null }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(2))
    const cached = news.editions()[0]
    load.mockRejectedValue(new Error('offline'))
    news.refresh()
    await vi.waitFor(() => expect(news.failed()).toBe(true))
    expect(news.editions()[0]).toBe(cached)
    load.mockClear().mockImplementation(async feed => feed === 'x' ? worldwide(Date.now()).replace('93877', '67890') : '')
    news.retry()
    await vi.waitFor(() => expect(news.editions()[0].missing).toEqual(['zhihu']))
    expect(load.mock.calls.map(call => call[0])).toEqual(feeds)
    expect(news.editions()[0].stories).toHaveLength(2)
    expect(news.editions()[0].stories.flatMap(s => s.listings).find(row => row.feed === 'x')?.likes).toBe(67890)
  } finally { dispose() }
})

it('keeps every question in its own tab even when the combined brief fills up or repeats', () => {
  const rows = readFeed('zhihu', JSON.stringify({ data: Array.from({ length: 118 }, (_, i) =>
    ({ link: link + i, title: '话题' + i, hourly: i >= 30, newViews: 500 })) }), at(8))
  const stories = brief(rows, [], at(8))
  expect(stories).toHaveLength(100)
  const morning = { slot: at(8), fetched: at(8), stories, missing: [], extra: boardExtras(rows, stories, []) }
  expect(allStories(morning)).toHaveLength(118)
  const midday = brief(rows, [morning], at(12))
  expect(midday).toHaveLength(18)
  morning.stories[0].digest = { title: '追踪事件', summary: '该事件的最新进展已向公众公布。', source: link }
  const extra = boardExtras(rows, midday, [morning])
  expect(extra).toHaveLength(100)
  expect(extra[0].digest).toEqual(morning.stories[0].digest)
  expect(midday[0].listings[0]).toMatchObject({ hourly: true, newViews: 500 })
})

it('offers a related search and brings an attributed matching excerpt back to the same board', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  vi.spyOn(newsFeed, 'load').mockImplementation(async feed => feed === 'x' ? worldwide(at(12)) : JSON.stringify({ data: [{ title: '热门事件', link }] }))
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
  const navigation = createResearchNavigation()
  let news!: DailyNews
  const dispose = render(() => {
    news = createDailyNews()
    navigation.search()
    return createComponent(ResearchPanels, { navigation, news, siteSearch: true, onInsert: () => false })
  }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(2))
    const current = () => news.editions()[0].stories.find(s => s.listings[0].feed === 'zhihu')!
    const story = current()
    expect(topicQuote(story, 'https://x.com.evil.org/alice/status/123', excerpt)).toBeUndefined()
    expect(topicQuote(story, href, '完全无关的内容，无论字数多长都不应该选为该条热点的摘要。')).toBeUndefined()
    const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
    afterUiEvent(() => navigation.news())
    expect(host.querySelector('.daily-filters .daily-info')!.textContent).toContain('2')
    click('.daily-filters [data-feed=zhihu]')
    click('.daily-explore')
    expect(load).not.toHaveBeenCalled()
    expect(host.querySelector('.daily-context')!.textContent).toContain('热门事件')
    afterUiEvent(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await vi.waitFor(() => expect(current().quote?.url).toBe(href))
    expect(load).toHaveBeenCalledWith({ query: '热门事件', sites: ['x', 'zhihu'] }, 0)
    click('.daily-context button')
    expect(host.querySelector('.daily-filters [data-feed=zhihu]')!.getAttribute('aria-pressed')).toBe('true')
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
  const rows = readFeed('zhihu', JSON.stringify({ data: titles.map((title, i) => ({ title, link: link + i })) }), at(8))
  const stories = brief(rows, [], at(8))
  expect(stories.map(story => story.listings[0].rank)).toEqual([4, 1, 3, 2, 5])
  expect(stories.map(story => story.listings[0].title)).toContain('体育决赛')
})

it('combines complementary sentences once and keeps the same summary in Research', () => {
  const row = { feed: 'x' as const, title: '发布新款芯片', summary: '发布新款芯片。采用新工艺。', url: 'https://x.com/abc/status/1', rank: 1 }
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
    feed === 'x' ? worldwide(Date.now()) : zhihu)
  const host = document.body.appendChild(document.createElement('div'))
  let news!: DailyNews
  const dispose = render(() => { news = createDailyNews(); return null }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.stories).toHaveLength(2))
    afterUiEvent(() => news.markRead(at(8)))
    now.mockReturnValue(at(8, 14))
    window.dispatchEvent(new Event('focus'))
    expect(load).toHaveBeenCalledTimes(2)
    now.mockReturnValue(at(8, 15))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(news.editions()[0].fetched).toBe(at(8, 15)))
    expect(news.unread()).toBe(false)
    load.mockImplementation(async feed => feed === 'x' ? worldwide(Date.now()).replace('Hello', 'Next').replace('1234', '1235') : zhihu)
    now.mockReturnValue(at(8, 30))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(news.editions()[0].stories).toHaveLength(3))
    expect(news.unread()).toBe(true)
    expect(news.editions()[0].stories.at(-1)?.listings[0].earlier).toBe(at(8, 15))
  } finally { dispose() }
})

it('offers X sign-in only after a failed session, leaving Zhihu readable and retrying X alone', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    if (feed === 'x') throw 'site-login'
    return zhihu
  })
  const host = document.body.appendChild(document.createElement('div'))
  const navigation = createResearchNavigation()
  let news!: DailyNews
  const dispose = render(() => {
    news = createDailyNews()
    navigation.search()
    return createComponent(ResearchPanels, { navigation, news, siteSearch: true, onInsert: () => false })
  }, host)
  try {
    await vi.waitFor(() => expect(news.editions()[0]?.missing).toEqual(['x']))
    afterUiEvent(() => navigation.news())
    expect(news.needsXLogin()).toBe(true)
    expect(host.querySelector('.daily-story')?.textContent).toContain('一段新闻摘要')
    expect(host.querySelector('dialog')).toBeNull()
    load.mockClear().mockResolvedValue(worldwide(at(12)))
    news.retry()
    await vi.waitFor(() => expect(news.editions()[0].missing).toEqual([]))
    expect(load.mock.calls.map(call => call[0])).toEqual(['x'])
    expect(news.needsXLogin()).toBe(false)
  } finally { dispose() }
})

it('migrates only after commit, searches old issues locally and restores the exact topic on Back', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(at(12))
  vi.spyOn(newsArchive, 'enabled').mockReturnValue(true)
  const issue = (slot: number) => ({
    slot, fetched: slot, missing: [], candidates: { x: 2 },
    stories: [1, 2].map(rank => ({
      heat: 2 as const, update: false, digest: null,
      listings: [{ feed: 'x' as const, rank, title: '芯片 ' + rank, summary: '历史正文', url: post + rank }],
    })),
  })
  const newest = issue(at(12))
  const older = issue(at(18, 0, -10))
  const legacy = JSON.stringify([newest])
  localStorage.setItem(newsKey, legacy)
  const open = vi.spyOn(newsArchive, 'open').mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValue({ slots: [newest.slot, older.slot], recent: [newest] })
  const search = vi.spyOn(newsArchive, 'search').mockResolvedValue([older.slot])
  const load = vi.spyOn(newsArchive, 'load').mockResolvedValue(older)
  const network = vi.spyOn(newsFeed, 'load').mockRejectedValue('unexpected network')
  const host = document.body.appendChild(document.createElement('div'))
  const navigation = createResearchNavigation()
  const dispose = render(() => {
    const news = createDailyNews()
    navigation.news()
    return createComponent(ResearchPanels, { navigation, news, siteSearch: true, onInsert: () => false })
  }, host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  try {
    await vi.waitFor(() => expect(host.querySelector('.daily-news [role=alert]')).toBeTruthy())
    expect(localStorage.getItem(newsKey)).toBe(legacy)
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(host.querySelectorAll('.daily-news option')).toHaveLength(2))
    expect(open).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(newsKey)).toBeNull()
    click('.daily-more')
    const history = Array.from(host.querySelectorAll<HTMLButtonElement>('.daily-menu button'))
      .find(b => b.textContent === t('Search news history'))!
    afterUiEvent(() => history.click())
    host.querySelector<HTMLInputElement>('.daily-history input')!.value = '历史正文'
    click('.daily-history [type=submit]')
    await vi.waitFor(() => expect(host.querySelectorAll('.daily-news option')).toHaveLength(1))
    expect(search).toHaveBeenCalledWith('历史正文')
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith(older.slot))
    await vi.waitFor(() => expect(host.querySelector('.daily-filters')?.getAttribute('aria-busy')).toBe('false'))
    click('.daily-filters [data-feed=x]')
    click('article[data-story="x:12342"] .daily-explore')
    expect(navigation.request()?.slot).toBe(older.slot)
    expect(host.querySelector<HTMLInputElement>('.source-field input')!.value).toBe('芯片 2')
    click('.source-research .sources-heading button')
    expect(host.querySelector('.daily-returned')?.getAttribute('data-story')).toBe('x:12342')
    expect(host.querySelector('.daily-filters [aria-pressed=true]')?.getAttribute('data-feed')).toBe('x')
    expect(host.querySelector<HTMLInputElement>('.daily-history input')!.value).toBe('历史正文')
    expect(load).toHaveBeenCalledTimes(1)
    expect(network).not.toHaveBeenCalled()
  } finally { dispose() }
})

it('retries a failed snapshot before writing only the changed story metadata', async () => {
  vi.spyOn(newsArchive, 'enabled').mockReturnValue(true)
  vi.spyOn(newsArchive, 'open').mockResolvedValue({ slots: [], recent: [] })
  const write = vi.spyOn(newsArchive, 'write').mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined)
  const host = document.body.appendChild(document.createElement('div'))
  let archive!: ReturnType<typeof createArchive>
  const dispose = render(() => { archive = createArchive(); return null }, host)
  try {
    await archive.open()
    const slot = at(12)
    const rows = [...readFeed('x', worldwide(slot), slot), ...readFeed('zhihu', zhihu, slot)]
    const edition = { slot, fetched: slot, missing: [], stories: brief(rows, [], slot) }
    afterUiEvent(() => archive.save(edition))
    await vi.waitFor(() => expect(archive.storageError()).toBe(true))
    const digest = { title: '新标题', summary: '这是一段完整的摘要内容。', source: '' }
    afterUiEvent(() => archive.annotate({ ...edition, stories: [edition.stories[0], { ...edition.stories[1], digest }] }))
    await archive.flush()
    await vi.waitFor(() => expect(archive.storageError()).toBe(false))
    expect(write.mock.calls.map(([request]) => request.action)).toEqual(['save', 'save', 'annotate'])
    expect(write.mock.calls[1][0]).toEqual(write.mock.calls[0][0])
    const change = write.mock.calls[2][0]
    if (change.action !== 'annotate') throw Error('Expected a metadata patch')
    expect(change.changes).toHaveLength(1)
    expect(change.changes[0]).toMatchObject({ position: 1, metadata: { digest } })
    expect(change.changes[0].metadata).not.toHaveProperty('listings')
  } finally { dispose() }
})
