import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { sourceSession, type SearchSnapshot } from '../src/io/sourceSession'
import { sideBrowser } from '../src/io/browser'
import { desktopAttachments } from '../src/io/tauri'
import { ai, type AiEvent } from '../src/io/ai'
import { translateSource, localTranslation, translationPreference } from '../src/io/translation'
import { mergeSource, sourceStore } from '../src/io/sourceStore'
import { downloadSourceBlocks, sourceBlocks } from '../src/core/sourceNotes'
import { serializeMarkdownForFile } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { afterUiEvent } from './uiEvents'
import { isAnimation, postLink, publicationTime, recentSearches, saveSearches, siteSearch, sources } from '../src/io/siteSearch'
import { selectedPassage } from '../src/ui/SourcePreview'
import SourceSearch from '../src/ui/SourceSearch'

afterEach(() => {
  localStorage.removeItem(translationPreference)
  localStorage.removeItem('onebox.sourceSearch.sites')
  localStorage.removeItem('onebox.sourceSearch.recent')
})

const code = readFileSync(new URL('../src-tauri/src/site-search.js', import.meta.url), 'utf8')
const mediaCode = readFileSync(new URL('../src-tauri/src/site-media.js', import.meta.url), 'utf8')
const reader = (script: string, whole = false) => new Function('document', 'location', 'return ((mediaFor, whole) => (' + script + '))(' + mediaCode + ', ' + whole + ')')
const read = reader(code)
const loginCode = readFileSync(new URL('../src-tauri/src/site-login.js', import.meta.url), 'utf8')
const watchLogin = new Function('document', 'location', loginCode)
function snapshot(html: string, url: string) {
  const page = document.implementation.createHTMLDocument('')
  page.body.innerHTML = html
  return JSON.parse(read(page, new URL(url)))
}

it('only passes X post IDs to public lookup, stripping query and media suffixes', () => {
  expect(postLink('https://twitter.com/jack/status/20/photo/1?s=123')).toBe('https://x.com/i/status/20')
  expect(postLink('https://x.com.evil.org/jack/status/20')).toBeUndefined()
  expect(postLink('https://user@x.com/jack/status/20')).toBeUndefined()
  expect(postLink('AI 笔记')).toBeUndefined()
})

it('reads rendered post text and article titles but never imports form values or off-site links', () => {
  const x = snapshot(`<article data-testid="tweet"><a href="https://x.com/test/status/12?s=1"><time>today</time></a>
    <div data-testid="User-Name">Person</div><div data-testid="tweetText">中文 &amp; AI</div></article>`, 'https://x.com/search')
  expect(sources('x', [...x.items, ...x.items, { title: 'Fake', href: 'https://x.com.fake.org/test/status/12' }]))
    .toEqual([{ title: 'Person @test', excerpt: '中文 & AI', href: 'https://x.com/test/status/12' }])
  const zh = snapshot(`<div class="SearchResult-Card"><div class="ContentItem">
    <h2><a href="https://www.zhihu.com/question/42/answer/14?ref=1">回答</a></h2>
    <div class="RichText">实际内容</div></div></div>`, 'https://www.zhihu.com/search')
  expect(sources('zhihu', zh.items)).toEqual([{ title: '回答', excerpt: '实际内容', truncated: true, href: 'https://www.zhihu.com/question/42/answer/14' }])
  expect(snapshot('<input value="private">', 'https://x.com/i/jf/onboarding/web')).toEqual({ status: 'login' })
  expect(snapshot('<div class="SignFlow"></div>', 'https://www.zhihu.com/search')).toEqual({ status: 'login' })
  expect(snapshot('', 'https://www.zhihu.com/search')).toBeNull()
})

it('removes unsupported SSO controls only on X sign-in, including late-rendered buttons', async () => {
  const page = Object.assign(document.createElement('div'), { documentElement: document.createElement('html') })
  page.innerHTML = `<button>使用手机继续</button><button aria-label="通过 Google 继续"><span>G</span></button>
    <iframe src="https://accounts.google.com/gsi/button"></iframe><input autocomplete="username"><button>继续</button>`
  const login = new URL('https://x.com/i/jf/onboarding/web?mode=login')
  const visible = () => [...page.querySelectorAll<HTMLElement>('button, iframe, input, [role=button]')]
    .filter(node => node.style.display !== 'none').map(node => node.textContent || node.tagName)
  watchLogin(page, new URL('https://www.zhihu.com/signin'))
  expect(visible()).toContain('G')
  watchLogin(page, login)
  expect(visible()).toEqual(['使用手机继续', 'INPUT', '继续'])
  page.insertAdjacentHTML('beforeend', '<div role="button">使用 Apple 继续</div>')
  await vi.waitFor(() => expect(visible()).toEqual(['使用手机继续', 'INPUT', '继续']))
})

it('masks the feed on document load and on in-place sign-in transitions', async () => {
  for (const url of ['https://x.com/home', 'https://www.zhihu.com/']) {
    const page = document.implementation.createHTMLDocument('')
    watchLogin(page, new URL(url))
    expect(page.documentElement.style.display).toBe('none')
    expect(page.documentElement.hasAttribute('data-onebox-resume')).toBe(true)
  }
  const page = document.implementation.createHTMLDocument('')
  const location = new URL('https://x.com/i/flow/login')
  watchLogin(page, location)
  page.body.innerHTML = '<input autocomplete="one-time-code">'
  expect(page.documentElement.style.display).toBe('')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(page.documentElement.hasAttribute('data-onebox-resume')).toBe(false)
  page.body.innerHTML = '<a href="/notifications"></a>'
  await vi.waitFor(() => expect(page.documentElement.style.display).toBe('none'))
})

