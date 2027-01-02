// Chooses the answers to a question worth reading, by plain arithmetic on this computer. No AI is asked.

/** An answer as its page lists it. The order of a list of them is that of Zhihu. */
export type Ranked = { text: string; votes: number; at?: string; pictures?: number }

const day = 86400000
/** What counts how much: agreement in all, the place Zhihu gave it, and agreement for its age. */
const weights = { votes: .5, place: .25, pace: .25 }

/** How much there is to read: a Chinese character counts as one, a word as two, and a picture as a few sentences. */
export function substance(answer: Ranked) {
  const han = answer.text.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = answer.text.replace(/\p{Script=Han}/gu, ' ').match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  return han + words * 2 + Math.min(2, answer.pictures ?? 0) * 40
}
/** One-liners lose most of their score, and a full paragraph loses nothing. Length beyond that earns nothing. */
const weight = (answer: Ranked) => Math.min(1, .35 + .65 * substance(answer) / 120)

const shingles = (text: string) => {
  const plain = text.slice(0, 6000).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  return new Set(Array.from({ length: Math.max(0, plain.length - 2) }, (_, i) => plain.slice(i, i + 3)))
}
/** Whether `other` says little that `chosen` does not: nearly the same text, or a part of it. */
function repeats(other: Set<string>, chosen: Set<string>) {
  // A handful of words is alike by chance.
  if (Math.min(other.size, chosen.size) < 8) return false
  let shared = 0
  for (const part of other) if (chosen.has(part)) shared++
  return shared / (other.size + chosen.size - shared) >= .5 || shared / other.size >= .8
}

/** The best answers, at most `most`, the best first. A good new one gets the last place when none is among them.
 *  Those in `shown` are being read already: they stay where they are, and the others follow. */
export function bestAnswers<T extends Ranked>(answers: readonly T[], now: number, most = 5, shown: readonly T[] = []): T[] {
  const age = (answer: Ranked) => { const at = Date.parse(answer.at ?? ''); return Number.isNaN(at) ? undefined : Math.max(0, now - at) }
  const pace = (answer: Ranked) => { const old = age(answer); return old === undefined ? undefined : Math.max(0, answer.votes) / Math.max(1, old / day) }
  // Ten times the votes are one step more, not ten.
  const scale = (values: number[]) => { const top = Math.log1p(Math.max(0, ...values)); return (value: number) => top ? Math.log1p(Math.max(0, value)) / top : 0 }
  const byVotes = scale(answers.map(answer => answer.votes))
  const byPace = scale(answers.map(answer => pace(answer) ?? 0))
  const ranked = answers.map((answer, i) => {
    const votes = byVotes(answer.votes)
    const speed = pace(answer)
    const score = weights.votes * votes + weights.place * (1 - i / Math.max(1, answers.length)) + weights.pace * (speed === undefined ? votes : byPace(speed))
    return { answer, score: score * weight(answer), parts: shingles(answer.text) }
  }).sort((a, b) => b.score - a.score)

  const chosen = shown.flatMap(answer => ranked.find(item => item.answer === answer) ?? [])
  for (const item of ranked) {
    if (chosen.length >= most) break
    if (chosen.includes(item)) continue
    // Below the first few, an answer hardly anyone agreed with is not worth the place.
    if (chosen.length >= 3 && item.answer.votes < 10) continue
    if (!chosen.some(other => repeats(item.parts, other.parts))) chosen.push(item)
  }

  // New for this question: of the past week, and of the latest quarter of the time it has been answered.
  const oldest = Math.max(0, ...answers.map(answer => age(answer) ?? 0))
  const fresh = (answer: Ranked) => { const old = age(answer); return old !== undefined && old <= Math.min(7 * day, oldest / 4) }
  if (most > 1 && !chosen.some(item => fresh(item.answer))) {
    const kept = chosen.slice(0, most - 1)
    const found = ranked.find(item => fresh(item.answer) && item.answer.votes >= 10 && substance(item.answer) >= 100
      && !kept.some(other => repeats(item.parts, other.parts)))
    if (found) return [...kept, found].map(item => item.answer)
  }
  return chosen.map(item => item.answer)
}
