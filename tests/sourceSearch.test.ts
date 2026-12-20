import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterUiEvent } from './uiEvents'
import { postLink, recentSearches, saveSearches, siteSearch, sources } from '../src/io/siteSearch'
import SourceSearch from '../src/ui/SourceSearch'

const code = readFileSync(new URL('../src-tauri/src/site-search.js', import.meta.url), 'utf8')
const read = new Function('document', 'location', 'return ' + code.trimStart().slice(code.indexOf('(() =>')))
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
  expect(sources('zhihu', zh.items)).toEqual([{ title: '回答', excerpt: '实际内容', href: 'https://www.zhihu.com/question/42/answer/14' }])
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

it('only shows the login dialog on request, resumes the query, and collects across sites', async () => {
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const frame = vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll')
    .mockResolvedValueOnce('{"status":"login"}')
    .mockResolvedValueOnce('{"status":"connected"}')
    .mockResolvedValueOnce('{"status":"ready","items":[{"title":"One","href":"https://x.com/user/status/1"}]}')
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
    await vi.waitFor(() => expect(host.querySelector('.source-notice button')?.textContent).toContain('登录'))
    expect(start).toHaveBeenCalledWith('x', '笔记 #AI', undefined)
    expect(host.querySelector('dialog[open]')).toBeNull()
    click('.source-notice button')
    await vi.waitFor(() => expect(host.querySelector('.source-row')?.textContent).toContain('One'))
    expect(start).toHaveBeenNthCalledWith(2, 'x', '笔记 #AI', expect.anything())
    expect(start).toHaveBeenNthCalledWith(3, 'x', '笔记 #AI', undefined)
    expect(host.querySelector('dialog[open]')).toBeNull()
    click('.source-row input')
    click('.source-tabs [aria-pressed="false"]')
    await vi.waitFor(() => expect(host.querySelector('.source-row')?.textContent).toContain('Two'))
    expect(host.querySelector('.source-detail h2')?.textContent).toBe('Two')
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
    expect(host.querySelector('.source-notice')?.textContent).toContain('搜索超时')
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

it('pages by 20 unique posts, keeps overflow and cross-page selections, and reuses previous pages', async () => {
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
    click('.source-pages button:last-child')
    await settle(50)
    expect(titles()).toHaveLength(20)
    expect(titles()[0]).toBe('Post 21')
    expect(titles().at(-1)).toBe('Post 40')
    expect(host.querySelector('.source-detail h2')?.textContent).toBe('Post 21')
    click('.source-row input')
    click('.source-pages button:first-child')
    expect(titles()[0]).toBe('Post 1')
    expect(host.querySelector<HTMLInputElement>('.source-row input')!.checked).toBe(true)
    click('.source-pages button:last-child')
    expect(titles()[0]).toBe('Post 21')
    expect(poll).toHaveBeenCalledTimes(3)
    click('.source-pages button:last-child')
    await settle(5000)
    expect(titles()).toEqual(['Post 41'])
    expect(host.querySelector<HTMLButtonElement>('.source-pages button:last-child')!.disabled).toBe(true)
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
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    enter('笔记')
    click('button[type=submit]')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3))
    enter('https://x.com/user/status/20?s=123')
    click('button[type=submit]')
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect(recentSearches()).toEqual([
      { site: 'x', query: 'https://x.com/i/status/20' },
      { site: 'zhihu', query: '笔记' },
      { site: 'x', query: '笔记' },
    ])
    dispose()
    dispose = mount()
    expect(host.querySelectorAll('.source-repeat')).toHaveLength(3)
    expect(host.querySelector('.source-results')).toBeNull()
    click('.source-recent-row:nth-child(2) .source-repeat')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(4))
    expect(start).toHaveBeenLastCalledWith('zhihu', '笔记', undefined)
    expect(recentSearches()[0]).toEqual({ site: 'zhihu', query: '笔记' })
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
    saveSearches(Array.from({ length: 25 }, (_, i) => ({ site: 'x', query: String(i) })))
    expect(recentSearches()).toHaveLength(20)
    expect(recentSearches().at(-1)?.query).toBe('19')
  } finally { saveSearches([]) }
})
