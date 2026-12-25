import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { candidates, whole, type Timeline } from '../src/core/xBrief'
import { advise, nextToRead, readDigest, judgeLater, scoresDue, scoreWeek, unread, updateFollowing, type Following } from '../src/core/xFollowing'
import { ai, type AiEvent } from '../src/io/ai'
import { createDailyNews, newsFeed } from '../src/io/dailyNews'
import { createXBriefs, xSource, xStore, type XBriefs } from '../src/io/xBrief'
import { unfollowLimit, xAccount } from '../src/io/xFollowing'
import DailyNewsPanel from '../src/ui/DailyNews'
import { showFollowingReview } from '../src/ui/FollowingReview'
import followingScript from '../src-tauri/src/x-following.js?raw'
import unfollowScript from '../src-tauri/src/x-unfollow.js?raw'
import { afterUiEvent, onlyAccounts } from './uiEvents'

const now = new Date(2026, 11, 25, 9).getTime()
const hour = 3600000
const day = 24 * hour
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 10000): Timeline => ({ handle, name: 'Name ' + handle, followers,
  posts: posts.map((post, i) => ({ id: handle + i, text: `${handle} ${['compiler', 'database', 'keyboard', 'satellite', 'telescope'][i % 5].repeat(4)} with enough words`, at: now - (i + 1) * hour, likes: 20, ...post })) })
const list = (handles: string[], more: Partial<Following> = {}): Following => ({ me: 'me', at: 1, accounts: handles.map(handle => ({ handle })), scores: [], ...more })

