import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterUiEvent } from './uiEvents'
import { postLink, siteSearch, sources } from '../src/io/siteSearch'
import SourceSearch from '../src/ui/SourceSearch'

const code = readFileSync(new URL('../src-tauri/src/site-search.js', import.meta.url), 'utf8')
const read = new Function('document', 'location', 'return ' + code.trimStart().slice(code.indexOf('(() =>')))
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
    .toEqual([{ title: 'Person', excerpt: '中文 & AI', href: 'https://x.com/test/status/12' }])
  const zh = snapshot(`<div class="SearchResult-Card"><div class="ContentItem">
    <h2><a href="https://www.zhihu.com/question/42/answer/14?ref=1">回答</a></h2>
    <div class="RichText">实际内容</div></div></div>`, 'https://www.zhihu.com/search')
  expect(sources('zhihu', zh.items)).toEqual([{ title: '回答', excerpt: '实际内容', href: 'https://www.zhihu.com/question/42/answer/14' }])
  expect(snapshot('<input value="private">', 'https://x.com/i/jf/onboarding/web')).toEqual({ status: 'login' })
  expect(snapshot('<div class="SignFlow"></div>', 'https://www.zhihu.com/search')).toEqual({ status: 'login' })
  expect(snapshot('', 'https://www.zhihu.com/search')).toBeNull()
})

it('removes unsupported SSO controls only on X sign-in, including late-rendered buttons', () => {
  const page = document.createElement('div')
  page.innerHTML = `<button>使用手机继续</button><button aria-label="通过 Google 继续"><span>G</span></button>
    <iframe src="https://accounts.google.com/gsi/button"></iframe><input autocomplete="username"><button>继续</button>`
  const login = new URL('https://x.com/i/jf/onboarding/web?mode=login')
  const visible = () => [...page.querySelectorAll<HTMLElement>('button, iframe, input, [role=button]')]
    .filter(node => node.style.display !== 'none').map(node => node.textContent || node.tagName)
  read(page, new URL('https://www.zhihu.com/signin'))
  expect(visible()).toContain('G')
  read(page, login)
  expect(visible()).toEqual(['使用手机继续', 'INPUT', '继续'])
  page.insertAdjacentHTML('beforeend', '<div role="button">使用 Apple 继续</div>')
  read(page, login)
  expect(visible()).toEqual(['使用手机继续', 'INPUT', '继续'])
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
    await vi.waitFor(() => expect(host.querySelector('.source-notice button')).toBeTruthy())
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
