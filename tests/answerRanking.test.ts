import { expect, it } from 'vitest'
import { bestAnswers, substance, type Ranked } from '../src/core/answerRanking'

const now = Date.parse('2027-01-01T12:00:00Z')
const ago = (days: number) => new Date(now - days * 86400000).toISOString()
/** A text of its own for every name, long enough to count in full. */
const text = (name: string, length = 200) => Array.from({ length }, (_, i) => String.fromCharCode(0x4e00 + (name.charCodeAt(0) * 997 + i * (name.charCodeAt(0) % 89 + 7)) % 20000)).join('')
const answer = (name: string, votes: number, days?: number, more: Partial<Ranked> = {}) => ({ name, votes, text: text(name), ...(days !== undefined && { at: ago(days) }), ...more })
const names = (list: { name: string }[]) => list.map(item => item.name).join('')

it('weighs votes, the order of Zhihu and the age together', () => {
  // Everything else alike, each of the three decides.
  expect(names(bestAnswers([answer('a', 100, 50), answer('b', 5000, 50)], now))).toBe('ba')
  expect(names(bestAnswers([answer('a', 500, 50), answer('b', 500, 50)], now))).toBe('ab')
  expect(names(bestAnswers([answer('a', 500, 400), answer('b', 480, 2)], now))).toBe('ba')
  // A few votes more do not outweigh a far better place.
  const list = [answer('a', 900, 50), ...'bcdefgh'.split('').map(name => answer(name, 50, 50)), answer('i', 1000, 50)]
  expect(names(bestAnswers(list, now)).slice(0, 2)).toBe('ai')
  // Without dates the other two are enough.
  expect(names(bestAnswers([answer('a', 100), answer('b', 5000)], now))).toBe('ba')
  expect(bestAnswers([], now)).toEqual([])
})

it('leaves the answers that are shown already in front', () => {
  const list = [answer('a', 10, 50), answer('b', 900, 50), answer('c', 5000, 50)]
  expect(names(bestAnswers(list, now, 5, [list[0]]))).toBe('acb')
  // The others still have to say something else.
  expect(names(bestAnswers([...list, answer('d', 9000, 50, { text: text('a') })], now, 5, [list[0]]))).toBe('acb')
})

it('lowers very short answers, but not those that show pictures', () => {
  const short = answer('a', 3000, 50, { text: '谢邀，不会。' })
  expect(names(bestAnswers([short, answer('b', 800, 50)], now))).toBe('ba')
  expect(substance({ ...short, pictures: 3 })).toBeGreaterThan(80)
  // Length alone earns nothing.
  expect(names(bestAnswers([answer('a', 800, 50), answer('b', 800, 50, { text: text('b', 9000) })], now))).toBe('ab')
})

it('skips answers that say the same', () => {
  const copied = text('a') + text('z', 20)
  const part = text('a').slice(0, 90)
  const list = [answer('a', 5000, 50), answer('b', 4000, 50, { text: copied }), answer('c', 3000, 50, { text: part }), answer('d', 100, 50)]
  expect(names(bestAnswers(list, now))).toBe('ad')
})

it('keeps the last place for a good new answer', () => {
  const old = 'abcdef'.split('').map((name, i) => answer(name, 9000 - i * 100, 300))
  expect(names(bestAnswers([...old, answer('n', 15, 3)], now))).toBe('abcdn')
  // Neither one that nobody liked, nor a one-liner, nor a copy.
  for (const poor of [answer('n', 2, 3), answer('n', 15, 3, { text: '顶' }), answer('n', 15, 3, { text: text('a') })]) expect(names(bestAnswers([...old, poor], now))).toBe('abcde')
  // On a question of today, new means of the past hours.
  const today = 'abcdef'.split('').map((name, i) => answer(name, 9000 - i * 100, 1))
  expect(names(bestAnswers([...today, answer('m', 15, .8), answer('n', 15, .1)], now))).toBe('abcdn')
  // With room left, nobody has to go.
  expect(names(bestAnswers([answer('a', 900, 300), answer('b', 800, 300), answer('c', 700, 300), answer('n', 12, 1)], now))).toHaveLength(4)
})