let dispose: (() => void) | undefined
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { dispose?.(); dispose = undefined; vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

it('scores a week by quality, response for the size, regularity and substance', () => {
  const daily = Array.from({ length: 6 }, (_, i) => ({ at: now - (i + 1) * day + hour, likes: 80 }))
  const good = scoreWeek(line('good', daily), now, { quality: 90, reason: '具体方法' })
  expect(good).toMatchObject({ state: 'scored', posts: 6, typical: 80, quality: 90, reason: '具体方法', best: { url: 'https://x.com/good/status/good0', likes: 80 } })
  expect(good.score).toBeGreaterThanOrEqual(90)
  const ads = scoreWeek(line('ads', [0, 1].map(() => ({ text: 'Giveaway! use code SAVE20 now', likes: 1 }))), now, { quality: 5, reason: '' })
  expect(ads.score).toBeLessThan(20)
  expect(ads.ads).toBe(2)
  // The same response says less about a much larger account.
  expect(scoreWeek(line('large', daily, 5000000), now, { quality: 90, reason: '' }).score).toBeLessThan(good.score!)
  // Without GPT the measured parts fill the whole scale. Older posts and replies in threads do not count.
  expect(scoreWeek(line('plain', daily), now).score).toBeGreaterThanOrEqual(90)
  expect(scoreWeek(line('old', [{ at: now - 8 * day }, { at: now - hour, parent: 'x' }]), now)).toEqual({ handle: 'old', at: now, state: 'quiet', posts: 0, latest: now - hour })
})

it('completes a score made without GPT to exactly what it would have been', () => {
  const posts = line('a', Array.from({ length: 4 }, (_, i) => ({ at: now - (i + 1) * day + hour, likes: 15 })))
  const judged = { quality: 30, reason: '理由' }
  const alone = scoreWeek(posts, now, undefined, ['text'])
  expect(alone.open?.posts).toEqual(['text'])
  expect(judgeLater(alone, judged)).toEqual(scoreWeek(posts, now, judged))
  expect(judgeLater(alone)).toEqual(scoreWeek(posts, now))
})

it('suggests, but the reader\'s word stands', () => {
  const score = (score: number, posts = 5) => ({ handle: 'a', at: now, state: 'scored' as const, score, posts, quality: 50 })
  expect([80, 50, 20].map(value => advise({ handle: 'a' }, score(value), now))).toEqual(['keep', 'consider', 'remove'])
  expect(advise({ handle: 'a' }, score(5, 2), now)).toBe('consider')
  // Numbers alone never condemn anyone.
  expect(advise({ handle: 'a' }, { ...score(5), quality: undefined }, now)).toBe('consider')
  expect(advise({ handle: 'a', keep: true }, score(5), now)).toBe('keep')
  // Answering others without posting is not silence.
  expect(scoreWeek({ ...line('talker', [{ at: now - 90 * day }]), active: now - day }, now)).toMatchObject({ state: 'quiet', latest: now - day })
  const quiet = (latest: number) => advise({ handle: 'a' }, { handle: 'a', at: now, state: 'quiet', latest }, now)
  expect([quiet(now - 20 * day), quiet(now - 60 * day)]).toEqual(['quiet', 'remove'])
  // Not being able to read an account is never held against it.
  expect([advise({ handle: 'a' }, undefined, now), advise({ handle: 'a' }, unread('a', now), now)]).toEqual(['unknown', 'unknown'])
})

it('takes over a complete list, and never drops accounts because reading stopped early', () => {
  const old = list(['a', 'b', 'c'], { accounts: [{ handle: 'a', keep: true, read: 5 }, { handle: 'b' }, { handle: 'c' }], scores: [{ handle: 'b', at: 1, state: 'quiet' }] })
  const complete = updateFollowing(old, { me: 'me', total: 2, accounts: [{ handle: 'A', name: 'New name' }, { handle: 'd' }] }, 9)
  expect(complete.accounts).toEqual([{ handle: 'A', name: 'New name', keep: true, read: 5 }, { handle: 'd' }])
  expect(complete.scores).toEqual([])
  expect(updateFollowing(old, { me: 'me', total: 40, accounts: [{ handle: 'd' }] }, 9).accounts.map(row => row.handle)).toEqual(['d', 'a', 'b', 'c'])
  // Another X account starts from scratch.
  expect(updateFollowing(old, { me: 'other', total: 40, accounts: [{ handle: 'd' }] }, 9).accounts).toEqual([{ handle: 'd' }])
})

it('gives every account its turn, and looks again only at what is due', () => {
  const rows = list(['a', 'b', 'c', 'gone'], { accounts: [{ handle: 'a', read: 3 }, { handle: 'b', read: 1 }, { handle: 'c' }, { handle: 'gone' }],
    scores: [{ handle: 'gone', at: now, state: 'quiet', latest: now - 90 * day }, { handle: 'a', at: now - 8 * day, state: 'scored', score: 70 }, { handle: 'b', at: now - hour, state: 'unreadable' }] })
  expect(nextToRead(rows, now, 2)).toEqual(['c', 'b'])
  expect(nextToRead(rows, now, 9)).not.toContain('gone')
  expect(scoresDue(rows, now, hour / 2)).toEqual(['a', 'b', 'c'])
  expect(scoresDue(rows, now, 2 * hour)).toEqual(['a', 'c'])
  // A failed look keeps last week's score for a while, and waits before trying again.
  const kept = unread('a', now, rows.scores[1])
  expect(kept).toMatchObject({ score: 70, tried: now })
  expect(scoresDue({ ...rows, scores: [kept] }, now, hour)).not.toContain('a')
  expect(unread('a', now, { ...rows.scores[1], at: now - 15 * day }).state).toBe('unreadable')
})

it('keeps the whole post with its thread and pictures, and adds only the summary', () => {
  const text = '很长的原文。'.repeat(400)
  const media = [{ image: 'https://pbs.twimg.com/media/a.jpg' }]
  const rows = [line('alice', [{ id: '1', text, media }, { id: '2', parent: '1', text: '续篇' }])]
  const [post] = candidates(rows, now, {}, new Set(), now - day, whole)
  expect(post.text).toBe(text + '\n续篇')
  expect(post.media).toEqual(media)
  expect(candidates(rows, now)[0].text).toHaveLength(1200)
  const items = [{ post }, { post: { ...post, id: '9' } }]
  const read = readDigest({ posts: [{ id: 1, summary: '讲了一件事 https://evil.example', points: ['要点'] }, { id: 2, summary: '', points: [] }, { id: 7, summary: '没有这条', points: [] }] }, items)!
  expect(read).toEqual([{ post, summary: '讲了一件事', points: ['要点'] }, items[1]])
  expect(readDigest({}, items)).toBeUndefined()
})

const quality: Record<string, number> = { '@strong': 95, '@weak': 5 }
function mount(saved?: Following, signedIn = true) {
  let emit!: (event: AiEvent) => void
  vi.spyOn(xStore, 'enabled').mockReturnValue(true)
  vi.spyOn(xStore, 'open').mockResolvedValue({ slots: [], recent: [], accounts: onlyAccounts(['picked']), following: saved })
  for (const name of ['accounts', 'record', 'review', 'save'] as const) vi.spyOn(xStore, name).mockResolvedValue()
  const stored = vi.spyOn(xStore, 'following').mockResolvedValue()
  vi.spyOn(newsFeed, 'load').mockRejectedValue(new Error('offline'))
  vi.spyOn(ai, 'events').mockImplementation(async handler => { emit = handler; return () => {} })
  vi.spyOn(ai, 'account').mockResolvedValue((signedIn ? { email: 'user@example.org', plan: 'plus' } : null) as never)
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'm', isDefault: true }] as never)
  let threads = 0
  vi.spyOn(ai, 'newThread').mockImplementation(async () => 't' + ++threads)
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined as never)
  const start = vi.spyOn(ai, 'start').mockImplementation(async (thread, input, _model, _effort, options) => {
    const asked = JSON.parse(input)
    const output = options?.purpose === 'accounts' ? { accounts: asked.accounts.map((row: { id: number; handle: string }) => ({ id: row.id, quality: quality[row.handle] ?? 50, reason: '理由' })) }
      : options?.purpose === 'digest' ? { posts: asked.posts.map((row: { id: number; author: string }) => ({ id: row.id, summary: '摘要' + row.author, points: [] })) } : { items: [] }
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId: thread, turnId: 'u', item: { id: 'i', type: 'agentMessage', text: JSON.stringify(output) } } } as never)
      emit({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'u', status: 'completed' } } } as never)
    })
    return 'u'
  })
  const timeline = vi.spyOn(xSource, 'timeline').mockImplementation(async handle => {
    if (handle === 'private') throw new Error('X account unavailable')
    return JSON.stringify(line(handle, handle === 'quiet' ? [{ at: now - 60 * day }] : handle === 'weak' ? [0, 1, 2].map(() => ({ likes: 0, text: 'gm' })) : Array.from({ length: 6 }, (_, i) => ({ at: now - (i + 1) * day + 2 * hour, likes: 90 }))))
  })
  const following = vi.spyOn(xAccount, 'following').mockImplementation(async progress => {
    progress(2)
    return { me: 'me', total: 4, accounts: ['strong', 'weak', 'quiet', 'private'].map(handle => ({ handle, name: 'Name ' + handle })) }
  })
  vi.spyOn(xAccount, 'pause').mockResolvedValue()
  const unfollow = vi.spyOn(xAccount, 'unfollow').mockResolvedValue({ done: true })
  localStorage.setItem('onebox.daily-news.tab', 'x')
  const host = document.body.appendChild(document.createElement('div'))
  const open = vi.fn()
  let x!: XBriefs
  dispose = render(() => {
    const news = createDailyNews()
    x = createXBriefs(news.session)
    return createComponent(DailyNewsPanel, { news, x, visible: true, back() {}, open, explore() {} })
  }, host)
  const press = (label: string, root: ParentNode = host) => {
    const button = [...root.querySelectorAll('button')].find(node => node.textContent!.trim().startsWith(label))
    expect(button, label).toBeTruthy()
    afterUiEvent(() => button!.click())
  }
  return { host, open, start, stored, timeline, following, unfollow, press, x: () => x, notify: (event: AiEvent) => emit(event) }
}