it('keeps X retries public and only offers sign-in for Zhihu', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"title":"One","href":"https://x.com/user/status/1"}]}')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"title":"Two","href":"https://zhuanlan.zhihu.com/p/22"}]}')
  const onInsert = vi.fn(() => true)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, {
    onInsert, onClose() {},
  }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    expect(start).not.toHaveBeenCalled()
    expect(host.querySelector('.browser-panel')).toBeNull()
    afterUiEvent(() => {
      input.value = '笔记 #AI'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('button[type=submit]')
    await vi.waitFor(() => expect(host.querySelector('.source-notice button')?.textContent).toContain('重试'))
    expect(start).toHaveBeenCalledWith('x', '笔记 #AI', undefined)
    expect(host.querySelector('dialog[open]')).toBeNull()
    click('.source-notice button')
    await vi.waitFor(() => expect(host.querySelector('.source-row')?.textContent).toContain('One'))
    expect(host.querySelector('.source-row svg[aria-label="X"] path')).toBeTruthy()
    expect(host.querySelector('.source-tools .source-mark')).toBeNull()
    expect(start).toHaveBeenNthCalledWith(2, 'x', '笔记 #AI', undefined)
    expect(host.querySelector('dialog[open]')).toBeNull()
    click('.source-row input')
    click('.source-tabs button:last-child')
    click('.source-tabs button:first-child')
    click('button[type=submit]')
    await vi.waitFor(() => expect(host.querySelector('.source-notice button')?.textContent).toContain('登录'))
    click('.source-notice button')
    await vi.waitFor(() => expect(host.querySelector('.source-row')?.textContent).toContain('Two'))
    expect(start).toHaveBeenCalledWith('zhihu', '笔记 #AI', expect.anything())
    expect(host.querySelector('.source-detail h2')?.textContent).toBe('Two')
    expect(host.querySelector('.source-row .source-mark')?.textContent).toBe('知乎')
    expect(host.querySelector('.source-tools .source-mark')).toBeNull()
    expect(host.querySelector('.source-mark svg')).toBeNull()
    click('.source-row input')
    click('footer .source-connect')
    expect(onInsert).toHaveBeenCalledWith([expect.objectContaining({ title: 'One' }), expect.objectContaining({ title: 'Two' })])
  } finally {
    dispose()
    host.remove()
    for (const mock of [start, frame, poll]) mock.mockRestore()
  }
})

it('reads X role cards without test IDs and skips the nested quote', () => {
  const result = snapshot(`<ul><li><div role="article">
    <a href="https://x.com/example/status/72"></a>
    <a href="https://x.com/example"><div dir="auto">Example</div></a>
    <div lang="zh" dir="auto">rattle 测试</div>
    <div role="article"><a href="https://x.com/other/status/12"></a><div lang="en" dir="auto">Quote</div></div>
    </div></li></ul>`, 'https://x.com/search?q=rattle')
  expect(sources('x', result.items)).toEqual([
    { title: 'Example @example', excerpt: 'rattle 测试', href: 'https://x.com/example/status/72' },
  ])
})

it('lets users cancel or retry even when WebKit never calls back', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll').mockImplementation(() => new Promise<string | null>(() => {}))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, { onInsert: () => true, onClose() {} }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    vi.useFakeTimers()
    afterUiEvent(() => {
      input.value = 'rattle'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('button[type=submit]')
    await vi.advanceTimersByTimeAsync(18001)
    afterUiEvent(() => {})
    expect(poll).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('搜索超时')
    click('.source-notice button')
    await vi.advanceTimersByTimeAsync(10)
    expect(start).toHaveBeenCalledTimes(2)
    click('.source-notice button')
    await vi.advanceTimersByTimeAsync(18001)
    expect(host.querySelector('.source-notice')).toBeNull()
    expect(input.value).toBe('rattle')
  } finally {
    vi.useRealTimers()
    dispose()
    host.remove()
    for (const mock of [start, frame, poll]) mock.mockRestore()
  }
})

function scrollNearEnd(host: HTMLElement) {
  const list = host.querySelector<HTMLElement>('.source-list')!
  Object.defineProperties(list, {
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, get: () => list.querySelectorAll('.source-row').length * 100 },
  })
  list.scrollTop = list.scrollHeight - 650
  afterUiEvent(() => list.dispatchEvent(new Event('scroll')))
}

it('appends unique posts in batches of 20 and keeps earlier selections while scrolling', async () => {
  const batch = (first: number, last: number) => JSON.stringify({
    status: 'ready', paged: true,
    items: Array.from({ length: last - first + 1 }, (_, i) => ({
      title: 'Post ' + (first + i), href: 'https://x.com/u/status/' + (first + i),
    })),
  })
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const advance = vi.spyOn(siteSearch, 'advance').mockResolvedValueOnce(true).mockResolvedValue(false)
  const poll = vi.spyOn(siteSearch, 'poll').mockResolvedValueOnce(batch(1, 12))
    .mockResolvedValueOnce(batch(9, 23)).mockResolvedValue(batch(20, 41))
  const host = document.createElement('div')
  document.body.append(host)
  const onInsert = vi.fn(() => true)
  const dispose = render(() => createComponent(SourceSearch, { onInsert, onClose() {} }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  const titles = () => [...host.querySelectorAll('.source-row strong')].map(n => n.textContent)
  const settle = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    afterUiEvent(() => {})
  }
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    vi.useFakeTimers()
    afterUiEvent(() => {
      input.value = 'rattle'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('button[type=submit]')
    await settle(1000)
    expect(titles()).toHaveLength(20)
    expect(titles().at(-1)).toBe('Post 20')
    expect(advance).toHaveBeenCalledTimes(1)
    click('.source-row input')
    expect(host.querySelector('.source-pages')).toBeNull()
    const first = host.querySelector('.source-row')
    scrollNearEnd(host)
    await settle(50)
    expect(titles()).toHaveLength(40)
    expect(titles()[20]).toBe('Post 21')
    expect(titles().at(-1)).toBe('Post 40')
    expect(host.querySelector('.source-detail h2')?.textContent).toBe('@u')
    click('.source-row:nth-child(21) input')
    expect(host.querySelector('.source-row')).toBe(first)
    expect(host.querySelector<HTMLInputElement>('.source-row input')!.checked).toBe(true)
    expect(poll).toHaveBeenCalledTimes(3)
    scrollNearEnd(host)
    await settle(5000)
    expect(titles()).toHaveLength(41)
    expect(titles().at(-1)).toBe('Post 41')
    const calls = poll.mock.calls.length
    scrollNearEnd(host)
    await settle(100)
    expect(poll).toHaveBeenCalledTimes(calls)
    expect(start).toHaveBeenCalledTimes(1)
    click('footer .source-connect')
    expect(onInsert).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Post 1' }), expect.objectContaining({ title: 'Post 21' }),
    ])
  } finally {
    vi.useRealTimers()
    dispose()
    host.remove()
    for (const mock of [start, frame, advance, poll]) mock.mockRestore()
  }
})

