import { createComponent } from 'solid-js'
import { siteSearch } from '../src/io/siteSearch'
import { render } from '@solidjs/web'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flatQuestion, arrange, dueSources, excerpt, isTopic, moved, withComments, opening, recognize, weekly, feedInput, feedUrl, needsSummary, postsOf, readSummaries, sampleOf, sourcesOf, summaryInput, thin, xAuthor, type NewPost, type Post, type SourceRow } from '../src/core/reader'
import type { Timeline } from '../src/core/xBrief'
import { ai, type AiEvent } from '../src/io/ai'
import { automaticAi, createAiSession, setAutomaticAi } from '../src/io/aiSession'
import { createReader, readerSource, readerStore, type Reader } from '../src/io/reader'
import { xSource } from '../src/io/xBrief'
import ReaderPanel from '../src/ui/Reader'
import { afterUiEvent } from './uiEvents'

const now = new Date(2026, 11, 27, 9).getTime()
const hour = 3600000
const day = 24 * hour
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 10000): Timeline => ({ handle, name: 'Name ' + handle, followers,
  posts: posts.map((post, i) => ({ id: handle + i, text: `${handle} ${['compiler', 'database', 'keyboard', 'satellite', 'telescope'][i % 5].repeat(4)} with enough words to say something`, at: Date.now() - (i + 1) * hour, likes: 20, ...post })) })
const row = (id: string, more: Partial<SourceRow> = {}): SourceRow => ({ id, url: id.startsWith('x:') ? 'https://x.com/' + id.slice(2) : id, added: now, checked: now, failed: 0, visits: 0, keep: false, total: 0, unread: 0, ...more })
const blog = 'https://blog.example/feed'

let dispose: (() => void) | undefined
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { vi.unstubAllGlobals(); dispose?.(); dispose = undefined; vi.restoreAllMocks(); setAutomaticAi(true); localStorage.clear(); document.body.replaceChildren() })

it('keeps whole posts with their thread, and reads addresses as people paste them', () => {
  const text = '很长的原文。'.repeat(400)
  const media = [{ image: 'https://pbs.twimg.com/media/a.jpg' }]
  const posts = postsOf(line('alice', [{ id: '1', text, media }, { id: '2', parent: '1', text: '续篇' }, { id: '3', sensitive: true }]))
  expect(posts).toEqual([{ key: '1', url: 'https://x.com/alice/status/1', title: '', text: text + '\n\n续篇', at: now - hour, data: { media, likes: 20 } }])
  expect([feedUrl('blog.example/feed'), feedUrl(' https://a.org '), feedUrl('file:///etc/passwd'), feedUrl('hello'), feedUrl('')]).toEqual(['https://blog.example/feed', 'https://a.org/', undefined, undefined, undefined])
  expect(feedUrl('好文章 https://blog.example/one 推荐')).toBe('https://blog.example/one')
})

it('knows which feed posts lack their article, and shows GPT fair excerpts of feeds', () => {
  const text = 'x'.repeat(300)
  const post = (id: number, text: string, more: Partial<Post> = {}): Post => ({ id, source: blog, key: '' + id, url: 'https://blog.example/' + id, title: 'T', text, at: now - hour, data: {}, read: false, ...more })
  const of = (text: string, more = {}) => thin(post(1, text, { source: blog, ...more }))
  // The way to the article can be followed by others, but a mention of one is no such line.
  const start = '开头的一段。'.repeat(40)
  expect(of(start + '……\n「 前往查看原文.... 」\n相关文章\n首页 | 微信公众号', { rich: true })).toBe(true)
  expect(of(start + '……「 前往查看原文.... 」首页 | 微信公众号', { rich: true })).toBe(true)
  expect(of(start + '感兴趣的朋友可以查看原文了解细节。\n完', { rich: true })).toBe(false)
  expect([of(''), of('short'), of(text + ' Read more »'), of(text + '…')]).toEqual([true, true, true, true])
  expect([of(text), of('', { whole: true }), of('short', { source: 'x:a' }), of('A short post.', { rich: true })]).toEqual([false, false, false, false])
  expect(of('Beginning… Read more', { rich: true })).toBe(true)
  const long = 'a'.repeat(5000) + 'm'.repeat(5000) + 'z'.repeat(5000)
  expect(excerpt(long, 400)).toMatch(/^a{200} \[…\] m{100} \[…\] z{100}$/)
  expect(excerpt('whole  text', 400)).toBe('whole text')
  const posts = [1, 2, 3, 4, 5, 40].map(days => post(days, text, { source: blog, at: now - days * day }))
  expect(sampleOf(posts, now - 30 * day).map(row => row.id)).toEqual([1, 3, 5])
  expect(sampleOf(posts.slice(0, 1), now - 30 * day)).toHaveLength(1)
  expect(sampleOf([], 0)).toEqual([])
  const many = feedInput(Array.from({ length: 8 }, () => ({ name: 'n', titles: ['t'], sample: [1, 2, 3].map(id => post(id, long)) })))
  expect(JSON.stringify(many).length).toBeLessThan(30000)
})

it('recognizes what is pasted', () => {
  const kind = (text: string) => { const found = recognize(text); return found && [found.kind, found.name] }
  expect(kind('@dotey')).toEqual(['x', '@dotey'])
  expect(kind('https://x.com/dotey/status/42')).toEqual(['post', '@dotey'])
  expect(kind('rsshub://cls/depth/1000')).toEqual(['rsshub', 'cls/depth/1000'])
  expect(kind('https://rsshub.app/36kr/hot-list/24/')).toEqual(['rsshub', '36kr/hot-list/24'])
  expect(kind('https://blog.example/feed')).toEqual(['web', 'blog.example'])
  expect(kind('hello')).toBeUndefined()
  // A server of one's own is an ordinary address.
  expect(feedUrl('https://hub.mine.example/cls/depth')).toBe('https://hub.mine.example/cls/depth')
  expect(feedUrl('https://rsshub.app/')).toBe('https://rsshub.app/')
})

it('begins a post where its text begins', () => {
  const of = (title: string, text: string) => opening({ title, text } as Post)
  expect(of('标题', '# 小标题\n正文')).toBe('小标题 正文')
  expect(of('标题', '原创 某某 2026-12-26 11:30 北京\n正文')).toBe('正文')
  expect(of('标题', '标题 正文')).toBe('正文')
  expect(of('标题', '（本文作者为 某某，某媒体经授权发布） 正文')).toBe('正文')
})

it('finds the author in what X shares', () => {
  for (const text of ['@dotey', 'https://x.com/dotey?lang=en', 'x.com/dotey/', 'https://twitter.com/dotey', 'https://mobile.twitter.com/dotey/with_replies']) expect(xAuthor(text), text).toEqual({ handle: 'dotey' })
  for (const text of ['https://x.com/dotey/status/42?s=20', 'https://x.com/dotey/article/42', '好文 https://fxtwitter.com/dotey/status/42/photo/1 推荐']) expect(xAuthor(text), text).toEqual({ handle: 'dotey', post: { id: '42', article: false } })
  expect(xAuthor('https://x.com/i/status/42')).toEqual({ post: { id: '42', article: false } })
  expect(xAuthor('https://x.com/i/web/status/42')).toEqual({ post: { id: '42', article: false } })
  expect(xAuthor('https://x.com/i/article/42')).toEqual({ post: { id: '42', article: true } })
  for (const text of ['dotey', 'https://x.com/home', 'https://x.com/i/bookmarks', 'https://blog.example/@me', 'https://notx.com/dotey', 'https://x.com.evil.example/dotey', 'https://x.com/a.b']) expect(xAuthor(text), text).toBeUndefined()
})

it('advises by score and by whether the reader opens a subscription at all', () => {
  const old = { added: now - 40 * day, total: 20, unread: 20 }
  const score = (value: number) => ({ score: { handle: '', at: now, state: 'scored' as const, score: value, posts: 9, quality: value } })
  const advice = (rows: SourceRow[]) => Object.fromEntries(sourcesOf(rows, now).map(source => [source.name, source.advice]))
  // New subscriptions are judged by their score alone.
  expect(advice([row('x:good', score(80)), row('x:weak', score(50)), row(blog, { title: 'Blog', ...score(70) })])).toEqual({ good: 'keep', weak: 'consider', Blog: 'keep' })
  expect(advice([row('x:good', { ...old, ...score(80) }), row('x:weak', { ...old, ...score(50) }), row('x:loved', { ...old, ...score(20), keep: true }), row(blog, { ...old, title: 'Blog', ...score(70), opened: now - day })]))
    .toEqual({ good: 'consider', weak: 'remove', loved: 'keep', Blog: 'keep' })
})