it('reads the list only when asked, then shows whole posts with summaries beside the picks', async () => {
  const { host, open, start, following, timeline, stored, press, x } = mount()
  await vi.waitFor(() => expect(x().latest()).toBeTruthy())
  expect([...host.querySelectorAll('.x-parts [role=tab]')].map(tab => tab.textContent)).toEqual(['精选', '我关注的'])
  // There is no way to type in an account any more.
  expect(host.textContent).not.toContain('添加 X 账号')
  press('我关注的')
  expect(host.textContent).toContain('不使用你的账号')
  expect(following).not.toHaveBeenCalled()
  press('读取我的关注列表')
  await vi.waitFor(() => expect(host.querySelector('.x-post-summary')).toBeTruthy())
  expect(following).toHaveBeenCalledOnce()
  const post = host.querySelector('article.x-post[data-x-post^=strong]')!
  expect(post.querySelector('.x-post-summary p')?.textContent).toBe('摘要@strong')
  expect(post.querySelector('.x-post-text')?.textContent).toBe(JSON.parse(await timeline.mock.results.find((_, i) => timeline.mock.calls[i][0] === 'strong')!.value).posts[0].text)
  afterUiEvent(() => post.querySelector<HTMLElement>('.daily-source')!.click())
  expect(open).toHaveBeenCalledWith('https://x.com/strong/status/strong0')
  // GPT gets public posts, not whom the reader follows or that they follow anyone.
  const sent = start.mock.calls.find(call => call[4]?.purpose === 'digest')![1]
  expect(Object.keys(JSON.parse(sent))).toEqual(['posts'])
  await vi.waitFor(() => expect(x().mine.list()?.scores).toHaveLength(4))
  expect(stored.mock.lastCall![0].accounts.find(row => row.handle === 'strong')).toMatchObject({ read: now, followers: 10000 })
  press('精选')
  expect(host.querySelector('article.x-post')).toBeNull()
})