it('remembers submitted searches across visits and can replay, remove and clear them', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll').mockResolvedValue('{"status":"empty"}')
  const post = vi.spyOn(siteSearch, 'post').mockResolvedValue({
    title: 'Temporary result', href: 'https://x.com/user/status/20', excerpt: 'Temporary excerpt',
  })
  const host = document.createElement('div')
  document.body.append(host)
  const mount = () => render(() => createComponent(SourceSearch, { onClose() {}, onInsert: () => true }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  const enter = (text: string) => afterUiEvent(() => {
    const input = host.querySelector<HTMLInputElement>('input[type=search]')!
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  saveSearches([])
  let dispose = mount()
  try {
    enter('  笔记  ')
    expect(recentSearches()).toEqual([])
    click('button[type=submit]')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    click('.source-tabs button:last-child')
    click('.source-tabs button:first-child')
    click('button[type=submit]')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    enter('笔记')
    click('button[type=submit]')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3))
    enter('https://x.com/user/status/20?s=123')
    click('button[type=submit]')
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect(recentSearches()).toEqual([
      { sites: ['x'], query: 'https://x.com/i/status/20' },
      { sites: ['zhihu'], query: '笔记' },
      { sites: ['x'], query: '笔记' },
    ])
    dispose()
    dispose = mount()
    const history = [...host.querySelectorAll<HTMLButtonElement>('.source-repeat')]
    expect(history.map(button => button.textContent)).toEqual(['https://x.com/i/status/20', '笔记', '笔记'])
    expect(history[2].title).toBe('笔记 · X')
    expect(host.querySelector('.source-results')).toBeNull()
    click('.source-recent-row:nth-child(2) .source-repeat')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(4))
    expect(start).toHaveBeenLastCalledWith('zhihu', '笔记', undefined)
    expect(recentSearches()[0]).toEqual({ sites: ['zhihu'], query: '笔记' })
    enter('')
    click('.source-recent-row > button:last-child')
    expect(recentSearches()).toHaveLength(2)
    click('.source-recent header button')
    expect(recentSearches()).toEqual([])
    expect(host.querySelector('.source-recent')).toBeNull()
    expect(start).toHaveBeenCalledTimes(4)
  } finally {
    dispose()
    host.remove()
    saveSearches([])
    for (const mock of [start, frame, poll, post]) mock.mockRestore()
  }
})

it('limits local history to the 20 most recent searches', () => {
  try {
    saveSearches(Array.from({ length: 25 }, (_, i) => ({ sites: ['x'], query: String(i) })))
    expect(recentSearches()).toHaveLength(20)
    expect(recentSearches().at(-1)?.query).toBe('19')
  } finally { saveSearches([]) }
})

it('mixes two independent sources into 20-result pages with stable overflow', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll').mockImplementation(async site => JSON.stringify({
    status: 'ready', items: Array.from({ length: 20 }, (_, i) => ({
      title: site + String(i), href: site === 'x' ? 'https://x.com/user/status/' + i : 'https://zhuanlan.zhihu.com/p/' + i,
    })),
  }))
  let latest!: SearchSnapshot
  const session = sourceSession('Rattle', ['x', 'zhihu'], snapshot => { latest = snapshot })
  try {
    session.start()
    expect(start).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(latest.busy).toBe(false))
    expect(latest.rows).toHaveLength(20)
    expect(latest.rows.filter(item => item.site === 'zhihu')).toHaveLength(10)
    const first = latest.rows
    session.next()
    expect(latest.rows).toHaveLength(40)
    expect(latest.rows.slice(0, 20)).toEqual(first)
    expect(latest.more).toBe(false)
    expect(poll).toHaveBeenCalledTimes(2)
  } finally {
    await session.close()
    for (const mock of [start, frame, poll]) mock.mockRestore()
  }
})

it('keeps other sources usable when one needs login and only retries that source', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"title":"Answer","href":"https://zhuanlan.zhihu.com/p/22"}]}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"title":"Post","href":"https://x.com/a/status/42"}]}')
  let latest!: SearchSnapshot
  const session = sourceSession('Rattle', ['x', 'zhihu'], snapshot => { latest = snapshot })
  try {
    session.start()
    await vi.waitFor(() => expect(latest.busy).toBe(false))
    expect(latest.issues).toEqual([{ site: 'x', kind: 'login' }])
    expect(latest.rows.map(r => r.title)).toEqual(['Answer'])
    session.retry('x')
    await vi.waitFor(() => expect(latest.busy).toBe(false))
    expect(latest.rows.map(r => r.title)).toEqual(['Answer', 'Post'])
    expect(start.mock.calls.map(call => call[0])).toEqual(['x', 'zhihu', 'x'])
  } finally {
    await session.close()
    for (const mock of [start, frame, poll]) mock.mockRestore()
  }
})

it('expands a truncated card, opens its original in the shared browser, and inserts the expanded text', async () => {
  const href = 'https://x.com/example/status/42'
  const text = 'First paragraph\n\n' + '细节'.repeat(900)
  const onInsert = vi.fn(async () => ['/workspace/2026-12-20_Rattle.md'])
  const detail = vi.spyOn(siteSearch, 'detail').mockResolvedValue({ excerpt: text })
  const mocks = [
    vi.spyOn(siteSearch, 'post').mockResolvedValue({ title: 'Author', href, excerpt: 'First' }),
    detail, vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'poll').mockImplementation(async site => JSON.stringify(site === 'x'
      ? { status: 'ready', items: [{ href, title: 'Author', excerpt: 'First paragraph 显示更多' }] }
      : { status: 'empty' })),
    vi.spyOn(sideBrowser, 'open').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'bounds').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'visible').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'events').mockResolvedValue(() => {}),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, { onInsert, onClose() {} }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    afterUiEvent(() => {
      input.value = 'Rattle'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('.source-tabs button:last-child')
    click('button[type=submit]')
    await vi.waitFor(() => expect([...host.querySelectorAll('.source-detail .source-prose > p')]
      .map(p => p.textContent)).toEqual(text.split('\n\n')))
    expect(recentSearches()).toEqual([{ sites: ['x', 'zhihu'], query: 'Rattle' }])
    expect(host.textContent).not.toContain('显示更多')
    expect(sideBrowser.open).not.toHaveBeenCalled()
    click('.source-tools .source-open')
    await vi.waitFor(() => expect(sideBrowser.open).toHaveBeenCalledWith(href, expect.anything()))
    click('.browser-toolbar button:last-child')
    click('.source-tools button:last-of-type')
    await vi.waitFor(() => expect(host.textContent).toContain('2026-12-20_Rattle.md'))
    expect(onInsert).toHaveBeenCalledWith([expect.objectContaining({ keyword: 'Rattle', excerpt: text, href })])
    expect(detail).toHaveBeenCalledTimes(1)
  } finally {
    dispose()
    host.remove()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('hides trailing X share links in saved results and MD clips while preserving references and the original', async () => {
  const href = 'https://x.com/author/status/123'
  const quote = 'https://x.com/author/status/456?a=example&s=20'
  const body = '上海网约车\nhttps://x.com/author/status/10\n后续内容\nhttps://example.org/status/789'
  const excerpt = body + '\n\n' + quote + ' \r\nhttps://twitter.com/other/status/789?s=20'
  const item = { site: 'x' as const, href, title: 'Author', keyword: '上海网约车', excerpt }
  const load = vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [item], more: false })
  const onInsert = vi.fn(() => true)
  saveSearches([{ query: item.keyword, sites: ['x'] }])
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onInsert, onClose() {} }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  try {
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe(body))
    expect(host.querySelector('.source-row')?.textContent).toContain(body)
    expect(host.textContent).not.toContain(quote)
    expect(host.querySelector('.source-open')?.getAttribute('href')).toBe(href)
    expect(host.querySelector('.source-commands .source-mark')).toBeNull()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-insert')!.click())
    expect(onInsert).toHaveBeenCalledWith([expect.objectContaining({ href, excerpt: body })])
    expect(item.excerpt).toBe(excerpt)
  } finally {
    dispose()
    host.remove()
    load.mockRestore()
  }
})