it('looks at everyone in turn, and less often at what keeps failing', () => {
  const sources = sourcesOf([row('x:a', { checked: now - 7 * hour }), row('x:b', { checked: now - hour }), row('x:c', { checked: now - 7 * hour, failed: 3 }), row(blog, { checked: now - 2 * hour }), row('x:new', { checked: 0 })], now)
  expect(dueSources(sources, now, 9).map(source => source.name)).toEqual(['new', 'a', 'blog.example'])
  expect(dueSources(sources, now, 1)).toHaveLength(1)
  const score = (value: number) => ({ score: { handle: '', at: 1, state: 'scored' as const, score: value } })
  const rows = sourcesOf([row('x:a', { unread: 0, latest: 9 }), row('x:b', { unread: 2, latest: 5, ...score(30) }), row('x:c', { unread: 1, latest: 7, ...score(90) })], now)
  // The latest updated first, until the reader makes an order. A new one then comes last.
  expect(arrange(rows).map(source => source.handle)).toEqual(['a', 'c', 'b'])
  expect(moved(rows, 'x:b', 'x:a')).toEqual(['x:b', 'x:a', 'x:c'])
  expect(moved(rows, 'x:a')).toEqual(['x:c', 'x:b', 'x:a'])
  const placed = rows.map(source => ({ ...source, position: { a: 1, b: 0 }[source.handle!] }))
  expect(arrange(placed).map(source => source.handle)).toEqual(['b', 'a', 'c'])
  // Neither new posts nor the end of another subscription moves anything, also not what has no place yet.
  const some = (latest: number[]) => rows.map((source, i) => ({ ...source, added: i, latest: latest[i], position: source.handle === 'c' ? 2 : null }))
  for (const latest of [[1, 2, 3], [9, 1, 5], [1, 9, 5]]) {
    expect(arrange(some(latest)).map(source => source.handle)).toEqual(['c', 'a', 'b'])
    expect(arrange(some(latest).filter(source => source.handle !== 'a')).map(source => source.handle)).toEqual(['c', 'b'])
  }
})

it('asks GPT only about posts that need it, and takes over nothing else', () => {
  const post = (id: number, text: string, more: Partial<Post> = {}): Post => ({ id, source: 'x:a', key: String(id), url: 'https://x.com/a/status/' + id, title: '', text, at: 1, data: {}, read: false, ...more })
  const posts = [post(7, 'x'.repeat(100)), post(8, '短的中文'), post(9, '长'.repeat(300)), post(10, 'y'.repeat(100), { summary: { text: '有了' } }), post(11, 'gm')]
  expect(posts.filter(needsSummary).map(item => item.id)).toEqual([7, 9])
  expect(summaryInput([posts[0], post(1, 'z'.repeat(30000), { source: blog, url: 'https://blog.example/a', title: 'T' })])).toMatchObject([{ id: 1, author: '@a' }, { id: 2, author: 'blog.example', title: 'T', text: expect.stringMatching(/\[cut by Onebox\]$/) }])
  const found = readSummaries({ posts: [{ id: 1, summary: '讲了一件事 https://evil.example', points: ['要点'] }, { id: 2, summary: '', points: [] }, { id: 7, summary: '没有这条', points: [] }] }, posts)
  expect([...found!]).toEqual([[7, { text: '讲了一件事', points: ['要点'] }]])
  expect(readSummaries({}, posts)).toBeUndefined()
})

/** The database, in memory. */
function fakeStore() {
  const rows = new Map<string, SourceRow>()
  const posts: (Post & { gone?: boolean })[] = []
  const source = (id: string) => rows.get(id) ?? row(id)
  const count = () => [...rows.values()].map(item => { const own = posts.filter(post => post.source === item.id); return { ...item, total: own.length, unread: own.filter(post => !post.read).length, latest: Math.max(0, ...own.map(post => post.at)) } })
  const fake: Partial<Record<keyof typeof readerStore, unknown>> = {
    enabled: () => true,
    open: async () => ({ sources: count() }),
    posts: async ({ source: id, limit }: { source?: string; limit: number }) => posts.filter(post => !post.gone && (!id || post.source === id)).sort((a, b) => b.at - a.at).slice(0, limit).map(post => ({ ...post, rich: /<(?:a href|img |blockquote)/.test(post.html ?? '') })),
    put: async (id: string, fresh: NewPost[], at: number) => {
      if (!rows.has(id)) return 0
      const added = fresh.filter(post => !posts.some(old => old.source === id && old.key === post.key))
      for (const post of added) posts.push({ ...post, id: posts.length + 1, source: id, read: false })
      Object.assign(source(id), { checked: at, failed: 0 })
      return added.length
    },
    failed: async (id: string) => { source(id).failed++ },
    read: async (ids: number[]) => { for (const post of posts) if (ids.includes(post.id)) post.read = true },
    readAll: async (id?: string) => { for (const post of posts) if (!id || post.source === id) post.read = true },
    visit: async (id: string, at: number) => { Object.assign(source(id), { opened: at, visits: source(id).visits + 1 }) },
    summaries: async (found: { id: number; summary: Post['summary'] }[]) => { for (const { id, summary } of found) posts.find(post => post.id === id)!.summary = summary },
    comments: async () => null,
    saveComments: async () => {},
    discard: async (ids: number[], gone: boolean) => { for (const post of posts) if (ids.includes(post.id)) post.gone = gone },
    rename: async (id: string, name: string) => { source(id).alias = name || null },
    order: async (ids: string[]) => { for (const item of rows.values()) { const at = ids.indexOf(item.id); item.position = at < 0 ? null : at } },
    note: async (id: number, path: string | null) => { posts.find(post => post.id === id)!.note = path },
    full: async (id: number, text: string, html: string) => { Object.assign(posts.find(post => post.id === id)!, { text, html, whole: true }) },
    html: async (id: number) => posts.find(post => post.id === id)?.html ?? '',
    subscribe: async (feed: { url: string; title: string }) => {
      const id = feed.url.startsWith('https://x.com/') ? 'x:' + feed.url.split('/')[3].toLowerCase() : feed.url
      if (rows.has(id)) return false
      rows.set(id, { ...row(id, { checked: 0 }), ...feed })
      return true
    },
    remove: async (ids: string[]) => { for (const id of ids) { rows.delete(id); posts.splice(0, posts.length, ...posts.filter(post => post.source !== id)) } },
    keep: async (id: string, keep: boolean) => { source(id).keep = keep },
    score: async (id: string, score: SourceRow['score']) => { source(id).score = score },
  }
  for (const [name, run] of Object.entries(fake)) vi.spyOn(readerStore, name as 'read').mockImplementation(run as never)
  return { rows, posts }
}

