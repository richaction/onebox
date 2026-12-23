import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { siteSearch } from '../src/io/siteSearch'
import { signIn, signInReason, signInSite } from '../src/ui/SiteLogin'
import { afterUiEvent } from './uiEvents'

const readCode = readFileSync(new URL('../src-tauri/src/x-post-read.js', import.meta.url), 'utf8')
const captureCode = readFileSync(new URL('../src-tauri/src/x-post-capture.js', import.meta.url), 'utf8')

function fixture() {
  vi.spyOn(siteSearch, 'frame').mockResolvedValue(undefined)
  const poll = vi.spyOn(siteSearch, 'poll').mockResolvedValue(null)
  return { poll, start: vi.spyOn(siteSearch, 'start').mockResolvedValue(undefined), verify: vi.spyOn(siteSearch, 'verify').mockResolvedValue(undefined) }
}
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

it('names the site behind a refused request and leaves other errors alone', () => {
  expect(signInSite(new Error('site-login:x'))).toBe('x')
  expect(signInSite('site-login:zhihu')).toBe('zhihu')
  expect(signInSite('site-login:evil')).toBeUndefined()
  expect(signInSite(new Error('服务器返回 HTTP 404'))).toBeUndefined()
  expect(signInReason('x')).toContain('X')
})

it('opens one sign-in window from anywhere and reports the result once it has closed', async () => {
  const { poll, start } = fixture()
  const first = signIn('x')
  expect(signIn('x')).toBe(first)
  await vi.waitFor(() => expect(document.querySelectorAll('.source-login[open]')).toHaveLength(1))
  expect(start).toHaveBeenCalledWith('x', '', expect.any(Object))
  poll.mockResolvedValue('{"status":"connected"}')
  expect(await first).toBe(true)
  expect(document.querySelector('.source-login')).toBeNull()
  poll.mockResolvedValue(null)
  const second = signIn('zhihu')
  await vi.waitFor(() => expect(document.querySelector('.zhihu-login[open]')).toBeTruthy())
  afterUiEvent(() => document.querySelector<HTMLButtonElement>('.source-login button')!.click())
  expect(await second).toBe(false)
})

it('shows the page that asks for a human check at full size', async () => {
  const { verify, start } = fixture()
  const result = signIn('zhihu', { verify: '42' })
  await vi.waitFor(() => expect(verify).toHaveBeenCalledWith('42', expect.any(Object)))
  expect(start).not.toHaveBeenCalled()
  expect(document.querySelector('.zhihu-full')).toBeTruthy()
  afterUiEvent(() => document.querySelector<HTMLButtonElement>('.source-login button')!.click())
  expect(await result).toBe(false)
})

it('takes only the media of the requested X post from the page data', async () => {
  const media = [{ type: 'video', media_url_https: 'https://pbs.twimg.com/a.jpg', secret: 1,
    video_info: { duration_millis: 9, variants: [{ content_type: 'video/mp4', bitrate: 5, url: 'https://video.twimg.com/a.mp4' }] } }]
  const tweet = (id: string) => ({ rest_id: id, core: { user_results: { result: { core: { screen_name: 'alice' } } } },
    legacy: { full_text: '作品', extended_entities: { media } } })
  const run = async (url: string, body: unknown) => {
    const page: { fetch: () => Promise<Response>; __oneboxPost?: unknown } = {
      fetch: async () => Object.defineProperty(new Response(JSON.stringify(body)), 'url', { value: url }),
    }
    class Request { open() {} addEventListener() {} }
    new Function('window', 'location', 'document', 'XMLHttpRequest', captureCode)(page, new URL('https://x.com/i/status/42'), document.implementation.createHTMLDocument(''), Request)
    await page.fetch()
    await new Promise(resolve => setTimeout(resolve, 5))
    return page.__oneboxPost as { post: { mediaDetails: { video_info: { variants: { url: string }[] } }[] } }
  }
  const detail = 'https://x.com/i/api/graphql/abc/TweetDetail?variables=1'
  const found = await run(detail, { data: { entries: [tweet('41'), { result: { tweet: tweet('42') } }] } })
  expect(found.post).toMatchObject({ id_str: '42', user: { screen_name: 'alice' }, text: '作品' })
  expect(found.post.mediaDetails[0].video_info.variants[0].url).toBe('https://video.twimg.com/a.mp4')
  expect(JSON.stringify(found)).not.toContain('secret')
  expect(await run(detail, { data: { tombstone: {} } })).toEqual({ missing: true })
  expect(await run('https://x.com/i/api/graphql/abc/HomeTimeline', { data: tweet('42') })).toBeUndefined()
})

