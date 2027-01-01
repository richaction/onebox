import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Timeline } from '../src/core/xBrief'
import { advise, scoreWeek } from '../src/core/xFollowing'

const now = new Date(2026, 11, 25, 9).getTime()
const hour = 3600000
const day = 24 * hour
const line = (handle: string, posts: Partial<Timeline['posts'][number]>[], followers = 10000): Timeline => ({ handle, name: 'Name ' + handle, followers,
  posts: posts.map((post, i) => ({ id: handle + i, text: `${handle} ${['compiler', 'database', 'keyboard', 'satellite', 'telescope'][i % 5].repeat(4)} with enough words`, at: now - (i + 1) * hour, likes: 20, ...post })) })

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

it('suggests, but the reader\'s word stands', () => {
  const score = (score: number, posts = 5) => ({ handle: 'a', at: now, state: 'scored' as const, score, posts, quality: 50 })
  expect([80, 50, 20].map(value => advise({}, score(value), now))).toEqual(['keep', 'consider', 'remove'])
  expect(advise({}, score(5, 2), now)).toBe('consider')
  // Numbers alone never condemn anyone.
  expect(advise({}, { ...score(5), quality: undefined }, now)).toBe('consider')
  expect(advise({ keep: true }, score(5), now)).toBe('keep')
  // Answering others without posting is not silence.
  expect(scoreWeek({ ...line('talker', [{ at: now - 90 * day }]), active: now - day }, now)).toMatchObject({ state: 'quiet', latest: now - day })
  const quiet = (latest: number) => advise({}, { handle: 'a', at: now, state: 'quiet', latest }, now)
  expect([quiet(now - 20 * day), quiet(now - 60 * day)]).toEqual(['quiet', 'remove'])
  // Not being able to read an account is never held against it.
  expect([advise({}, undefined, now), advise({}, { handle: 'a', at: now, state: 'unreadable' }, now)]).toEqual(['unknown', 'unknown'])
})