const sure = () => afterUiEvent(() => document.querySelector<HTMLElement>('dialog.reader-ask .reader-leave')!.click())
const quality: Record<string, number> = { '@strong': 95, '@weak': 5 }
function mount(signedIn = true, widen?: (by: number) => Promise<void>) {
  const listeners = new Set<(event: AiEvent) => void>()
  const emit = (event: AiEvent) => { for (const receive of listeners) receive(event) }
  const store = fakeStore()
  vi.spyOn(ai, 'events').mockImplementation(async handler => { listeners.add(handler); return () => { listeners.delete(handler) } })
  vi.spyOn(ai, 'account').mockResolvedValue((signedIn ? { email: 'user@example.org', plan: 'plus' } : null) as never)
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'm', isDefault: true }] as never)
  let threads = 0
  vi.spyOn(ai, 'newThread').mockImplementation(async () => 't' + ++threads)
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined as never)
  const start = vi.spyOn(ai, 'start').mockImplementation(async (thread, input, _model, _effort, options) => {
    const asked = JSON.parse(input)
    const output = options?.purpose === 'feeds' ? { accounts: asked.feeds.map((item: { id: number }) => ({ id: item.id, quality: 80, reason: '一手经验' })) }
      : options?.purpose === 'accounts' ? { accounts: asked.accounts.map((item: { id: number; handle: string }) => ({ id: item.id, quality: quality[item.handle] ?? 50, reason: '理由' })) }
      : { posts: asked.posts.map((item: { id: number; author: string }) => ({ id: item.id, summary: '摘要' + item.author, points: [] })) }
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId: thread, turnId: 'u', item: { id: 'i', type: 'agentMessage', text: JSON.stringify(output) } } } as never)
      emit({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'u', status: 'completed' } } } as never)
    })
    return 'u'
  })
  const timeline = vi.spyOn(xSource, 'timeline').mockImplementation(async handle => {
    if (handle === 'private') throw new Error('X account unavailable')
    return JSON.stringify(line(handle, handle === 'quiet' ? [{ at: Date.now() - 60 * day }] : handle === 'weak' ? [0, 1, 2].map(() => ({ likes: 0, text: 'gm' })) : Array.from({ length: 6 }, (_, i) => ({ at: Date.now() - (i + 1) * day + 2 * hour, likes: 90 }))))
  })
  const feed = vi.spyOn(readerSource, 'feed').mockImplementation(async () => ({ url: blog, title: '某博客', site: 'https://blog.example/',
    posts: [{ key: 'one', url: 'https://blog.example/one', title: '第一篇', text: '正文', html: '<p><strong>正文</strong> <a href="https://a.example/">链接</a></p>', at: now - hour, data: {} }] }))
  const article = vi.spyOn(readerSource, 'article').mockImplementation(async url => {
    if (url.includes('closed')) throw 'no text'
    return { text: 'The whole article. '.repeat(30), html: '<h2>Part</h2><p>' + 'The whole article. '.repeat(30) + '</p>' }
  })
  const author = vi.spyOn(xSource, 'author').mockImplementation(async id => {
    if (id === '7') return 'Renamed'
    if (id === '8') return 'strong'
    throw 'missing'
  })
  const host = document.body.appendChild(document.createElement('div'))
  const open = vi.fn()
  const save = vi.fn(async () => ({ path: '/notes/a.md', pictures: Promise.resolve(2) }))
  const noteFolder = vi.fn((): string | undefined => 'Inbox/2026-12-25')
  const openNote = vi.fn(async () => true)
  let reader!: Reader
  dispose = render(() => {
    reader = createReader(createAiSession())
    return createComponent(ReaderPanel, { reader, back() {}, open, save, noteFolder, openNote, widen })
  }, host)
  const press = (label: string, root: ParentNode = host) => {
    const button = [...root.querySelectorAll('button')].find(node => node.textContent!.trim().startsWith(label))
    expect(button, label).toBeTruthy()
    afterUiEvent(() => button!.click())
  }
  const account = (name: string) => afterUiEvent(() => [...host.querySelectorAll<HTMLElement>('.reader-row')].find(node => node.textContent!.includes(name))!.click())
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog.follow-review')!
  const item = (name: string) => [...dialog().querySelectorAll('.follow-list li')].find(node => node.textContent!.includes(name))!
  return { host, open, save, noteFolder, openNote, start, timeline, feed, article, author, press, account, dialog, item, store, reader: () => reader, notify: (event: AiEvent) => emit(event) }
}

it('subscribes to an X account by its address, and reads its posts from the public service', async () => {
  const { host, open, start, timeline, press, account, store, reader } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  expect(host.querySelector('.reader-add')!.textContent).not.toContain('关注')
  await reader().subscribe('https://x.com/strong')
  expect(timeline).toHaveBeenCalledWith('strong')
  await vi.waitFor(() => expect(store.posts).toHaveLength(6))
  expect([...store.rows.keys()]).toEqual(['x:strong'])
  account('Name strong')
  await vi.waitFor(() => expect(host.querySelectorAll('article.x-post')).toHaveLength(6))
  expect(host.querySelector('.x-post-text')?.textContent).toContain('strong compiler')
  // Opened is read, but what was new keeps its mark while it is on screen.
  await vi.waitFor(() => expect(store.posts.some(post => !post.read)).toBe(false))
  expect(host.querySelectorAll('.reader-new').length).toBeGreaterThan(0)
  expect(store.rows.get('x:strong')).toMatchObject({ visits: 1, opened: now })
  // No tokens are spent on reading, and a summary is written once.
  const digests = () => start.mock.calls.filter(call => call[4]?.purpose === 'digest')
  expect(digests()).toHaveLength(0)
  press('用 AI 总结 6 条')
  await vi.waitFor(() => expect(host.querySelectorAll('.x-post-summary')).toHaveLength(6))
  expect(Object.keys(JSON.parse(digests()[0][1]))).toEqual(['posts'])
  account('全部最新')
  account('Name strong')
  await vi.waitFor(() => expect(host.querySelectorAll('.x-post-summary')).toHaveLength(6))
  expect(digests()).toHaveLength(1)
  afterUiEvent(() => host.querySelector<HTMLElement>('.x-post .daily-source')!.click())
  expect(open).toHaveBeenCalledWith('https://x.com/strong/status/strong0')
})