it('reads the requested post from the page store, and tells a sign-in from a missing post', () => {
  const records = new Map<string, unknown>([
    [btoa('Tweet:42'), { media_entities2: { __refs: ['m'] } }],
    ['m', { type: 'video', media_url_https: 'https://pbs.twimg.com/a.jpg', video_info: { __ref: 'i' } }],
    ['i', { duration_millis: 9, variants: { __refs: ['v'] } }],
    ['v', { content_type: 'video/mp4', bitrate: 5, url: 'https://video.twimg.com/a.mp4' }],
  ])
  const read = (path: string, html: string, now = 9000, whole = false) => {
    const page = document.implementation.createHTMLDocument('')
    page.body.innerHTML = html
    const article = page.querySelector('article')
    const environment = { getStore: () => ({ getSource: () => records }) }
    if (article) Object.assign(article, { __reactFiber$a: { return: { memoizedState: { memoizedState: null, next: { memoizedState: { environment } } } } } })
    Object.defineProperty(page, 'readyState', { value: 'complete' })
    const raw = new Function('window', 'location', 'document', 'performance', 'return ' + readCode.slice(readCode.indexOf('(() =>')))(
      { __oneboxArticle: whole }, new URL('https://x.com' + path), page, { now: () => now })
    return raw && JSON.parse(raw)
  }
  const card = '<article><div data-testid="tweetText">作品</div></article>'
  expect(read('/alice/status/42', card)).toEqual({ post: { id_str: '42', user: { screen_name: 'alice' }, text: '作品', mediaDetails: [
    { type: 'video', media_url_https: 'https://pbs.twimg.com/a.jpg', video_info: { duration_millis: 9,
      variants: [{ content_type: 'video/mp4', bitrate: 5, url: 'https://video.twimg.com/a.mp4' }] } }] } })
  expect(read('/alice/status/43', card)).toEqual({ missing: true })
  records.set(btoa('Tweet:44'), { media_entities2: { __refs: [] }, article: { __ref: 'a' }, note_tweet: null })
  records.set('a', { article_results: { __ref: 'b' } })
  records.set('b', { result: { __ref: 'c' } })
  records.set('c', { __id: 'c', title: '标题', content_state: { __ref: 'd' }, media_entities: { __refs: [] }, metadata: null, cover_media_results: null })
  records.set('d', { blocks: { __refs: ['e'] }, entity_map: { __refs: [] } })
  records.set('e', { __typename: 'DraftJsBlock', type: 'unstyled', text: '正文', inline_style_ranges: { __refs: ['f'] } })
  records.set('f', { offset: 0, length: 2, style: 'Bold' })
  expect(read('/alice/status/44', card).post.result).toBeUndefined()
  expect(read('/alice/status/44', card, 100, true).post.result.article.article_results.result).toMatchObject({ title: '标题',
    content_state: { blocks: [{ type: 'unstyled', text: '正文', inlineStyleRanges: [{ offset: 0, length: 2, style: 'Bold' }] }], entityMap: [] } })
  expect(read('/alice/status/43', card, 100)).toBeNull()
  expect(read('/i/flow/login', '')).toEqual({ login: true })
  expect(read('/home', card)).toBeNull()
})

it('finds the media in the page source as it arrives, but only for the requested post', async () => {
  const list = (id: string, file: string) => ({ media_entities2: [{ type: 'video', expanded_url: `https://x.com/alice/status/${id}/video/1`,
    media_url_https: 'https://pbs.twimg.com/a.jpg', note: 'a "quoted" ] bracket',
    video_info: { duration_millis: 9, variants: [{ content_type: 'video/mp4', bitrate: 5, url: 'https://video.twimg.com/' + file }] } }] })
  const load = async (...posts: unknown[]) => {
    const page = document.implementation.createHTMLDocument('')
    Object.defineProperty(page, 'title', { value: 'X 上的 alice：“作品” / X' })
    const frame: { fetch: () => void; __oneboxPost?: { post: { text: string; mediaDetails: { video_info: { variants: { url: string }[] } }[] } } } = { fetch() {} }
    new Function('window', 'location', 'document', 'XMLHttpRequest', captureCode)(frame, new URL('https://x.com/alice/status/42'), page, class { open() {} })
    // The data is a string inside a string, split over two scripts.
    const text = 'push(' + JSON.stringify(JSON.stringify({ id: '42', posts })) + ')'
    for (const part of [text.slice(0, 150), text.slice(150)]) {
      const script = page.createElement('script')
      script.type = 'text/plain'
      script.textContent = part
      page.body.append(script)
    }
    await new Promise(resolve => setTimeout(resolve, 5))
    return frame.__oneboxPost?.post
  }
  const post = await load(list('41', 'reply.mp4'), list('42', 'wanted.mp4'))
  expect(post?.text).toBe('作品')
  expect(post?.mediaDetails[0].video_info.variants[0].url).toBe('https://video.twimg.com/wanted.mp4')
  expect(JSON.stringify(post)).not.toContain('expanded_url')
  expect(await load(list('41', 'reply.mp4'))).toBeUndefined()
})