it('reads the exact Zhihu answer despite quoted links, long IDs and collapsed text', () => {
  const extract = reader(readFileSync(new URL('../src-tauri/src/site-detail.js', import.meta.url), 'utf8'))
  const page = document.implementation.createHTMLDocument('')
  const href = new URL('https://www.zhihu.com/question/33/answer/1234567890123456789')
  page.body.innerHTML = `<div class="AnswerItem" data-zop='{"itemId":1}'>
    <div class="RichContent-inner"><a href="${href}">unrelated</a></div></div>
    <div class="AnswerItem" data-zop='{"itemId": "1234567890123456789"}'>
      <div class="RichContent is-collapsed"><div class="RichContent-inner">
        <div class="RichText">正确正文</div></div><button class="ContentItem-expandButton">阅读全文</button></div></div>`
  const expand = page.querySelector('button')!
  expand.onclick = () => expand.parentElement!.classList.remove('is-collapsed')
  expect(extract(page, href)).toBeNull()
  expect(JSON.parse(extract(page, href)).excerpt).toBe('正确正文')
  expand.textContent = '开通盐选会员，阅读全文'
  expect(JSON.parse(extract(page, href))).toEqual({ status: 'paid' })
  page.body.innerHTML = '<div class="Modal-signFlow"></div>'
  expect(JSON.parse(extract(page, href))).toEqual({ status: 'login' })
})

it('captures the position and paragraph break of a selection across highlighted matches', () => {
  const prose = document.createElement('div')
  prose.innerHTML = '<p>重复</p><p>开始<mark>重复</mark></p><p>末尾</p>'
  const range = document.createRange()
  range.setStart(prose.querySelector('mark')!.firstChild!, 0)
  range.setEnd(prose.lastChild!.firstChild!, 1)
  expect(selectedPassage(prose, range)).toEqual({
    excerpt: '重复\n\n末', passage: { text: '重复\n\n开始重复\n\n末尾', from: 6 },
  })
})

it('extracts just the requested original and renders full source paragraphs with their link', () => {
  const detailCode = readFileSync(new URL('../src-tauri/src/site-detail.js', import.meta.url), 'utf8')
  const extract = reader(detailCode)
  const page = document.implementation.createHTMLDocument('')
  const href = 'https://x.com/u/status/22'
  page.body.innerHTML = '<article><a href="https://x.com/other/status/9"></a><div lang="en" dir="auto">reply</div></article>' +
    '<article><a href="' + href + '"></a><div lang="en" dir="auto">Full content</div></article>'
  expect(JSON.parse(extract(page, new URL(href))).excerpt).toBe('Full content')
  expect(extract(page, new URL('https://x.com/u/status/3'))).toBeNull()
  const content = sourceBlocks([{ title: 'Test', site: 'x', href, keyword: 'rattle', excerpt: 'First\n\nSecond' }])
  const markdown = serializeMarkdownForFile(schema.nodeFromJSON({ type: 'doc', content }))
  expect(markdown).toContain('## [@u](' + href + ')')
  expect(markdown).toContain('First\n\nSecond')
})