it('subscribes by address or handle, and unsubscribes with the posts and without touching X', async () => {
  // Every result counts as in sight.
  vi.stubGlobal('IntersectionObserver', undefined)
  const { host, feed, press, reader, store, timeline, article, open } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  const submit = (address: string) => {
    const form = host.querySelector<HTMLFormElement>('.reader-add form')!
    form.querySelector('input')!.value = address
    afterUiEvent(() => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  }
  feed.mockRejectedValueOnce('no-feed')
  submit('blog.example')
  await vi.waitFor(() => expect(host.querySelector('.reader-add [role=alert]')?.textContent).toContain('没有找到 RSS'))
  submit('blog.example')
  const offer = () => host.querySelector('.reader-offer')!
  // What it brings is shown first, and nothing is stored before it is subscribed to.
  await vi.waitFor(() => expect(offer()?.querySelector('.reader-tiles strong')?.textContent).toBe('第一篇'))
  expect(feed).toHaveBeenLastCalledWith('https://blog.example/', true, undefined)
  expect(store.rows.size).toBe(0)
  const reads = feed.mock.calls.length
  // The posts and their texts are read right here, and nothing leads away.
  press('预览', offer())
  const window = () => document.querySelector('dialog.feed-preview')!
  await vi.waitFor(() => expect(window().querySelectorAll('nav button')).toHaveLength(1))
  await vi.waitFor(() => expect(article).toHaveBeenCalledWith('https://blog.example/one'))
  await vi.waitFor(() => expect(window().querySelector('.reader-prose h2, .reader-prose h3')?.textContent).toBe('Part'))
  expect(window().querySelector('.reader-prose')!.textContent).toContain('The whole article.')
  expect(open).not.toHaveBeenCalled()
  expect(store.rows.size).toBe(0)
  window().querySelector<HTMLElement>('.ob-dialog-close')!.click()
  expect(window()).toBeNull()
  press('订阅', offer())
  await vi.waitFor(() => expect(offer().querySelector('.reader-have')?.textContent).toBe('已订阅'))
  expect(offer().textContent).not.toContain('预览')
  // It was read for the preview already.
  expect(feed.mock.calls.length).toBe(reads)
  press('已订阅', offer())
  await vi.waitFor(() => expect(host.querySelector('.reader-entry strong')?.textContent).toBe('第一篇'))
  press('添加订阅')
  submit('@Strong')
  await vi.waitFor(() => expect(offer()?.querySelectorAll('.reader-tiles > button')).toHaveLength(4))
  press('订阅', offer())
  await vi.waitFor(() => expect(offer().querySelector('.reader-have')?.textContent).toBe('已订阅'))
  press('已订阅', offer())
  await vi.waitFor(() => expect(reader().sources().map(source => [source.id, source.name, source.page])).toEqual([[blog, '某博客', 'https://blog.example/'], ['x:strong', 'Name Strong', 'https://x.com/Strong']]))
  expect(timeline).toHaveBeenCalledWith('Strong')
  await vi.waitFor(() => expect(host.querySelector('.reader-account h2')?.textContent).toContain('@Strong'))
  press('取消订阅', host.querySelector('.reader-tools')!)
  expect(document.querySelector('dialog.reader-ask')!.textContent).toContain('取消订阅「Name Strong」？')
  sure()
  await vi.waitFor(() => expect(reader().sources().map(source => source.name)).toEqual(['某博客']))
  expect(store.posts.map(post => post.source)).toEqual([blog])
})

it('finds subscriptions by their name, and suggests a few', async () => {
  // Every result counts as in sight.
  vi.stubGlobal('IntersectionObserver', undefined)
  const { host, feed, press, store, reader } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-suggestions')).toBeTruthy())
  // Suggestions are only read when asked.
  expect(feed).not.toHaveBeenCalled()
  const found = vi.spyOn(readerSource, 'search').mockResolvedValue([{ url: 'https://blog.example/feed', title: '某博客', description: '关于博客', subscribers: 41675, weekly: 21.9 }, { url: 'rsshub://36kr/hot-list', title: '36氪 - 24小时热榜' }])
  const submit = (text: string) => {
    const form = host.querySelector<HTMLFormElement>('.reader-add form')!
    form.querySelector('input')!.value = text
    afterUiEvent(() => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  }
  const offers = () => [...host.querySelectorAll('.reader-offers > .reader-offer')]
  feed.mockImplementation(async url => { if (url.startsWith('rsshub')) throw 'no-rsshub'; return { url, title: 'Feed', site: null, posts: [{ key: 'a', url: 'https://blog.example/a', title: 'A', text: 'x', html: '', at: now, data: {} }] } })
  // A number is a name, not an address.
  submit('36')
  await vi.waitFor(() => expect(offers()).toHaveLength(2))
  expect(found).toHaveBeenCalledWith('36')
  expect(host.querySelector('.reader-found')!.textContent).toContain('找到 2 个订阅源')
  expect(host.querySelector('.reader-suggestions')).toBeNull()
  expect(offers()[0].querySelector('footer')!.textContent).toMatch(/4\.2万 订阅者.*每周 22 条/u)
  await vi.waitFor(() => expect(offers()[0].querySelectorAll('.reader-tiles > button')).toHaveLength(1))
  // One that cannot be read says so, and the others stay.
  await vi.waitFor(() => expect(offers()[1].querySelector('[role=alert]')?.textContent).toMatch(/RSSHub.*重试/u))
  press('订阅', offers()[0])
  await vi.waitFor(() => expect(reader().sources()).toHaveLength(1))
  // The results stay open after the first subscription.
  expect(offers()).toHaveLength(2)
  expect([...store.rows.keys()]).toEqual(['https://blog.example/feed'])
  // A name that looks like an address is looked up as one first.
  feed.mockRejectedValue('no-feed')
  submit('node.js')
  await vi.waitFor(() => expect(found).toHaveBeenLastCalledWith('node.js'))
  found.mockResolvedValue([])
  submit('nobody')
  await vi.waitFor(() => expect(host.querySelector('.reader-add [role=alert]')?.textContent).toContain('没有找到这个名字'))
  expect(host.querySelector('.reader-suggestions')).toBeTruthy()
})

it('tells how often a feed brings something', () => {
  const at = (...days: number[]) => days.map(count => ({ at: now - count * day }))
  expect(weekly(at(0, 2, 4, 7), now)).toBe(4)
  expect(weekly(at(0, 300), now)).toBe(1)
  // What is hot now says nothing about a week.
  expect(weekly(at(0, .1, .2), now)).toBeUndefined()
})

it('subscribes to the author of an article', async () => {
  const { host, reader, author, feed } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  // The post knows the present name. Where nobody knows the post, the name in its address has to do.
  expect(await reader().subscribe('https://x.com/oldname/status/7')).toMatchObject({ id: 'x:renamed', added: true })
  expect(author).toHaveBeenLastCalledWith('7')
  expect(await reader().subscribe('https://x.com/quiet/article/1')).toMatchObject({ id: 'x:quiet', added: true })
  expect(await reader().subscribe('https://x.com/i/status/8')).toMatchObject({ id: 'x:strong', added: true })
  expect(author).toHaveBeenLastCalledWith('8')
  expect(await reader().subscribe('https://x.com/strong/status/8')).toMatchObject({ id: 'x:strong', added: false })
  expect(feed).not.toHaveBeenCalled()
  expect(reader().sources()).toHaveLength(3)
})

it('asks for a handle instead of opening a private X session for subscriptions', async () => {
  const { host, author } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  const form = host.querySelector<HTMLFormElement>('.reader-add form')!
  form.querySelector('input')!.value = 'https://x.com/i/article/9'
  afterUiEvent(() => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  await vi.waitFor(() => expect(host.querySelector('.reader-add [role="alert"]')?.textContent).toContain('@'))
  expect(host.querySelector('.reader-add .sign-in-prompt')).toBeNull()
  expect(author).not.toHaveBeenCalled()
})

it('works without ChatGPT', async () => {
  const { host, start, press, reader, account } = mount(false)
  await reader().subscribe('@strong')
  await vi.waitFor(() => expect(host.textContent).toContain('Name strong'))
  account('Name strong')
  await vi.waitFor(() => expect(host.querySelector('article.x-post')).toBeTruthy())
  press('用 AI 总结')
  await vi.waitFor(() => expect(host.textContent).toContain('ChatGPT 登录'))
  expect(start).not.toHaveBeenCalled()
})

it('keeps feeds and manual summaries available with automatic AI off, then scores when enabled', async () => {
  expect(automaticAi()).toBe(true)
  setAutomaticAi(false)
  const { reader, store, start } = mount()
  await reader().subscribe('@strong')
  await vi.waitFor(() => expect(store.posts).toHaveLength(6))
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(ai.account).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  await reader().summarize(store.posts.slice(0, 1))
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['digest'])
  afterUiEvent(() => setAutomaticAi(true))
  await vi.waitFor(() => expect(reader().sources()[0].score).toBeTruthy())
  expect(start.mock.calls.map(call => call[4]?.purpose)).toEqual(['digest', 'accounts'])
})

it('sleeps after a signed-out check and wakes on ChatGPT login without waiting another hour', async () => {
  const { reader, start, notify } = mount(false)
  await reader().subscribe('@strong')
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(reader().gpt()).toBe('signedOut'))
  vi.mocked(Date.now).mockReturnValue(now + 4 * hour)
  window.dispatchEvent(new Event('focus'))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(ai.account).toHaveBeenCalledTimes(1)
  expect(ai.models).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  vi.mocked(ai.account).mockResolvedValue({ email: 'user@example.org', plan: 'plus' })
  notify({ method: 'account/login/completed', params: { loginId: 'test', success: true } })
  await vi.waitFor(() => expect(reader().sources()[0].score).toBeTruthy())
})

it('cancels a running score on logout and ignores a late result', async () => {
  const { reader, start, notify } = mount()
  await reader().subscribe('@strong')
  const stopped = vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
  start.mockResolvedValueOnce('busy')
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
  vi.mocked(ai.account).mockResolvedValue(null)
  notify({ method: 'account/updated' })
  await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith('t1', 'busy'))
  expect(reader().gpt()).toBe('signedOut')
  expect(reader().sources()[0].score).toBeUndefined()
})

it('discards a score when automatic AI is switched off while loading the model', async () => {
  const { reader, start } = mount()
  await reader().subscribe('@strong')
  const model = Promise.withResolvers<Awaited<ReturnType<typeof ai.models>>>()
  vi.mocked(ai.models).mockReturnValueOnce(model.promise)
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(ai.models).toHaveBeenCalled())
  afterUiEvent(() => setAutomaticAi(false))
  model.resolve([{ model: 'm', isDefault: true }])
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(ai.newThread).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(reader().sources()[0].score).toBeUndefined()
})

it('scores subscriptions every week from what is stored, and reminds once a week to clean up', async () => {
  const { host, reader, press, dialog, item, store, timeline } = mount()
  await vi.waitFor(() => expect(reader().gpt()).not.toBe('offline'))
  for (const address of ['@strong', '@weak', '@quiet', 'blog.example']) await reader().subscribe(address)
  const reads = timeline.mock.calls.length
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(reader().sources().every(source => source.score)).toBe(true))
  expect(timeline.mock.calls.every(call => call[1] === undefined)).toBe(true)
  expect(timeline.mock.calls.length).toBe(reads)
  expect(reader().sources().find(source => source.handle === 'weak')?.score).toMatchObject({ quality: 5, reason: '理由' })
  await vi.waitFor(() => expect(host.querySelector('.reader-cleanup')?.textContent).toContain('有 2 个账号'))
  // The reminder is the only way there. Looking counts as reminded.
  press('去清理', host.querySelector('.reader-cleanup')!)
  expect(host.querySelector('.reader-cleanup')).toBeNull()
  expect(reader().cleanupDue()).toBe(0)
  const names = () => [...dialog().querySelectorAll('.follow-list a strong')].map(node => node.textContent)
  expect(names()).toEqual(['Name quiet', 'Name weak'])
  expect(dialog().querySelectorAll('input:checked')).toHaveLength(0)
  afterUiEvent(() => item('Name weak').querySelector('input')!.click())
  press('退订 1 个', dialog())
  expect(dialog().querySelector('.follow-confirm')?.textContent).toMatch(/Name weak.*你在 X 上的关注不变/u)
  expect(reader().sources()).toHaveLength(4)
  afterUiEvent(() => dialog().querySelector<HTMLElement>('.follow-leave')!.click())
  await vi.waitFor(() => expect(reader().sources().map(source => source.name)).toEqual(['Name strong', 'Name quiet', '某博客']))
  expect(store.posts.some(post => post.source === 'x:weak')).toBe(false)
  dialog().close()
})