it('keeps the originals readable without ChatGPT, and says when X needs a sign-in', async () => {
  const { host, start, following, press, x, timeline, notify } = mount(undefined, false)
  await vi.waitFor(() => expect(x().latest()).toBeTruthy())
  following.mockRejectedValueOnce(new Error('site-login:x'))
  press('我关注的')
  press('读取我的关注列表')
  await vi.waitFor(() => expect(host.querySelector('.sign-in-prompt')).toBeTruthy())
  press('读取我的关注列表')
  await vi.waitFor(() => expect(host.querySelector('article.x-post')).toBeTruthy())
  expect(host.querySelector('.x-post-summary')).toBeNull()
  expect(start).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(x().mine.list()?.scores.find(row => row.handle === 'strong')?.score).toBeGreaterThan(80))
  await vi.waitFor(() => expect(x().mine.work()).toBeUndefined())
  expect(host.textContent).toContain('GPT 暂时不可用')
  showFollowingReview(x(), vi.fn())
  const dialog = document.querySelector('dialog.follow-review')!
  expect(dialog.textContent).toContain('有 2 个账号只按数据打分')
  expect([...dialog.querySelectorAll('.follow-list a')].map(link => link.textContent)).not.toContain('Name weak @weak')

  // Signing in completes the summaries and the scores, without reading any account again.
  const reads = timeline.mock.calls.length
  vi.mocked(ai.account).mockResolvedValue({ email: 'user@example.org', plan: 'plus' } as never)
  notify({ method: 'account/login/completed', params: { success: true, loginId: 'id' } } as never)
  await vi.waitFor(() => expect(host.querySelector('.x-post-summary')).toBeTruthy())
  await vi.waitFor(() => expect(x().mine.list()?.scores.find(row => row.handle === 'weak')).toMatchObject({ quality: 5, reason: '理由' }))
  expect(x().mine.list()?.scores.some(row => row.open)).toBe(false)
  expect(timeline.mock.calls.length).toBe(reads)
  expect(host.textContent).not.toContain('GPT 暂时不可用')
  expect(dialog.textContent).not.toContain('只按数据打分')
})