it('keeps mixed media in order, omitting quoted posts, avatar images and untrusted hosts', () => {
  const x = snapshot(`<article><a href="https://x.com/user/status/33"><time>1h</time></a>
    <img src="https://pbs.twimg.com/profile_images/avatar.jpg">
    <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/x.jpg" alt="Benchmark setup"></div>
    <a href="https://x.com/user/status/33/video/2"><div data-testid="videoPlayer">
      <video poster="https://pbs.twimg.com/ext_tw_video_thumb/y.jpg" src="blob:https://x.com/fake"></video>
    </div></a>
    <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com.invalid/media/z.jpg"></div>
    <article><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted.jpg"></div></article>
    </article>`, 'https://x.com/search')
  const [row] = sources('x', x.items)
  expect(row.media).toEqual([
    { kind: 'image', url: 'https://pbs.twimg.com/media/x.jpg', title: 'Benchmark setup' },
    { kind: 'video', index: 2, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/y.jpg', stream: undefined },
  ])
  const zh = snapshot(`<div class="List-item"><div class="ContentItem"><h2>
    <a href="https://www.zhihu.com/question/32/answer/14">Title</a></h2>
    <div class="RichText">${'text'.repeat(500)}<figure><img data-original="https://pic1.zhimg.com/example.jpg"><figcaption>实测结果</figcaption></figure>
      <video src="https://vdn.zhimg.com/movie.mp4"></video></div></div></div>`, 'https://www.zhihu.com/search')
  const [answer] = sources('zhihu', zh.items)
  expect(answer.excerpt).toContain('text'.repeat(500))
  expect(answer.media?.[0].title).toBe('实测结果')
  expect(answer.media?.map(media => media.kind)).toEqual(['image', 'video'])
})

it('scrolls through the local index without opening sites or requesting previews', async () => {
  const rows = Array.from({ length: 43 }, (_, i) => ({
    site: 'x' as const, title: 'Entry ' + i, keyword: 'Solana', href: 'https://x.com/author/status/' + i,
    excerpt: 'Rattle…', truncated: true, media: [{ kind: 'image' as const, url: 'https://pbs.twimg.com/media/demo.jpg' }],
  }))
  const load = vi.spyOn(sourceStore, 'load').mockImplementation(async (_, offset = 0) =>
    ({ items: rows.slice(offset, offset + 40), more: offset === 0 }))
  const online = [vi.spyOn(siteSearch, 'start'), vi.spyOn(siteSearch, 'post'), vi.spyOn(siteSearch, 'detail')]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, { onInsert: () => true, onClose() {} }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  try {
    click('.source-local input')
    afterUiEvent(() => {
      const input = host.querySelector<HTMLInputElement>('input[type=search]')!
      input.value = 'Rattle'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('button[type=submit]')
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(20))
    expect(host.querySelector('.source-detail img')).toBeNull()
    expect(host.querySelector('.source-detail mark')?.textContent).toBe('Rattle')
    expect(recentSearches()).toHaveLength(0)
    scrollNearEnd(host)
    expect(host.querySelectorAll('.source-row')).toHaveLength(40)
    expect(load).toHaveBeenCalledTimes(1)
    scrollNearEnd(host)
    await vi.waitFor(() => expect(host.querySelectorAll('.source-row')).toHaveLength(43))
    expect(load).toHaveBeenLastCalledWith({ query: 'Rattle', sites: ['x'] }, 40)
    scrollNearEnd(host)
    expect(load).toHaveBeenCalledTimes(2)
    for (const action of online) expect(action).not.toHaveBeenCalled()
  } finally {
    dispose()
    host.remove()
    load.mockRestore()
    for (const action of online) action.mockRestore()
  }
})

it('refreshes saved posts by ID, preserves full text and discards translations of edited posts', async () => {
  const cached = { keyword: 'Rattle', site: 'x' as const, title: 'Author', href: 'https://x.com/old/status/1',
    excerpt: 'A complete post', translation: '全文' }
  const other = { ...cached, href: 'https://x.com/old/status/2' }
  const save = vi.fn()
  const mocks = [
    vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'poll').mockResolvedValue(JSON.stringify({ status: 'ready', items: [
      { title: 'New', href: 'https://x.com/user/status/3', excerpt: 'New result' },
      { title: 'Author', href: 'https://x.com/user/status/1', excerpt: 'A complete…', truncated: true },
    ] })),
  ]
  let state!: SearchSnapshot
  const session = sourceSession('Rattle', ['x'], snapshot => { state = snapshot }, [cached, other], save)
  try {
    session.start()
    expect(state.rows).toEqual([cached, other])
    await vi.waitFor(() => expect(state.busy).toBe(false))
    expect(state.rows.map(item => item.href.split('/').pop())).toEqual(['3', '1', '2'])
    expect(state.rows[1]).toMatchObject({ excerpt: cached.excerpt, translation: '全文', truncated: false })
    expect(mergeSource(cached, { ...cached, excerpt: 'New text', translation: undefined }).translation).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
  } finally { await session.close(); mocks.forEach(mock => mock.mockRestore()) }
})

it('downloads media only on insertion and serializes local Markdown links', async () => {
  const images = vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([{ name: 'pic', href: 'assets/pic.jpg', image: true }])
  const videos = vi.spyOn(desktopAttachments, 'downloadVideo').mockResolvedValue({ name: 'clip', href: 'assets/clip.mp4', poster: 'assets/poster.jpg' })
  const item = { keyword: 'Rattle', site: 'x' as const, title: 'Author', href: 'https://x.com/test/status/1', excerpt: 'Rattle',
    media: [{ kind: 'image' as const, url: 'https://pbs.twimg.com/media/pic.jpg?name=small' }, { kind: 'video' as const, index: 2 }] }
  try {
    expect(sourceBlocks([item])).toHaveLength(2)
    expect(images).not.toHaveBeenCalled()
    expect(videos).not.toHaveBeenCalled()
    const blocks = await downloadSourceBlocks([item], '/notes/test.md', { signal: new AbortController().signal, progress: vi.fn() })
    expect(images.mock.calls[0][1]).toBe('https://pbs.twimg.com/media/pic.jpg?name=orig')
    expect(videos.mock.calls[0][1]).toBe(item.href + '/video/2')
    const markdown = serializeMarkdownForFile(schema.nodeFromJSON({ type: 'doc', content: blocks }))
    for (const path of [item.href, 'assets/pic.jpg', 'assets/poster.jpg', 'assets/clip.mp4']) expect(markdown).toContain(path)
    expect(markdown).not.toContain('twimg')
  } finally { images.mockRestore(); videos.mockRestore() }
})

it('translates only the requested passage with a separate GPT thread', async () => {
  let receive: (event: AiEvent) => void
  const mocks = [
    vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock' }]),
    vi.spyOn(ai, 'newThread').mockResolvedValue('translate'),
    vi.spyOn(ai, 'events').mockImplementation(async handler => { receive = handler; return () => {} }),
    vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined),
    vi.spyOn(ai, 'start').mockImplementation(async () => {
      receive({ method: 'item/completed', params: { threadId: 'translate', turnId: 'turn',
        item: { id: 'msg', type: 'agentMessage', text: JSON.stringify({ text: '资料' }) } } })
      receive({ method: 'turn/completed', params: { threadId: 'translate', turn: { id: 'turn', status: 'completed' } } })
      return 'turn'
    }),
  ]
  try {
    expect(await translateSource('Research', new AbortController().signal)).toBe('资料')
    expect(ai.newThread).toHaveBeenCalledWith('translation')
    expect(ai.start).toHaveBeenCalledWith('translate', 'Research', 'mock', undefined, { purpose: 'translation' })
    expect(ai.closeThread).toHaveBeenCalledWith('translate')
  } finally { mocks.forEach(mock => mock.mockRestore()) }
})

