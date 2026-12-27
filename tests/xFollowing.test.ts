import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Timeline } from '../src/core/xBrief'
import { advise, judgeLater, scoresDue, scoreWeek, unread, updateFollowing, type Following } from '../src/core/xFollowing'
import followingScript from '../src-tauri/src/x-following.js?raw'
import unfollowScript from '../src-tauri/src/x-unfollow.js?raw'

const now = new Date(2026, 11, 25, 9).getTime()
const hour = 3600000
const day = 24 * hour
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 10000): Timeline => ({ handle, name: 'Name ' + handle, followers,
  posts: posts.map((post, i) => ({ id: handle + i, text: `${handle} ${['compiler', 'database', 'keyboard', 'satellite', 'telescope'][i % 5].repeat(4)} with enough words`, at: now - (i + 1) * hour, likes: 20, ...post })) })
const list = (handles: string[], more: Partial<Following> = {}): Following => ({ me: 'me', at: 1, accounts: handles.map(handle => ({ handle })), scores: [], ...more })

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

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
  const old = list(['a', 'b', 'c'], { accounts: [{ handle: 'a', keep: true, followers: 5 }, { handle: 'b' }, { handle: 'c' }], scores: [{ handle: 'b', at: 1, state: 'quiet' }] })
  const complete = updateFollowing(old, { me: 'me', total: 2, accounts: [{ handle: 'A', name: 'New name' }, { handle: 'd' }] }, 9)
  expect(complete.accounts).toEqual([{ handle: 'A', name: 'New name', keep: true, followers: 5 }, { handle: 'd' }])
  expect(complete.scores).toEqual([])
  expect(updateFollowing(old, { me: 'me', total: 40, accounts: [{ handle: 'd' }] }, 9).accounts.map(row => row.handle)).toEqual(['d', 'a', 'b', 'c'])
  // Another X account starts from scratch.
  expect(updateFollowing(old, { me: 'other', total: 40, accounts: [{ handle: 'd' }] }, 9).accounts).toEqual([{ handle: 'd' }])
})

it('looks again only at what is due', () => {
  const rows = list(['a', 'b', 'c', 'gone'], { scores: [{ handle: 'gone', at: now, state: 'quiet', latest: now - 90 * day }, { handle: 'a', at: now - 8 * day, state: 'scored', score: 70 }, { handle: 'b', at: now - hour, state: 'unreadable' }] })
  expect(scoresDue(rows, now, hour / 2)).toEqual(['a', 'b', 'c'])
  expect(scoresDue(rows, now, 2 * hour)).toEqual(['a', 'c'])
  // A failed look keeps last week's score for a while, and waits before trying again.
  const kept = unread('a', now, rows.scores[1])
  expect(kept).toMatchObject({ score: 70, tried: now })
  expect(scoresDue({ ...rows, scores: [kept] }, now, hour)).not.toContain('a')
  expect(unread('a', now, { ...rows.scores[1], at: now - 15 * day }).state).toBe('unreadable')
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