it('tells of new articles until the subscriptions are opened', async () => {
  localStorage.removeItem('onebox.reader.arrived')
  const { reader, feed } = mount()
  reader().show(true)
  await reader().subscribe(blog)
  expect(reader().news()).toBe(false)
  reader().show(false)
  const posts = [1, 2].map(id => ({ key: 'new' + id, url: 'https://blog.example/' + id, title: 'New ' + id, text: 'Text', html: '', at: now + id, data: {} }))
  feed.mockResolvedValue({ url: blog, title: 'Blog', site: null, posts: posts.slice(0, 1) })
  await reader().refreshAll()
  expect(reader().news()).toBe(true)
  // Opening them is enough, nothing has to be read.
  afterUiEvent(() => reader().show(true))
  expect(reader().news()).toBe(false)
  expect(reader().unread()).toBeGreaterThan(0)
  // Nothing new, nothing to tell. What comes while they are open is seen there.
  afterUiEvent(() => reader().show(false))
  await reader().refreshAll()
  expect(reader().news()).toBe(false)
  afterUiEvent(() => reader().show(true))
  feed.mockResolvedValue({ url: blog, title: 'Blog', site: null, posts })
  await reader().refreshAll()
  afterUiEvent(() => reader().show(false))
  expect(reader().news()).toBe(false)
})

it('scores all feeds with one request, by their articles and not by likes', async () => {
  const { reader, start, feed, article, store } = mount()
  await vi.waitFor(() => expect(reader().gpt()).not.toBe('offline'))
  feed.mockImplementation(async url => {
    const name = new URL(url).hostname.split('.')[0]
    return { url: `https://${name}.example/feed`, title: name, site: null, posts: [{ key: 'k', url: `https://${name}.example/a`, title: '标题 ' + name, text: '', at: now - hour, data: {} }] }
  })
  for (const name of ['one', 'two', 'closed']) await reader().subscribe(name + '.example')
  // Scored by the former rules, not a week ago.
  store.rows.get('https://one.example/feed')!.score = { handle: '', at: now, state: 'scored', score: 11 }
  vi.mocked(Date.now).mockReturnValue(now + 2 * hour)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(reader().sources().every(source => source.score?.rules === 1)).toBe(true))
  const asked = start.mock.calls.filter(call => call[4]?.purpose === 'feeds')
  expect(asked).toHaveLength(1)
  const input = JSON.parse(asked[0][1]).feeds
  expect(input).toHaveLength(3)
  expect(input[0].articles[0]).toContain('The whole article.')
  expect(input[2]).toMatchObject({ titles: ['标题 closed'], articles: ['标题 closed'] })
  expect(article).toHaveBeenCalledTimes(3)
  // 70 % of 80, and five of twenty for one article a month.
  expect(reader().sources()[0].score).toMatchObject({ score: 71, quality: 80, reason: '一手经验' })
  expect(start.mock.calls.every(call => call[4]?.purpose === 'feeds')).toBe(true)
})