it('recovers missing X media through the public post resolver without preloading a video', async () => {
  const cards = snapshot(`<article><a href="https://x.com/user/status/456"><time>1h</time></a>
    <div data-testid="tweetText">News</div><div data-testid="tweetPhoto"></div></article>`, 'https://x.com/search')
  const href = 'https://x.com/user/status/456'
  const post = vi.spyOn(siteSearch, 'post').mockResolvedValue({
    href, title: 'Author', excerpt: 'News',
    media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/photo.jpg' },
      { kind: 'video', index: 2, poster: 'https://pbs.twimg.com/media/cover.jpg' }],
  })
  const stream = vi.spyOn(siteSearch, 'stream').mockResolvedValue({ urls: ['https://video.twimg.com/test.mp4', 'https://video.twimg.com/smaller.mp4'] })
  const mocks = [post, stream, vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined),
    vi.spyOn(siteSearch, 'poll').mockResolvedValue(JSON.stringify({ ...cards, paged: false }))]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, { onInsert: () => true, onClose() {} }), host)
  try {
    afterUiEvent(() => {
      const input = host.querySelector<HTMLInputElement>('input')!
      input.value = 'News'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('button[type=submit]')!.click())
    await vi.waitFor(() => expect(host.querySelectorAll('.source-media img')).toHaveLength(2))
    expect(post).toHaveBeenCalledWith(href)
    expect(post).toHaveBeenCalledTimes(1)
    expect(stream).not.toHaveBeenCalled()
    expect(host.querySelector('video')).toBeNull()
    expect(host.querySelector('.source-photo img')?.getAttribute('src')).toContain('photo.jpg')
    expect(host.querySelector('.source-video img')?.getAttribute('src')).toContain('cover.jpg')
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-video button')!.click())
    await vi.waitFor(() => expect(host.querySelector('video')?.src).toContain('test.mp4'))
    afterUiEvent(() => host.querySelector('video')!.dispatchEvent(new Event('error')))
    await vi.waitFor(() => expect(host.querySelector('video')?.src).toContain('smaller.mp4'))
    expect(stream).toHaveBeenCalledTimes(1)
  } finally {
    dispose()
    host.remove()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('uses the post publication time, including older X rows and Zhihu metadata', () => {
  const cards = snapshot(`<article><a href="https://x.com/user/status/456"><time datetime="2026-01-01T12:00:00+08:00">2h</time></a>
    <div data-testid="tweetText">News</div></article>`, 'https://x.com/search')
  expect(sources('x', cards.items)[0].publishedAt).toBe('2026-01-01T04:00:00.000Z')
  expect(publicationTime({ href: 'https://x.com/i/status/2012956603297964167' })?.slice(0, 19)).toBe('2026-01-18T18:33:47')
  expect(publicationTime({ href: 'https://x.com/i/status/20' })).toBeUndefined()
  const zh = snapshot(`<div class="List-item"><div class="ContentItem"><meta itemprop="datePublished" content="2025-08-05T10:11:12Z">
    <h2><a href="https://www.zhihu.com/question/11/answer/12">回答</a></h2></div></div>`, 'https://www.zhihu.com/search')
  expect(sources('zhihu', zh.items)[0].publishedAt).toBe('2025-08-05T10:11:12.000Z')
})

it('replaces the whole passage once and switches back without retranslating or changing the imported original', async () => {
  let receive: (event: AiEvent) => void
  const item = { title: 'Author', href: 'https://x.com/user/status/456', excerpt: 'Hello world',
    publishedAt: '2026-01-01T04:00:00.000Z', site: 'x' as const, keyword: 'world' }
  const onInsert = vi.fn(() => true)
  const models = Promise.withResolvers<Awaited<ReturnType<typeof ai.models>>>()
  const mocks = [
    vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [item], more: false }),
    vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined),
    vi.spyOn(ai, 'models').mockReturnValue(models.promise),
    vi.spyOn(ai, 'newThread').mockResolvedValue('preview'),
    vi.spyOn(ai, 'events').mockImplementation(async handler => { receive = handler; return () => {} }),
    vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined),
    vi.spyOn(ai, 'start').mockResolvedValue('turn'),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(SourceSearch, { onInsert, onClose() {} }), host)
  const click = (selector: string) => afterUiEvent(() => host.querySelector<HTMLElement>(selector)!.click())
  const body = () => host.querySelector('.source-detail .source-prose')?.textContent
  try {
    click('.source-local input')
    afterUiEvent(() => {
      const input = host.querySelector<HTMLInputElement>('input')!
      input.value = 'world'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('button[type=submit]')
    await vi.waitFor(() => expect(body()).toBe('Hello world'))
    expect(host.querySelector('.source-tools time')?.getAttribute('datetime')).toBe(item.publishedAt)
    const translate = '.source-tools .source-translate'
    click(translate)
    expect(ai.newThread).not.toHaveBeenCalled()
    models.resolve([{ model: 'mock', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }])
    await vi.waitFor(() => expect(ai.start).toHaveBeenCalledWith('preview', item.excerpt, 'mock', 'low', { purpose: 'translation' }))
    const ids = { threadId: 'preview', turnId: 'turn' }
    receive!({ method: 'item/agentMessage/delta', params: { ...ids, itemId: 'message', delta: '{"text":"你好\\u4' } })
    expect(body()).toBe('Hello world')
    expect(sourceStore.save).not.toHaveBeenCalled()
    receive!({ method: 'item/completed', params: { ...ids, item: {
      id: 'message', type: 'agentMessage', text: JSON.stringify({ text: '你好世界' }),
    } } })
    receive!({ method: 'turn/completed', params: { threadId: 'preview', turn: { id: 'turn', status: 'completed' } } })
    await vi.waitFor(() => expect(body()).toBe('你好世界'))
    expect(host.querySelector(translate)?.textContent).toBe('显示原文')
    click(translate)
    expect(body()).toBe('Hello world')
    click(translate)
    expect(body()).toBe('你好世界')
    expect(ai.start).toHaveBeenCalledTimes(1)
    expect(sourceStore.save).toHaveBeenCalledTimes(1)
    click('.source-commands button:last-of-type')
    expect(onInsert).toHaveBeenCalledWith([expect.objectContaining({ excerpt: 'Hello world' })])
  } finally {
    dispose()
    host.remove()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('uses the selected offline engine without sending any text to GPT, even on failure', async () => {
  localStorage.setItem(translationPreference, 'hymt')
  const thread = vi.spyOn(ai, 'newThread')
  const setup = vi.spyOn(localTranslation, 'prepare').mockResolvedValue(true)
  const run = vi.spyOn(localTranslation, 'run').mockResolvedValueOnce('本地译文').mockRejectedValueOnce(new Error('offline'))
  try {
    const signal = new AbortController().signal
    expect(await translateSource('Research', signal)).toBe('本地译文')
    await expect(translateSource('Retry', signal)).rejects.toThrow('offline')
    expect(thread).not.toHaveBeenCalled()
  } finally { thread.mockRestore(); setup.mockRestore(); run.mockRestore() }
})

it('identifies separate Zhihu answers within a question and ignores unrelated links, comments and sidebars', () => {
  const result = snapshot(`<h1>构建缓存</h1>
    <div class="AnswerItem"><div class="AuthorInfo"><meta itemprop="url" content="https://www.zhihu.com/people/writer">
      <div class="AuthorInfo-name">作者</div></div><meta itemprop="url" content="https://www.zhihu.com/question/42/answer/1">
      <meta itemprop="upvoteCount" content="37"><div class="RichContent-inner"><div class="RichText">独立实测<img src="https://pic.zhimg.com/test.jpg"></div></div>
      <div class="Comment">irrelevant</div></div>
    <div class="AnswerItem" data-zop='{"itemId":"2"}'><div class="RichContent-inner">另一条回答</div></div>
    <div class="AnswerItem"><meta itemprop="url" content="https://www.zhihu.com/question/43/answer/3">
      <div class="RichText">其他问题</div></div>
    <aside><div class="AnswerItem" data-zop='{"itemId":4}'><div class="RichText">侧边推荐</div></div></aside>`,
  'https://www.zhihu.com/question/42')
  expect(sources('zhihu', result.items)).toEqual([
    { metrics: { votes: 37 }, title: '构建缓存 · 作者', href: 'https://www.zhihu.com/question/42/answer/1', excerpt: '独立实测', media: [{ kind: 'image', url: 'https://pic.zhimg.com/test.jpg' }] },
    { title: '构建缓存', href: 'https://www.zhihu.com/question/42/answer/2', excerpt: '另一条回答' },
  ])
})

it('hands out how a question is laid out only when it is read as a visitor', () => {
  const page = document.implementation.createHTMLDocument('')
  const known = { initialState: { entities: { questions: { 12: { detail: '<p>all of it</p>' } }, answers: { 34: { content: '<p>from the data</p>', question: { id: 12 }, author: { avatarUrl: 'https://pic1.zhimg.com/a.jpg' } } } } } }
  page.body.innerHTML = `<h1 class="QuestionHeader-title">Q</h1><script id="js-initialData" type="text/json">${JSON.stringify(known)}</script>` + [34, 56].map(id =>
    `<div class="AnswerItem"><meta itemprop="url" content="https://www.zhihu.com/question/12/answer/${id}"><div class="RichContent-inner"><span class="RichText"><p>on the page</p></span></div></div>`).join('')
  const at = new URL('https://www.zhihu.com/question/12')
  const visitor = JSON.parse(reader(code, true)(page, at))
  expect(visitor.detail).toBe('<p>all of it</p>')
  // All that the page was made from is there, so nobody has to wait for more.
  expect(visitor.complete).toBe(true)
  expect(visitor.items.map((item: { html: string }) => item.html)).toEqual(['<p>from the data</p>', '<p>on the page</p>'])
  expect(visitor.items[0].avatar).toBe('https://pic1.zhimg.com/a.jpg')
  expect(reader(code)(page, at)).not.toContain('<p>')
})

it('checks sign-in markers without reading the feed or inferring a session from the home URL', () => {
  const x = 'https://x.com/home'
  const zhihu = 'https://www.zhihu.com/'
  expect(snapshot('<article>Feed text</article>', x)).toBeNull()
  expect(snapshot('<a href="/i/flow/login"></a>', 'https://x.com/')).toEqual({ status: 'login' })
  expect(snapshot('<a href="/notifications"></a><article>Feed text</article>', x)).toEqual({ status: 'connected' })
  expect(snapshot('<button class="AppHeader-login"></button>', zhihu)).toEqual({ status: 'login' })
  expect(snapshot('<div class="AppHeader-profile">Name</div>', zhihu)).toEqual({ status: 'connected' })
  expect(snapshot('<div class="AppHeader-profile"></div>', 'https://other.example/')).toBeNull()
})

it('centers the original Zhihu QR widget and keeps its live refresh button', async () => {
  const page = document.implementation.createHTMLDocument('')
  watchLogin(page, new URL('https://www.zhihu.com/signin'))
  page.body.innerHTML = '<div class="Qrcode"><img alt="二维码"><button>Refresh</button></div><form></form>'
  await vi.waitFor(() => expect(page.querySelector('[data-onebox-qr] button')?.textContent).toBe('Refresh'))
  expect(page.querySelectorAll('img')).toHaveLength(1)
  expect(page.querySelector('form')).not.toBeNull()
  expect(page.querySelectorAll('#onebox-zhihu-layout')).toHaveLength(1)
})

it('distinguishes X animation posters, Zhihu GIFs and marked WebP from regular video and photos', () => {
  const x = snapshot(`<article><a href="https://x.com/test/status/33"><time>1h</time></a>
    <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/tweet_video_thumb/demo.jpg"></div>
    <video poster="https://pbs.twimg.com/ext_tw_video_thumb/demo.jpg" loop muted></video>
    </article>`, 'https://x.com/search')
  const media = sources('x', x.items)[0].media!
  expect(media.map(m => m.kind)).toEqual(['video', 'video'])
  expect(media.map(isAnimation)).toEqual([true, false])
  const zh = snapshot(`<div class="AnswerItem" data-zop='{"itemId":"42"}'><div class="RichText">
    <img data-actualsrc="https://pic1.zhimg.com/demo.gif" data-original="https://pic1.zhimg.com/poster.jpg">
    <figure class="GifPlayer"><img src="https://pic1.zhimg.com/moving.webp"></figure>
    <img src="https://pic1.zhimg.com/still.webp"></div></div>`, 'https://www.zhihu.com/question/31')
  const pictures = sources('zhihu', zh.items)[0].media!
  expect(pictures[0]).toMatchObject({ url: 'https://pic1.zhimg.com/demo.gif' })
  expect(pictures.map(isAnimation)).toEqual([true, true, false])
})

it('loads motion on visibility, pauses offscreen and imports MP4 animations as looping local media', async () => {
  const item = { site: 'x' as const, keyword: 'demo', title: 'Demo', href: 'https://x.com/test/status/33', excerpt: 'Demo',
    media: [
      { kind: 'video' as const, index: 1, animated: true, poster: 'https://pbs.twimg.com/media/cover.jpg' },
      { kind: 'image' as const, url: 'https://pbs.twimg.com/media/demo.gif' },
      { kind: 'video' as const, index: 3, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/demo.jpg' },
    ] }
  const visibility = new Map<Element, (shown: boolean) => void>()
  vi.stubGlobal('IntersectionObserver', class {
    target!: Element
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.target = target
      visibility.set(target, shown => this.callback([{ isIntersecting: shown } as IntersectionObserverEntry], this as unknown as IntersectionObserver))
    }
    disconnect() { visibility.delete(this.target) }
  })
  const stream = vi.spyOn(siteSearch, 'stream').mockResolvedValue({ urls: ['https://video.twimg.com/tweet_video/a.mp4'] })
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const video = vi.spyOn(desktopAttachments, 'downloadVideo').mockResolvedValue({ name: 'demo', href: 'assets/demo.mp4', poster: 'assets/demo.jpg' })
  const image = vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([{ name: 'gif', href: 'assets/demo.gif', image: true }])
  const mocks = [play, pause, stream, video, image, vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [item], more: false }),
    vi.spyOn(ai, 'account').mockResolvedValue(null), vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)]
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(SourceSearch, { siteSearch: false, onInsert: () => false, onClose() {} }), host)
  try {
    const input = host.querySelector('input')!
    input.value = 'demo'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[type=submit]')!.click())
    await vi.waitFor(() => expect(host.querySelectorAll('.has-animation b')).toHaveLength(2))
    expect(host.querySelector('.source-row')?.textContent).toContain('动图 × 2 · 视频 × 1')
    expect(host.querySelector('.source-photo img')).toBeNull()
    expect(stream).not.toHaveBeenCalled()
    const show = (shown: boolean) => afterUiEvent(() => visibility.forEach(update => update(shown)))
    show(true)
    await vi.waitFor(() => expect(play).toHaveBeenCalled())
    expect(stream).toHaveBeenCalledExactlyOnceWith(item.href + '/video/1')
    const motion = host.querySelector('video')!
    expect(motion.muted && motion.loop && motion.playsInline).toBe(true)
    expect(host.querySelectorAll('video')).toHaveLength(1)
    expect(host.querySelector('.source-photo img')?.getAttribute('src')).toContain('demo.gif')
    expect(video).not.toHaveBeenCalled()
    expect(image).not.toHaveBeenCalled()
    show(false)
    expect(pause).toHaveBeenCalled()
    expect(host.querySelector('.source-photo img')).toBeNull()
    show(true)
    expect(play).toHaveBeenCalledTimes(2)
    expect(stream).toHaveBeenCalledTimes(1)
    const blocks = await downloadSourceBlocks([{ ...item, media: item.media.slice(0, 2) }], '/work/demo.md',
      { signal: new AbortController().signal, progress: vi.fn() })
    const markdown = serializeMarkdownForFile(schema.nodeFromJSON({ type: 'doc', content: blocks }))
    expect(markdown).toContain('assets/demo.mp4 "onebox-animation"')
    expect(markdown).toContain('assets/demo.gif')
    expect(markdown).not.toContain('twimg')
  } finally {
    dispose()
    host.remove()
    vi.unstubAllGlobals()
    for (const mock of mocks) mock.mockRestore()
  }
  expect(visibility.size).toBe(0)
})