it('sorts the accounts by their week, and unfollows only what was picked and confirmed', async () => {
  const { x, unfollow, timeline, press } = mount(list(['strong', 'weak', 'quiet', 'private', 'picked']))
  await vi.waitFor(() => expect(x().mine.list()?.scores).toHaveLength(5))
  await vi.waitFor(() => expect(x().mine.work()).toBeUndefined())
  expect(timeline).toHaveBeenCalledWith('strong', 7)
  showFollowingReview(x(), vi.fn())
  const dialog = document.querySelector<HTMLDialogElement>('dialog.follow-review')!
  const handles = () => [...dialog.querySelectorAll('.follow-list a')].map(link => link.getAttribute('href')!.split('/')[3])
  expect(handles()).toEqual(['quiet', 'weak'])
  expect(dialog.querySelectorAll('input:checked')).toHaveLength(0)
  press('未评分', dialog)
  expect(handles()).toEqual(['private'])
  press('建议保留', dialog)
  expect(handles().sort()).toEqual(['picked', 'strong'])
  const box = (handle: string) => [...dialog.querySelectorAll<HTMLInputElement>('.follow-list input')].find(input => input.getAttribute('aria-label')!.endsWith('@' + handle))!
  afterUiEvent(() => box('picked').click())
  press('建议移除', dialog)
  afterUiEvent(() => box('weak').click())
  press('在 X 取消关注 2 个', dialog)
  // Nothing happens before the second, explicit step.
  expect(dialog.querySelector('.follow-confirm')?.textContent).toContain('@weak @picked')
  expect(unfollow).not.toHaveBeenCalled()
  press('取消', dialog)
  press('在 X 取消关注 2 个', dialog)
  afterUiEvent(() => dialog.querySelector<HTMLElement>('.follow-leave')!.click())
  await vi.waitFor(() => expect(x().mine.list()?.accounts.map(row => row.handle)).toEqual(['strong', 'quiet', 'private']))
  expect(unfollow.mock.calls.flat()).toEqual(['weak', 'picked'])
  // An account left on X does not come back through the picks.
  expect(x().accounts().find(row => row.handle === 'picked')).toMatchObject({ following: false, by: 'manual' })
  dialog.close()
})

it('stops at the first doubt and keeps the account, and never leaves many at once', async () => {
  const many = Array.from({ length: 30 }, (_, i) => 'a' + i)
  const scores = many.map(handle => ({ handle, at: now, state: 'quiet' as const }))
  const { x, unfollow } = mount(list(many, { scores }))
  await vi.waitFor(() => expect(x().mine.list()).toBeTruthy())
  await vi.waitFor(() => expect(x().mine.work()).toBeUndefined())
  unfollow.mockResolvedValueOnce({ done: true }).mockResolvedValueOnce({ failed: true })
  await x().mine.unfollow(many)
  expect(unfollow).toHaveBeenCalledTimes(2)
  expect(x().mine.problem()).toBe('x-unfollow-failed')
  expect(x().mine.leaving()).toEqual({ a0: 'done', a1: 'failed' })
  expect(x().mine.list()!.accounts).toHaveLength(29)
  unfollow.mockClear()
  await x().mine.unfollow(many.slice(1))
  expect(unfollow).toHaveBeenCalledTimes(unfollowLimit)
})

