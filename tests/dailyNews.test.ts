import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { brief, feeds, newsSlot, readFeed, type Headline } from '../src/core/dailyNews'
import { createDailyNews, newsFeed, type DailyNews } from '../src/io/dailyNews'
import SourceSearch from '../src/ui/SourceSearch'
import { afterUiEvent } from './uiEvents'

const at = (h: number, m = 0, d = 2) => new Date(2026, 11, d, h, m).getTime()
const link = 'https://www.rfi.fr/cn/story'
const xml = (url = link) => `<rss><channel><item><title><![CDATA[世界新闻]]></title>
  <description>新闻 &amp; 摘要</description><link>${url}</link>
  <pubDate>${new Date(at(8)).toUTCString()}</pubDate></item></channel></rss>`
const hot = JSON.stringify({ data: { cards: [{ content: [
  { word: '热门事件', desc: '一段新闻摘要', hotScore: '56789', rawUrl: 'https://www.baidu.com/s?wd=hot' },
] }] } })

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem('onebox.daily-news.v1')
  localStorage.removeItem('onebox.daily-news.v1.read')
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

it('keeps bounded descriptions and real heat values, excluding stale or untrusted items', () => {
  expect(readFeed('rfi', xml(), at(12))[0]).toMatchObject({ title: '世界新闻', summary: '新闻 & 摘要', url: link })
  expect(readFeed('rfi', xml(), at(12, 0, 3))).toEqual([])
  expect(readFeed('rfi', xml('https://www.rfi.fr.other.test/'), at(12))).toEqual([])
  expect(readFeed('rfi', xml('javascript:alert(1)'), at(12))).toEqual([])
  expect(readFeed('baidu', hot, at(8))[0].index).toBe(56789)
})

it('combines syndicated headlines, grades heat, and only reprints a verified change of figure', () => {
  const story: Headline = { title: '台风过后撤离人数增至30人', feed: 'world', summary: '受台风影响，救援仍在继续。',
    published: at(7), url: 'https://www.chinanews.com.cn/1', rank: 1 }
  const other = { ...story, title: '台风过后撤离人数已增至30人', url: link, feed: 'rfi' as const }
  const single = { ...other, title: '城市运动会开幕', summary: '首日举行了六场比赛', url: link + '2', rank: 9 }
  const stories = brief([story, other, single], [], at(8))
  expect(stories).toHaveLength(2)
  expect(stories[0]).toMatchObject({ coverage: 2, heat: 3 })
  expect(stories[1].heat).toBe(1)
  const history = [{ slot: at(8), fetched: at(8), stories, missing: [] }]
  expect(brief([other, single], history, at(12))).toEqual([])
  expect(brief([{ ...other, title: '台风过后撤离人数增至45人', published: at(11) }], history, at(12))[0].update).toBe(true)
})

it('fetches before opening Research, preserves the draft and reuses the edition on restart', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(at(8))
  const load = vi.spyOn(newsFeed, 'load').mockImplementation(async feed => {
    if (feed === 'baidu') return hot
    if (feed === 'rfi') return xml()
    if (feed === 'bbc') return xml('https://www.bbc.com/zhongwen/story')
    return xml('https://www.chinanews.com.cn/story')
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
    click('.daily-body a[href*=baidu]')
    expect(open).toHaveBeenCalledWith('https://www.baidu.com/s?wd=hot')
    click('.daily-news header button')
    expect(search.value).toBe('上海')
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
    if (feed === 'baidu') return hot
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
    load.mockImplementation(async feed => feed === 'rfi' ? xml() : '')
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(news.editions()[0].stories.length).toBe(2))
    expect(load.mock.calls.map(c => c[0])).toEqual(['china', 'world', 'rfi', 'bbc'])
    expect(news.editions()).toHaveLength(1)
  } finally { dispose() }
})