it('distinguishes a paid Zhihu answer from a timeout and accepts short full text without the search author', async () => {
  const row = { site: 'zhihu' as const, keyword: '上海', title: '上海网约车', href: 'https://www.zhihu.com/question/11/answer/12',
    excerpt: '618：短回答阅读全文', truncated: true }
  saveSearches([{ query: row.keyword, sites: ['zhihu'] }])
  const host = document.body.appendChild(document.createElement('div'))
  const load = vi.spyOn(sourceStore, 'load').mockResolvedValue({ items: [row], more: false })
  const save = vi.spyOn(sourceStore, 'save').mockResolvedValue(undefined)
  const detail = vi.spyOn(siteSearch, 'detail').mockRejectedValueOnce(new Error('site-paid'))
    .mockResolvedValueOnce(null).mockResolvedValueOnce({ excerpt: '短回答' })
  const dispose = render(() => createComponent(SourceSearch, { siteSearch: true, onClose() {}, onInsert: () => false }), host)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-repeat')!.click())
  const issue = () => host.querySelector('.source-read-issue')?.textContent
  const retry = () => afterUiEvent(() => host.querySelector<HTMLButtonElement>('.source-read-issue button')!.click())
  try {
    await vi.waitFor(() => expect(issue()).toContain('付费'))
    expect(host.querySelector('.source-prose')?.textContent).toBe('618：短回答')
    retry()
    await vi.waitFor(() => expect(issue()).toContain('超时'))
    expect(save).not.toHaveBeenCalled()
    retry()
    await vi.waitFor(() => expect(host.querySelector('.source-prose')?.textContent).toBe('短回答'))
    expect(issue()).toBeUndefined()
    expect(save).toHaveBeenCalledOnce()
  } finally {
    dispose()
    host.remove()
    load.mockRestore()
    save.mockRestore()
    detail.mockRestore()
  }
})