it('lists articles, and reads one with its structure where it is chosen', async () => {
  const { host, reader, start, feed, article, press, store, open } = mount()
  await vi.waitFor(() => expect(reader().gpt()).not.toBe('offline'))
  feed.mockResolvedValueOnce({ url: blog, title: 'HN', site: null, posts: ['a', 'b', 'closed'].map((key, i) => ({ key, url: 'https://a.example/' + key, title: 'Story ' + key, text: '', at: now - i * hour, data: { comments: 'https://hn.example/' + key } })) })
  await reader().subscribe('blog.example')
  const entries = () => [...host.querySelectorAll<HTMLElement>('.reader-entry')]
  await vi.waitFor(() => expect(entries().map(node => node.querySelector('strong')!.textContent)).toEqual(['Story a', 'Story b', 'Story closed']))
  const page = () => host.querySelector('.reader-page')!
  expect(page()).toBeNull()
  expect(article).not.toHaveBeenCalled()
  // Looking at the list reads nothing.
  expect(store.posts.some(post => post.read)).toBe(false)
  // No menu of a web page on the list.
  const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  entries()[0].dispatchEvent(menu)
  expect(menu.defaultPrevented).toBe(true)
  afterUiEvent(() => entries()[0].click())
  await vi.waitFor(() => expect(page().querySelector('.reader-prose h2')?.textContent).toBe('Part'))
  expect(page().querySelector('h1')!.textContent).toBe('Story a')
  expect(entries()[0].getAttribute('aria-current')).toBe('true')
  await vi.waitFor(() => expect(store.posts.map(post => post.read)).toEqual([true, false, false]))
  press('讨论')
  expect(open).toHaveBeenLastCalledWith('https://hn.example/a')
  // On to the next ones by key.
  const key = (name: string) => afterUiEvent(() => page().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
  key('j')
  await vi.waitFor(() => expect(page().querySelector('h1')!.textContent).toBe('Story b'))
  key('j')
  await vi.waitFor(() => expect(page().textContent).toContain('这里读不到全文'))
  key('j')
  expect(page().querySelector('h1')!.textContent).toBe('Story closed')
  key('k')
  await vi.waitFor(() => expect(page().querySelector('.reader-prose h2')).toBeTruthy())
  expect(start).not.toHaveBeenCalled()
  press('用 AI 总结', page())
  await vi.waitFor(() => expect(page().querySelector('.reader-summary')?.textContent).toContain('摘要'))
  expect(start).toHaveBeenCalledTimes(1)
  expect(article).toHaveBeenCalledTimes(3)
})

it('puts subscriptions in an order by hand, and unsubscribes from the menu of a row', async () => {
  const { host, reader, feed, store, press } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  feed.mockImplementation(async url => { const name = new URL(url).hostname.split('.')[0]
    return { url: `https://${name}.example/feed`, title: name, site: null, posts: [{ key: 'k', url: `https://${name}.example/a`, title: name, text: 'x', at: now - 'abc'.indexOf(name) * hour, data: {} }] } })
  for (const name of ['a', 'b', 'c']) await reader().subscribe(name + '.example')
  const rows = () => [...host.querySelectorAll<HTMLElement>('.reader-row[data-source]')]
  const order = () => rows().map(row => row.querySelector('strong')!.textContent)
  await vi.waitFor(() => expect(order()).toEqual(['a', 'b', 'c']))
  const box = (top: number, height: number) => ({ left: 0, right: 200, width: 200, top, bottom: top + height, height }) as DOMRect
  for (const [i, row] of rows().entries()) vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(box(i * 34, 34))
  const list = host.querySelector<HTMLElement>('.reader-order')!
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(box(0, 102))
  vi.spyOn(host.querySelector('.reader-accounts')!, 'getBoundingClientRect').mockReturnValue(box(0, 102))
  const under = vi.spyOn(document, 'elementFromPoint').mockReturnValue(list)
  const pointer = (type: string, y: number, target: EventTarget = window) => afterUiEvent(() => target.dispatchEvent(new PointerEvent(type, { clientX: 100, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, pointerType: 'mouse', bubbles: true, cancelable: true })))
  const last = rows()[2]
  // Escape leaves everything as it was.
  pointer('pointerdown', 85, last)
  pointer('pointermove', 17)
  expect('moving' in last.dataset).toBe(true)
  afterUiEvent(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect('moving' in last.dataset).toBe(false)
  pointer('pointerup', 17)
  expect(order()).toEqual(['a', 'b', 'c'])
  pointer('pointerdown', 85, last)
  pointer('pointermove', 17)
  pointer('pointerup', 17)
  under.mockRestore()
  const showing = host.querySelector('.reader-row[aria-current]')
  afterUiEvent(() => last.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true })))
  // Letting go does not open it.
  expect(host.querySelector('.reader-row[aria-current]')).toBe(showing)
  await vi.waitFor(() => expect(order()).toEqual(['c', 'a', 'b']))
  await vi.waitFor(() => expect(store.rows.get('https://c.example/feed')!.position).toBe(0))
  const menu = () => [...document.querySelectorAll<HTMLButtonElement>('.daily-menu button')]
  const choose = (row: number, label: string) => {
    afterUiEvent(() => rows()[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    afterUiEvent(() => menu().find(button => button.textContent === label)!.click())
  }
  for (const [row, label, expected] of [[2, '移到最前', 'bca'], [0, '下移', 'cba'], [2, '上移', 'cab']] as const) {
    choose(row, label)
    await vi.waitFor(() => expect(order().join('')).toBe(expected))
  }
  afterUiEvent(() => rows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })))
  await vi.waitFor(() => expect(order()).toEqual(['a', 'c', 'b']))
  choose(0, '下移')
  await vi.waitFor(() => expect(order()).toEqual(['c', 'a', 'b']))
  choose(1, '取消订阅')
  // Only after it is confirmed.
  press('取消', document.querySelector('dialog.reader-ask')!)
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(order()).toEqual(['c', 'a', 'b'])
  const rename = async (name: string) => {
    choose(0, '重命名')
    const box = document.querySelector<HTMLDialogElement>('dialog.reader-ask')!
    const field = box.querySelector('input')!
    expect(box.textContent).toContain('留空则恢复原名：c')
    field.value = name
    field.dispatchEvent(new Event('input'))
    press('保存', box)
    await vi.waitFor(() => expect(order()[0]).toBe(name || 'c'))
  }
  await rename('我的名字')
  await rename('')
  choose(1, '取消订阅')
  sure()
  await vi.waitFor(() => expect(order()).toEqual(['c', 'b']))
  afterUiEvent(() => rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  expect(menu().map(button => button.textContent)).toEqual(['全部标为已读', '刷新', '重命名', '下移', '取消订阅'])
  afterUiEvent(() => document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
  afterUiEvent(() => host.querySelector('.reader-accounts > .reader-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  afterUiEvent(() => menu().find(button => button.textContent === '恢复按更新时间排序')!.click())
  await vi.waitFor(() => expect(order()).toEqual(['b', 'c']))
})

it('keeps the articles of each source apart, with more of them and while another one is updated', async () => {
  const { host, reader, feed, account } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  feed.mockImplementation(async url => { const name = new URL(url).hostname.split('.')[0]
    return { url: `https://${name}.example/feed`, title: '源' + name, site: null, posts: Array.from({ length: 45 }, (_, i) => ({ key: '' + i, url: `https://${name}.example/${i}`, title: `${name} ${i}`, text: 'x', at: now - i * hour, data: {} })) } })
  for (const name of ['a', 'b']) await reader().subscribe(name + '.example')
  const titles = () => [...host.querySelectorAll('.reader-entry strong')].map(node => node.textContent!)
  account('源a')
  await vi.waitFor(() => expect(titles()).toHaveLength(30))
  expect(titles().every(title => title.startsWith('a '))).toBe(true)
  expect(host.querySelector('.reader-end')).toBeNull()
  // Older ones follow by themselves near the end of the list.
  afterUiEvent(() => host.querySelector('.reader-posts')!.dispatchEvent(new Event('scroll')))
  await vi.waitFor(() => expect(titles()).toHaveLength(45))
  expect(host.querySelector('.reader-end')?.textContent).toContain('已显示全部 45 篇')
  expect(titles().every(title => title.startsWith('a '))).toBe(true)
  const before = feed.mock.calls.length
  await reader().refresh('https://b.example/feed')
  // Only the one that was asked for is fetched, and what is shown stays.
  expect(feed.mock.calls.slice(before).map(call => call[0])).toEqual(['https://b.example/feed'])
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(titles().filter(title => !title.startsWith('a '))).toEqual([])
  // The menu of an article updates what is shown, here all of them.
  account('全部最新')
  await vi.waitFor(() => expect(titles()).toHaveLength(30))
  const calls = feed.mock.calls.length
  const menuOf = (node: Element, label: string) => {
    afterUiEvent(() => node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    afterUiEvent(() => [...document.querySelectorAll<HTMLElement>('.daily-menu button')].find(button => button.textContent === label)!.click())
  }
  menuOf(host.querySelector('.reader-entry')!, '刷新列表')
  await vi.waitFor(() => expect(feed.mock.calls.slice(calls).map(call => call[0]).sort()).toEqual(['https://a.example/feed', 'https://b.example/feed']))
  afterUiEvent(() => host.querySelector('.reader-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  afterUiEvent(() => [...document.querySelectorAll<HTMLElement>('.daily-menu button')].find(button => button.textContent === '全部标为已读')!.click())
  await vi.waitFor(() => expect(reader().unread()).toBe(0))
  account('源b')
  await vi.waitFor(() => expect(titles()).toHaveLength(30))
  expect(titles().every(title => title.startsWith('b '))).toBe(true)
  // Thrown away, it stays away when the feed is read again, unless it is taken back.
  const first = titles()[0]
  menuOf(host.querySelector('.reader-entry')!, '删除')
  expect(titles()).not.toContain(first)
  await reader().refresh('https://b.example/feed')
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(titles()).not.toContain(first)
  afterUiEvent(() => host.querySelector<HTMLElement>('.reader-undo button')!.click())
  await vi.waitFor(() => expect(titles()[0]).toBe(first))
  expect(host.querySelector('.reader-undo')).toBeNull()
})

it('takes over a list from another computer, and adds nothing twice', async () => {
  const { reader } = mount()
  const list = (names: string[]) => `<opml><body>${names.map(name => `<outline text="${name}" xmlUrl="https://${name}.example/feed"/>`).join('')}</body></opml>`
  await vi.waitFor(() => expect(reader().sources()).toEqual([]))
  expect(await reader().take(list(['c', 'a', 'b']))).toEqual({ added: 3, all: 3 })
  expect(reader().sources().map(source => [source.name, source.position]).sort()).toEqual([['a', 1], ['b', 2], ['c', 0]])
  expect(await reader().take(list(['a', 'd']))).toEqual({ added: 1, all: 2 })
  // The order that is here stays.
  expect(reader().sources().find(source => source.name === 'c')?.position).toBe(0)
  expect(reader().list()).toContain('xmlUrl="https://d.example/feed"')
  await expect(reader().take('nothing')).rejects.toThrow('no-opml')
})

it('shows what others answered below the topic of a forum', async () => {
  expect(['https://linux.do/t/topic/42', 'https://f.example/t/some-words/42/7', 'https://f.example/t/words', 'https://blog.example/42'].map(isTopic)).toEqual([true, true, false, false])
  const { host, reader, feed } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  feed.mockResolvedValueOnce({ url: blog, title: 'LINUX DO', site: null, posts: [{ key: 't', url: 'https://linux.do/t/topic/42', title: '瓶子质量这么好吗:distorted_face:', text: '正文'.repeat(200),
    html: `<p>${'正文'.repeat(200)}</p><p><small>65 个帖子 - 37 位参与者</small></p><p><a href="https://linux.do/t/topic/42">阅读完整话题</a></p>`, at: now, data: {} }] })
  const comments = { total: 64, rows: [{ number: 2, name: '甲', at: new Date(now).toISOString(), likes: 5, html: '<p>同意 <img src="https://a.b/s.png" alt=":smile:" width="20"></p>' }, { number: 3, name: '乙', at: new Date(now).toISOString(), likes: 0, to: 2, html: '<p>不同意</p>' }] }
  const read = vi.spyOn(readerSource, 'comments').mockResolvedValue(comments)
  const save = vi.spyOn(readerStore, 'saveComments')
  await reader().subscribe('blog.example')
  await vi.waitFor(() => expect(host.querySelector('.reader-entry strong')?.textContent).toBe('瓶子质量这么好吗'))
  // Nothing is asked of the forum before the topic is opened.
  expect(read).not.toHaveBeenCalled()
  afterUiEvent(() => host.querySelector<HTMLElement>('.reader-entry')!.click())
  await vi.waitFor(() => expect(host.querySelectorAll('.reader-comments li')).toHaveLength(2))
  const list = host.querySelector('.reader-comments')!
  expect(list.querySelector('h2')!.textContent).toBe('评论 64')
  expect(list.querySelectorAll('.reader-comment-by')[0].textContent).toContain('5 赞')
  expect(list.querySelectorAll('.reader-comment-by')[1].textContent).toContain('回复 甲')
  expect(list.querySelector('.reader-emoji')).toBeTruthy()
  expect(host.querySelector('.reader-page > .reader-prose')!.textContent).not.toMatch(/参与者|完整话题/u)
  expect(save).toHaveBeenCalledWith(1, { ...comments, read: Date.now() })
  const text = withComments({ text: '问题' } as Post, { ...comments, read: 1 }).text
  expect(text).toMatch(/问题[^]*2\. \(5\) 同意\n3\. \(0\) 不同意/)
})

it('gives the description of a question its paragraphs back while its page cannot be read', () => {
  const url = 'https://www.zhihu.com/question/1'
  const flat = (text: string) => flatQuestion({ url, text })
  expect(flat('他说“不走戏”，比不上AI（人工智能）。 对词是基础。 “是不是我们自己？” 演员 72 小时 <b>。 结论包括： 第一条 https://a.b/s?id=1&x=2')).toBe(
    '<p>他说“不走戏”，比不上AI（人工智能）。</p><p>对词是基础。</p><p>“是不是我们自己？”</p><p>演员 72 小时 &lt;b&gt;。</p><p>结论包括：</p><p>第一条 <a href="https://a.b/s?id=1&amp;x=2">https://a.b/s?id=1&amp;x=2</a></p>')
  expect(flat('守好本分。https://baijiahao.baidu.com/s?id=18')).toBe('<p>守好本分。<a href="https://baijiahao.baidu.com/s?id=18">https://baijiahao.baidu.com/s?id=18</a></p>')
  // What came from the page itself has its layout, and other posts have theirs.
  expect(flatQuestion({ url, text: '一。 二', whole: true })).toBeUndefined()
  expect(flatQuestion({ url: 'https://blog.example/1', text: '一。 二' })).toBeUndefined()
})

it('reads a question of the hot list from its own page, laid out and with its top answers', async () => {
  const { host, reader, feed } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  const hot = 'rsshub://zhihu/hot'
  const question = (id: number, at: number) => ({ key: String(id), url: 'https://www.zhihu.com/question/' + id, title: 'Question ' + id, text: '一 二', html: '<p>一 二</p>', at, data: {} })
  // The first in the list is the oldest question.
  feed.mockResolvedValueOnce({ url: hot, title: '知乎热榜', site: null, posts: [question(1, now - 3000 * 86400000), question(2, now), question(3, now)] })
  const answer = (id: number) => 'https://www.zhihu.com/question/1/answer/' + id
  const laidOut = { detail: { text: '一\n二', html: '<p>一<br><br>二</p><figure><img src="https://pic1.zhimg.com/a.jpg"></figure>' },
    replies: [{ author: '甲', text: '重点', html: '<p><b>重点</b></p><ul><li>其一</li></ul><figure><img src="https://pic1.zhimg.com/b.jpg"></figure>', at: new Date(now).toISOString(), avatar: 'https://pic1.zhimg.com/c.jpg', url: answer(7), votes: 1234 },
      { author: '乙', text: '第一段\n\n<b>第二段', url: answer(8) }] }
  const article = vi.spyOn(readerSource, 'article')
  // One page that does not load is tried again at once.
  const visit = vi.spyOn(readerSource, 'question').mockRejectedValueOnce(new Error('Topic page unavailable')).mockResolvedValue(laidOut)
  const kept = new Map<number, unknown>()
  vi.spyOn(readerStore, 'saveComments').mockImplementation(async (id, comments) => { kept.set(id, comments) })
  vi.spyOn(readerStore, 'comments').mockImplementation(async id => (kept.get(id) ?? null) as never)
  await reader().subscribe(hot)
  await vi.waitFor(() => expect([...host.querySelectorAll('.reader-entry strong')].map(title => title.textContent)).toEqual(['Question 1', 'Question 2', 'Question 3']))
  const choose = (at: number) => afterUiEvent(() => host.querySelectorAll<HTMLElement>('.reader-entry')[at].click())
  // Passing over a question does not visit it.
  choose(1)
  choose(0)
  expect(visit).not.toHaveBeenCalled()
  const text = () => host.querySelector('.reader-page > .reader-prose')!
  // The description of the feed has no layout. It does not flash up before the right one.
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(text().textContent).toBe('')
  expect(host.querySelector('.reader-loading')!.textContent).toBe('正在加载问题和回答…')
  const tool = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.reader-corner button')].find(button => button.textContent === label)
  await vi.waitFor(() => expect(host.querySelectorAll('.reader-answers > ol > li')).toHaveLength(2), 3000)
  await vi.waitFor(() => expect(text().querySelector('figure img')).toBeTruthy())
  expect(visit.mock.calls).toEqual([['https://www.zhihu.com/question/1'], ['https://www.zhihu.com/question/1']])
  expect([...text().querySelectorAll('p')].map(line => line.textContent)).toEqual(['一', '二'])
  // The answers count, not who wrote them.
  // Short as the question is, its answers can be summarized.
  expect(tool('用 AI 总结')?.disabled).toBe(false)
  expect(tool('存为笔记')?.disabled).toBe(false)
  expect(host.querySelector('.reader-answers .reader-icon, .reader-comment-by, .reader-answers > h2, .reader-page > header p')).toBeNull()
  expect(host.querySelector('.reader-answers .reader-prose li')!.textContent).toBe('其一')
  expect(host.querySelector('.reader-answers .reader-prose b')!.textContent).toBe('重点')
  expect([...host.querySelectorAll('.reader-answers > ol > li:last-child .reader-prose p')].map(line => line.textContent)).toEqual(['第一段', '<b>第二段'])
  expect([...host.querySelectorAll('.reader-toc nav button')].map(button => button.textContent)).toEqual(['回答 1', '回答 2'])
  // The title is the way to the original, and nothing has to be pressed.
  expect(host.querySelector<HTMLAnchorElement>('.reader-page h1 a')!.href).toBe('https://www.zhihu.com/question/1')
  expect(host.querySelector('.reader-page > .reader-whole, .reader-comments button')).toBeNull()
  expect(article).not.toHaveBeenCalled()
  // Another one needs a sign-in. The window comes up by itself, this once.
  const poll = vi.spyOn(siteSearch, 'poll').mockResolvedValue(null)
  const start = vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined)
  const verify = vi.spyOn(siteSearch, 'verify').mockResolvedValue(undefined)
  vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const dialog = () => document.querySelector('.zhihu-login[open]')
  visit.mockRejectedValueOnce(new Error('site-login:zhihu'))
  choose(1)
  expect(host.querySelector('.reader-comments')).toBeNull()
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('知乎需要登录才能查看回答'), 3000)
  expect(start).toHaveBeenCalledWith('zhihu', '', expect.any(Object))
  afterUiEvent(() => dialog()!.querySelector<HTMLButtonElement>('button')!.click())
  await vi.waitFor(() => expect(dialog()).toBeNull())
  // The window is gone a moment before the request for it has ended.
  await new Promise(resolve => setTimeout(resolve, 20))
  const prompt = () => host.querySelector('.sign-in-prompt')
  expect(prompt()!.textContent).toContain('登录知乎')
  // Then the plain description has to do.
  await vi.waitFor(() => expect(text().textContent).toBe('一 二'))
  expect(host.querySelector('.reader-loading')).toBeNull()
  expect(visit).toHaveBeenCalledTimes(3)
  // The button signs in. Then Zhihu wants a check, which has a button of its own, and nothing pops up.
  visit.mockRejectedValueOnce(new Error('site-verify'))
  poll.mockResolvedValue('{"status":"connected"}')
  afterUiEvent(() => prompt()!.querySelector('button')!.click())
  await vi.waitFor(() => expect(prompt()?.textContent).toContain('去知乎验证'), 3000)
  expect(dialog()).toBeNull()
  expect(visit).toHaveBeenCalledTimes(4)
  // Until that is done, other questions are not tried either.
  choose(2)
  await vi.waitFor(() => expect(prompt()?.textContent).toContain('去知乎验证'), 3000)
  expect(visit).toHaveBeenCalledTimes(4)
  afterUiEvent(() => prompt()!.querySelector('button')!.click())
  await vi.waitFor(() => expect(host.querySelectorAll('.reader-answers > ol > li')).toHaveLength(2), 3000)
  expect(verify).toHaveBeenCalledWith('3', expect.any(Object))
  expect(prompt()).toBeNull()
  expect(visit).toHaveBeenCalledTimes(5)
  visit.mockClear()
  // What was read stays, without another visit.
  choose(0)
  await vi.waitFor(() => expect(host.querySelectorAll('.reader-answers > ol > li')).toHaveLength(2))
  await new Promise(resolve => setTimeout(resolve, 900))
  expect(visit).not.toHaveBeenCalled()
  expect(host.querySelector('.reader-end[role=status]')).toBeNull()
  // Refreshing the list leaves the open question alone. That has a button of its own.
  let arrive!: (value: Awaited<ReturnType<typeof readerSource.question>>) => void
  visit.mockReturnValueOnce(new Promise(resolve => { arrive = resolve }))
  feed.mockResolvedValue({ url: hot, title: '知乎热榜', site: null, posts: [question(4, now), question(1, now)] })
  const button = () => host.querySelector<HTMLButtonElement>('.reader-refresh')!
  expect(button().closest('.reader-list-head')!.textContent).toBe('全部最新')
  expect(button().title).toMatch(/^刷新列表 · .*更新$/)
  afterUiEvent(() => button().click())
  expect(button().getAttribute('aria-busy')).toBe('true')
  expect(host.querySelector('.reader-outcome')!.textContent).toBe('正在更新…')
  await vi.waitFor(() => expect(host.querySelector('.reader-outcome')!.textContent).toBe('新增 1 条'), 3000)
  expect(button().getAttribute('aria-busy')).toBeNull()
  expect(visit).not.toHaveBeenCalled()
  const reload = () => [...host.querySelectorAll<HTMLButtonElement>('.reader-corner button')].find(node => node.textContent === '重新加载回答')!
  afterUiEvent(() => reload().click())
  await vi.waitFor(() => expect(visit).toHaveBeenCalledTimes(1))
  expect(reload().disabled).toBe(true)
  expect(button().getAttribute('aria-busy')).toBeNull()
  // Neither is of use before the answers are there.
  expect([tool('用 AI 总结')?.disabled, tool('存为笔记')?.disabled, tool('存为笔记')?.title]).toEqual([true, true, '回答加载完后可用'])
  arrive({ ...laidOut, replies: laidOut.replies.slice(0, 1) })
  await vi.waitFor(() => expect(host.querySelectorAll('.reader-answers > ol > li')).toHaveLength(1))
  await vi.waitFor(() => expect(reload().disabled).toBe(false))
  // What comes while the reader is further down waits above the list.
  const list = host.querySelector<HTMLElement>('.reader-posts')!
  const titles = () => [...host.querySelectorAll('.reader-entry strong')].map(title => title.textContent)
  const before = titles()
  Object.defineProperty(list, 'scrollTop', { value: 500, writable: true, configurable: true })
  feed.mockResolvedValue({ url: hot, title: '知乎热榜', site: null, posts: [question(5, now)] })
  await reader().refresh(hot)
  await vi.waitFor(() => expect(host.querySelector('.reader-newer')?.textContent).toContain('1 条新内容'))
  expect(titles()).toEqual(before)
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.reader-newer button')!.click())
  await vi.waitFor(() => expect(titles()).toHaveLength(before.length + 1))
  expect(list.scrollTop).toBe(0)
  expect(host.querySelector('.reader-newer')).toBeNull()
})

it('makes room for the article beside the list when there are only two columns', async () => {
  const widen = vi.fn(async (_by: number) => {})
  const { host, reader, feed } = mount(true, widen)
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  feed.mockResolvedValueOnce({ url: blog, title: 'Blog', site: null, posts: [{ key: 'a', url: 'https://a.example/a', title: 'A', text: '正文'.repeat(200), at: now, data: {} }] })
  await reader().subscribe('blog.example')
  await vi.waitFor(() => expect(host.querySelector('.reader-entry')).toBeTruthy())
  const panel = host.querySelector<HTMLElement>('.reader')!
  const pane = host.querySelector<HTMLElement>('.reader-reading')!
  vi.spyOn(host.querySelector('.reader-posts')!, 'getBoundingClientRect').mockReturnValue({ width: 446 } as DOMRect)
  const click = () => afterUiEvent(() => host.querySelector<HTMLElement>('.reader-entry')!.click())
  // Three columns have room already.
  click()
  expect(widen).not.toHaveBeenCalled()
  pane.style.display = 'none'
  const grown = Promise.withResolvers<void>()
  widen.mockReturnValueOnce(grown.promise)
  click()
  // The list takes less than before, and the window only adds what the article still needs.
  expect(widen).toHaveBeenCalledWith(320 + 620 - 446)
  expect(panel.hasAttribute('data-reading')).toBe(false)
  expect(host.querySelector<HTMLElement>('.reader-columns')!.style.getPropertyValue('--reader-entries')).toBe('320px')
  pane.style.display = ''
  grown.resolve()
  await vi.waitFor(() => expect(panel.hasAttribute('data-reading')).toBe(true))
  expect(host.querySelector<HTMLElement>('.reader-columns')!.style.getPropertyValue('--reader-entries')).toBe('320px')
})

it('makes the columns wider and remembers it', async () => {
  const { host, reader } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  await reader().subscribe('blog.example')
  await vi.waitFor(() => expect(host.querySelector('.reader-entry')).toBeTruthy())
  const [list, entries] = host.querySelectorAll<HTMLElement>('.reader-divider [role=separator]')
  vi.spyOn(host.querySelector('.reader-list')!, 'getBoundingClientRect').mockReturnValue({ width: 208 } as DOMRect)
  vi.spyOn(host.querySelector('.reader-posts')!, 'getBoundingClientRect').mockReturnValue({ width: 555 } as DOMRect)
  const press = (node: HTMLElement, key: string) => afterUiEvent(() => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
  press(list, 'ArrowRight')
  press(entries, 'ArrowRight')
  const style = host.querySelector<HTMLElement>('.reader-columns')!.style
  expect([style.getPropertyValue('--reader-list'), style.getPropertyValue('--reader-entries')]).toEqual(['224px', '560px'])
  expect([localStorage.getItem('onebox.reader.list-width'), localStorage.getItem('onebox.reader.entries-width')]).toEqual(['224', '560'])
})

it('saves an article as a note, opens it, and offers to save it again once it is gone', async () => {
  const { host, reader, save, noteFolder, openNote, press, start } = mount()
  await vi.waitFor(() => expect(host.querySelector('.reader-add form')).toBeTruthy())
  await reader().subscribe('blog.example')
  await vi.waitFor(() => expect(host.querySelector('.reader-entry')).toBeTruthy())
  afterUiEvent(() => host.querySelector<HTMLElement>('.reader-entry')!.click())
  const row = () => host.querySelector('.reader-corner')!
  // The tools are there while an article is open, and none of them leads to the original.
  expect(row().textContent).not.toContain('原文')
  expect(host.querySelector('.reader-page a[href="https://blog.example/one"]')).toBeNull()
  await vi.waitFor(() => expect(host.querySelector('.reader-prose strong')?.textContent).toBe('正文'))
  noteFolder.mockReturnValueOnce(undefined)
  press('存为笔记', row())
  await vi.waitFor(() => expect(row().textContent).toContain('请先打开一个工作区'))
  const ask = () => document.querySelector<HTMLDialogElement>('dialog.reader-ask')!
  press('存为笔记', row())
  press('取消', ask())
  await vi.waitFor(() => expect(ask()).toBeNull())
  expect(save).not.toHaveBeenCalled()
  press('存为笔记', row())
  const field = ask().querySelector('input')!
  expect([field.value, ask().querySelector('form p')!.textContent]).toEqual(['第一篇', 'Inbox/2026-12-25/第一篇.md'])
  field.value = '我的: 名字'
  field.dispatchEvent(new Event('input'))
  expect(ask().querySelector('form p')!.textContent).toBe('Inbox/2026-12-25/我的 名字.md')
  press('保存', ask())
  await vi.waitFor(() => expect(row().textContent).toContain('打开笔记'))
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ title: '第一篇' }), expect.objectContaining({ name: '某博客' }), '我的 名字')
  await vi.waitFor(() => expect(row().textContent).toContain('有 2 张图片没有下载到'))
  press('打开笔记', row())
  await vi.waitFor(() => expect(openNote).toHaveBeenCalledWith('/notes/a.md'))
  openNote.mockResolvedValueOnce(false)
  press('打开笔记', row())
  await vi.waitFor(() => expect(row().textContent).toMatch(/存为笔记.*可以重新保存/u))
  expect(start).not.toHaveBeenCalled()
})
