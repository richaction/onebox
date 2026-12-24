import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { accountWeights, defaultAccounts, editAccounts, followed, type Account, type Timeline } from '../src/core/xBrief'
import { accountSource, adjustWeights, brokenAccounts, findLeads, freshPlaces, isManual, record, reviewDue, scoreAccounts, weakAccounts, type XRecord, type XReview, type Yield } from '../src/core/xReview'
import { ai, type AiEvent } from '../src/io/ai'
import { createXBriefs, xSource, xStore, type XBriefs } from '../src/io/xBrief'
import { showAccountReview } from '../src/ui/XAccountReview'

const day = 86400000
const now = new Date(2026, 11, 31, 8, 30).getTime()
const [first, second] = defaultAccounts
let dispose = () => {}
afterEach(() => { dispose(); dispose = () => {}; vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

/** A list with only these accounts: `mine` by hand, `managed` by the app. */
const only = (managed: string[], mine: string[] = []): Account[] => [
  ...editAccounts([], ['x'], 1).filter(row => !row.following && !managed.includes(row.handle)),
  ...managed.filter(handle => !defaultAccounts.includes(handle)).map(handle => ({ handle, following: true, by: 'ai' as const, updated: 1 })),
  ...mine.map(handle => ({ handle, following: true, by: 'manual' as const, updated: 1 }))]
const weeks = (accounts: Record<string, Yield>, count = 21, end = now): XRecord[] => Array.from({ length: count }, (_, i) =>
  ({ slot: end - i * day / 3, fetched: end - i * day / 3, accounts, leads: {} }))
const review = (scores: Record<string, number>, at = now - 7 * day): XReview => ({ at, removed: [], added: [], raised: [], lowered: [],
  scores: Object.entries(scores).map(([handle, score]) => ({ handle, score, posts: 9, offered: 9, chosen: 0 })) })

it('tells the reader\'s accounts from the ones the app manages', () => {
  const rows: Account[] = [{ handle: 'legacy', following: true, updated: 1 }, { handle: 'found', following: true, by: 'ai', trial: 5, updated: 1 }, { handle: first, weight: 1, updated: 1 }]
  expect(['legacy', 'found', first, second].map(handle => accountSource(rows, handle))).toEqual(['manual', 'trial', 'builtin', 'builtin'])
  // Restoring the built-in list does not claim it for the reader.
  const restored = editAccounts([{ handle: first, following: false, by: 'manual', updated: 1 }], [...defaultAccounts], 2)
  expect(isManual(restored, first)).toBe(false)
})

it('records what each account gave to a brief, and whom it pointed to', () => {
  const post = (id: string, at: number, more = {}) => ({ id, at, text: 'text', ...more })
  const lines: Timeline[] = [{ handle: 'Alice', shared: ['newbie', 'alice'], posts: [post('1', now - 1000, { quote: { handle: 'Other', text: 'q' } }), post('2', now - 9 * day)] }]
  const chosen = { handle: 'alice' } as never
  expect(record(7, now, now - day, ['alice', 'bob'], lines, [chosen], [{ posts: [chosen] } as never])).toEqual({ slot: 7, fetched: now,
    accounts: { alice: { posts: 1, latest: now - 1000, offered: 1, chosen: 1, lead: 1 }, bob: { failed: true } }, leads: { newbie: ['alice'], other: ['alice'] } })
})

it('waits for three days of briefs before each review', () => {
  expect(reviewDue(weeks({}, 5), [], now + 9 * day)).toBe(false)
  expect(reviewDue(weeks({}, 9), [], now)).toBe(false)
  expect(reviewDue(weeks({}, 10), [], now)).toBe(true)
  expect(reviewDue(weeks({}, 40), [review({ a: 1 }, now - 2 * day)], now)).toBe(false)
  // Dropping a broken account in between does not put the review off.
  expect(reviewDue(weeks({}, 40), [{ ...review({}), at: now - day }, review({ a: 1 }, now - 3 * day)], now)).toBe(true)
})

it('scores results, quality and ratings, and stays careful with little evidence', () => {
  const rows = [...only(['good', 'noisy', 'quiet']), { handle: 'liked', following: true, by: 'ai' as const, weight: 3, updated: 1 }]
  const records = weeks({ good: { posts: 2, offered: 1, chosen: 1, lead: 1 }, noisy: { posts: 9, offered: 2 }, quiet: {}, liked: {} })
  const judged = new Map([['good', { quality: 90, reason: '首发' }], ['noisy', { quality: 10, reason: '空话' }]])
  const scores = scoreAccounts(records, rows, judged)
  const of = (handle: string) => scores.find(row => row.handle === handle)!.score
  expect(of('good')).toBeGreaterThan(80)
  expect(of('noisy')).toBeLessThan(35)
  expect(of('quiet')).toBeGreaterThan(40)
  expect(of('liked')).toBe(of('quiet') + 10)
  expect(adjustWeights(scores, rows).map(({ handle, auto }) => [handle, auto])).toEqual([['good', 1], ['noisy', -1]])
  // The app's share is bounded and leaves the reader's rating alone.
  expect(adjustWeights(scores, rows.map(row => ({ ...row, auto: 2 }))).map(row => row.handle)).toEqual(['noisy'])
  expect(accountWeights([{ handle: 'A', weight: -3, auto: 1, updated: 1 }, { handle: 'b', trial: 9, updated: 1 }])).toEqual({ a: -2, b: 1 })
})

it('drops managed accounts that stop working at once, but never one added by hand', () => {
  const rows = only(['gone', 'asleep', 'flaky'], ['mine'])
  const old = now - 60 * day
  const records = weeks({ gone: { failed: true }, mine: { failed: true }, asleep: { latest: old }, flaky: { failed: true } }, 12)
  records[4].accounts = { ...records[4].accounts, flaky: { latest: now } }
  expect(brokenAccounts(records, rows, now)).toEqual([{ handle: 'gone', why: 'unreadable' }, { handle: 'asleep', why: 'inactive' }])
  // A bad day of the service is not enough.
  expect(brokenAccounts(records.slice(0, 8), rows, now).map(row => row.handle)).toEqual(['asleep'])
})

it('lets go of failed trials and of low scores twice in a row, and spares the reader\'s own', () => {
  const rows: Account[] = [...only(['low', 'once', 'rare'], ['mine']), { handle: 'tried', following: true, by: 'ai', trial: now - 1, updated: 1 }, { handle: 'trying', following: true, by: 'ai', trial: now + day, updated: 1 }]
  const { scores } = review({ low: 20, once: 20, rare: 20, mine: 5, tried: 45, trying: 5 })
  scores.find(row => row.handle === 'rare')!.posts = 1
  expect(weakAccounts(scores, rows, review({ low: 30, once: 60, rare: 20, mine: 5 }), now).map(({ handle, why }) => [handle, why])).toEqual([['tried', 'trial'], ['low', 'score']])
})

it('finds new accounts that two followed ones point to, and leaves removed ones alone', () => {
  const rows: Account[] = [...only(['a', 'b', 'c']), { handle: 'refused', following: false, by: 'manual', updated: 1 }, { handle: 'failed', following: false, by: 'ai', updated: now - 5 * day }]
  const records = weeks({}, 2)
  records[0].leads = { fresh: ['a'], lonely: ['a'], refused: ['a', 'b'], failed: ['a', 'b'], b: ['a', 'c'], best: ['a', 'b', 'c'] }
  records[1].leads = { fresh: ['b'], lonely: ['a'] }
  expect(findLeads(records, rows, [], now)).toEqual([{ handle: 'best', by: ['a', 'b', 'c'] }, { handle: 'fresh', by: ['a', 'b'] }])
  expect(freshPlaces([], 0)).toBe(2)
  expect(freshPlaces([], 4)).toBe(4)
  expect(freshPlaces([], 8)).toBe(5)
  // Accounts added by hand do not take the places of managed ones.
  expect(freshPlaces([{ handle: 'mine', following: true, by: 'manual', updated: 1 }], 4)).toBe(4)
  expect(freshPlaces(Array.from({ length: 10 }, (_, i) => ({ handle: 'n' + i, following: true, by: 'ai' as const, updated: 1 })), 0)).toBe(0)
})

it('reviews the accounts after a brief, reports it and lets the reader take changes back', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  vi.spyOn(xStore, 'enabled').mockReturnValue(true)
  const saved = vi.spyOn(xStore, 'accounts').mockResolvedValue()
  const stored = vi.spyOn(xStore, 'review').mockResolvedValue()
  vi.spyOn(xStore, 'record').mockResolvedValue()
  vi.spyOn(xStore, 'save').mockResolvedValue()
  const accounts = only(['weak', 'strong', 'dead'], ['mine'])
  const records = weeks({ weak: { posts: 3, offered: 1 }, strong: { posts: 1, offered: 1, chosen: 1, lead: 1 }, mine: { posts: 3, offered: 1 }, dead: { failed: true } }, 21, now - day / 3)
  records[0].leads = { newbie: ['strong', 'mine'], dull: ['strong', 'mine'] }
  vi.spyOn(xStore, 'open').mockResolvedValue({ slots: [], recent: [], accounts, records, reviews: [review({ weak: 20, mine: 20, strong: 80 }, now - 7 * day)] })
  const body = (handle: string, i: number) => `${handle} ${['compiler', 'database', 'keyboard', 'satellite'][i].repeat(4)} with enough words`
  const timeline = vi.spyOn(xSource, 'timeline').mockImplementation(async handle => {
    if (handle === 'dead') throw new Error('X account unavailable')
    return JSON.stringify({ handle, name: 'Name ' + handle, followers: 5000, posts: [0, 1, 2, 3].map(i => ({ id: handle + i, text: body(handle, i), at: now - (i + 1) * 3600000, likes: 5 })) })
  })
  let emit!: (event: AiEvent) => void
  vi.spyOn(ai, 'events').mockImplementation(async handler => { emit = handler; return () => {} })
  vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'plus' })
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'm', isDefault: true }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('t')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  const quality: Record<string, number> = { '@weak': 5, '@strong': 90, '@mine': 5, '@newbie': 85, '@dull': 30 }
  const start = vi.spyOn(ai, 'start').mockImplementation(async (_thread, input, _model, _effort, options) => {
    const asked = JSON.parse(input)
    const output = options?.purpose === 'accounts'
      ? { accounts: asked.accounts.map((row: { id: number; handle: string }) => ({ id: row.id, quality: quality[row.handle], reason: '理由' + row.handle.slice(1) })) }
      : { items: [{ ids: [asked.posts.findIndex((post: { author: string }) => post.author === '@strong') + 1], kind: 'tool', title: '新的编译器', overview: '作者发布了新的编译器，速度更快。', points: [], reason: '', action: '' }] }
    queueMicrotask(() => {
      emit({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { id: 'i', type: 'agentMessage', text: JSON.stringify(output) } } })
      emit({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })
    })
    return 'u'
  })
  let x!: XBriefs
  dispose = render(() => { x = createXBriefs(); return undefined as never }, document.body.appendChild(document.createElement('div')))
  await vi.waitFor(() => expect(stored).toHaveBeenCalledTimes(2))
  // The account that cannot be read goes at once, the weak one with the review. The reader's own stays, however weak.
  expect(stored.mock.calls[0][0]).toMatchObject({ scores: [], removed: [{ handle: 'dead', why: 'unreadable' }] })
  const result = stored.mock.calls[1][0]
  expect(result.removed).toMatchObject([{ handle: 'weak', why: 'score' }])
  expect(result.added).toEqual([{ handle: 'newbie', name: 'Name newbie', reason: '理由newbie', by: ['strong', 'mine'] }])
  expect(result.scores.find(row => row.handle === 'mine')!.score).toBeLessThan(35)
  expect(followed(x.accounts()).sort()).toEqual(['mine', 'newbie', 'strong'])
  expect(x.accounts().find(row => row.handle === 'newbie')).toMatchObject({ by: 'ai', trial: now + 14 * day, followers: 5000 })
  await vi.waitFor(() => expect(saved.mock.calls.flatMap(([rows]) => rows).some(row => row.handle === 'newbie')).toBe(true))
  // GPT sees public posts only, not the ratings or who was added by hand.
  const sent = start.mock.calls.find(call => call[4]?.purpose === 'accounts')![1]
  expect(Object.keys(JSON.parse(sent).accounts[0]).sort()).toEqual(['followers', 'handle', 'id', 'name', 'posts'])
  expect(timeline).toHaveBeenCalledWith('newbie')

  showAccountReview(x, vi.fn())
  const dialog = document.querySelector<HTMLDialogElement>('dialog.x-review')!
  const sections = Object.fromEntries([...dialog.querySelectorAll('h3')].map(title => [title.textContent, [...title.nextElementSibling!.querySelectorAll('a')].map(link => link.textContent)]))
  expect(sections).toEqual({ '最近 7 天新增': ['@newbie'], '最近 7 天淘汰': ['@weak', '@dead'], 你添加的账号里得分偏低的: ['@mine'], 全部账号: ['@strong', '@mine'] })
  const button = (handle: string) => [...dialog.querySelectorAll('li')].find(line => line.querySelector('a')?.textContent === handle)!.querySelector('button')!
  button('@weak').click()
  button('@newbie').click()
  expect(followed(x.accounts()).sort()).toEqual(['mine', 'strong', 'weak'])
  // Taken back by hand, it is the reader's from now on.
  expect(isManual(x.accounts(), 'weak')).toBe(true)
  dialog.close()
})