it('uses installed local translation when GPT is signed out, without installing anything or changing preferences', async () => {
  const { translateWithEngine } = await import('../src/io/translation')
  const installed = vi.spyOn(localTranslation, 'installed').mockResolvedValue(true)
  const run = vi.spyOn(localTranslation, 'run').mockResolvedValue('本地译文')
  const mocks = [installed, run, vi.spyOn(ai, 'models').mockResolvedValue([]), vi.spyOn(ai, 'newThread'),
    vi.spyOn(localTranslation, 'prepare')]
  const signal = new AbortController().signal
  try {
    expect(await translateWithEngine('Text', signal, 'gpt')).toEqual({ engine: 'hymt', text: '本地译文' })
    expect(localStorage.getItem(translationPreference)).toBeNull()
    expect(await translateWithEngine('Text', signal, 'gpt', '已有译文')).toEqual({ engine: 'hymt', text: '已有译文' })
    expect(run).toHaveBeenCalledOnce()
    installed.mockResolvedValue(false)
    await expect(translateSource('Text', signal)).rejects.toThrow(/登录.*本地翻译插件/)
    expect(localTranslation.prepare).not.toHaveBeenCalled()
    expect(ai.newThread).not.toHaveBeenCalled()
  } finally { for (const mock of mocks) mock.mockRestore() }
})