// The scripts that run in X's own page.
const page = (url: string, html: string) => {
  (window as never as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(url)
  document.body.innerHTML = html
}
const run = (script: string) => { const raw = (0, eval)(script) as string | null; return raw && JSON.parse(raw) }
const reset = () => { Object.assign(window, { __oneboxFollowing: undefined, __oneboxUnfollowing: undefined, __oneboxUnfollow: undefined }) }
const nav = '<nav><a href="/home">主页</a><a href="/explore">搜索</a><a href="/notifications">通知</a><a href="/me_1">个人资料</a></nav>'
const cell = (handle: string) => `<li><div role="link"><a href="/${handle}"><div dir="auto">Name ${handle}</div></a><a href="/${handle}"><span dir="ltr">@${handle}</span></a>
  <button aria-label="取消关注 @${handle}"><span>正在关注</span></button><p dir="auto">About ${handle}</p></div></li>`

it('collects the reader\'s own following list to its end, and no suggested account', () => {
  try {
    page('https://x.com/i/flow/login', '')
    expect(run(followingScript)).toEqual({ login: true })
    reset()
    page('https://x.com/me_1', nav + '<main><a href="/me_1/following">1,234 正在关注</a><a href="/me_1/verified_followers">68 关注者</a></main>')
    const link = document.querySelector<HTMLElement>('a[href$="/following"]')!
    const clicked = vi.fn((event: Event) => event.preventDefault())
    link.addEventListener('click', clicked)
    expect(run(followingScript)).toEqual({ count: 0 })
    expect(clicked).toHaveBeenCalledOnce()
    page('https://x.com/me_1/following', nav + `<main><ul>${cell('one')}${cell('two')}</ul></main><aside><ul>${cell('suggested')}</ul></aside>`)
    expect(run(followingScript)).toEqual({ count: 2, total: 1234 })
    // The page drops rows that scrolled away.
    document.querySelector('main ul')!.innerHTML = cell('three')
    expect(run(followingScript)).toEqual({ count: 3, total: 1234 })
    let last
    for (let i = 0; i < 25 && !last?.done; i++) last = run(followingScript)
    expect(last).toMatchObject({ done: true, me: 'me_1', count: 3, total: 1234 })
    expect(last.accounts[0]).toEqual({ handle: 'one', name: 'Name one', description: 'About one' })
  } finally { reset(); page('http://localhost:3000/', '') }
})

it('unfollows with X\'s own buttons, only the one account, and only when it is sure', () => {
  const button = (label: string, text: string) => `<button aria-label="${label}">${text}</button>`
  const start = (html: string) => { reset(); page('https://x.com/Weak', `<main>${html}<ul>${cell('other')}</ul></main>`); Object.assign(window, { __oneboxUnfollow: 'weak' }) }
  const steps = (count: number) => { let last; for (let i = 0; i < count && !last; i++) last = run(unfollowScript); return last }
  const profile = () => document.querySelector<HTMLElement>('main > button')!
  const become = (label: string, text: string) => { profile().setAttribute('aria-label', label); profile().textContent = text }
  try {
    // With a confirmation, whose cancel button begins with the same words.
    start(button('取消关注 @Weak', '正在关注'))
    const others = vi.fn()
    document.querySelector('li button')!.addEventListener('click', others)
    const cancel = vi.fn()
    profile().addEventListener('click', () => {
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button>取消</button><button>取消关注</button></div>')
      const [no, yes] = document.querySelectorAll<HTMLElement>('[role=dialog] button')
      no.addEventListener('click', cancel)
      yes.addEventListener('click', () => { document.querySelector('[role=dialog]')!.remove(); become('关注 @Weak', '关注') })
    })
    expect(steps(40)).toEqual({ done: true })
    expect(cancel).not.toHaveBeenCalled()
    expect(others).not.toHaveBeenCalled()

    // Without one, in English.
    start(button('Unfollow @Weak', 'Following'))
    profile().addEventListener('click', () => become('Follow @Weak', 'Follow'))
    expect(steps(40)).toEqual({ done: true })

    // X takes the change back: not done.
    start(button('Unfollow @Weak', 'Following'))
    profile().addEventListener('click', () => become('Follow @Weak', 'Follow'))
    expect(steps(8)).toBeFalsy()
    become('Unfollow @Weak', 'Following')
    expect(steps(80)).toEqual({ failed: true })

    // Never pressed: already left, an unknown confirmation, or the page of someone else.
    const pressed = vi.fn()
    start(button('Follow @Weak', 'Follow'))
    profile().addEventListener('click', pressed)
    expect(steps(40)).toEqual({ done: true, already: true })
    start(button('Unfollow @Weak', 'Following'))
    profile().addEventListener('click', () => document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button>Something else</button></div>'))
    document.body.addEventListener('click', event => { if ((event.target as Element).textContent === 'Something else') pressed() })
    expect(steps(80)).toEqual({ failed: true })
    start(button('Unfollow @Weakling', 'Following'))
    profile().addEventListener('click', pressed)
    expect(steps(30)).toBeFalsy()
    expect(pressed).not.toHaveBeenCalled()
  } finally { reset(); page('http://localhost:3000/', '') }
})
