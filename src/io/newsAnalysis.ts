import { createSignal, flush, onCleanup } from 'solid-js'
import { allStories, digestKey, headlineKey, featured, newsSlot, storyTitle, topicSummary, type Analysis, type Edition, type Story } from '../core/dailyNews'
import type { AiModel } from './ai'
import type { AiSession } from './aiSession'
import { invoke } from './invoke'
import { sources, type Source } from './siteSearch'
import { preferredModel, structuredTurn } from './structuredTurn'

type Status = 'idle' | 'working' | 'login' | 'blocked' | 'failed'
type Output = { title: string; overview: string; points: string[]; views: { stance: string; detail: string; quote: string; ids: number[] }[]; open: string }

const maximumAnswers = 20
const maximumViews = 10
// The native bridge accepts about 40,000 Chinese characters per turn.
const inputBudget = 32000
const parallelTurns = 3
const version = 3

// These are pages on the reader's own account. Keep well below what a person would open.
export const pace = { pause: 15000 }
export const topicPages = { read: (url: string) => invoke<string | null>('zhihu_topic', { url }) }

// Kept across restarts and reloads, which would otherwise each begin with a visit of their own.
const visitKey = 'onebox.daily-news.zhihu-visit'
function lastVisit() { try { return Number(localStorage.getItem(visitKey)) || 0 } catch { return 0 } }
function visited() { try { localStorage.setItem(visitKey, String(Date.now())) } catch { /* Session only. */ } }
// Once Zhihu has asked for a check, the rest of the session goes at half the speed.
let caution = 1
const pause = () => pace.pause * caution

async function readPage(url: string, signal: AbortSignal): Promise<Source[]> {
  const wait = Math.min(pause(), lastVisit() + pause() - Date.now())
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
  signal.throwIfAborted()
  visited()
  const raw = await topicPages.read(url).finally(visited)
  const page = raw ? JSON.parse(raw) : undefined
  if (page?.status === 'login') throw new Error('site-login')
  if (page?.status === 'empty') return []
  // Zhihu wants a person to confirm the visit. More requests would not help.
  if (page?.status === 'blocked') {
    caution = 2
    throw new Error('site-blocked')
  }
  if (page?.status !== 'ready' || !Array.isArray(page.items)) throw new Error('Topic page unavailable')
  return sources('zhihu', page.items)
}

const pairs = (text: string) => {
  const value = text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  return new Set(Array.from({ length: Math.max(0, value.length - 1) }, (_, i) => value.slice(i, i + 2)))
}

// A trending search has no answers of its own. Find the question it is about.
function questionFor(term: string, results: Source[]) {
  const wanted = pairs(term)
  let best: { id: string; score: number } | undefined
  for (const item of results.slice(0, 12)) {
    const id = /\/question\/(\d+)/.exec(item.href)?.[1]
    if (!id) continue
    const title = pairs(item.title)
    const score = [...wanted].filter(pair => title.has(pair)).length / Math.max(1, wanted.size)
    if (score >= 0.4 && (!best || score > best.score)) best = { id, score }
  }
  return best && 'https://www.zhihu.com/question/' + best.id
}

async function collect(story: Story, signal: AbortSignal) {
  const questions = [...new Set(story.listings.filter(row => row.feed === 'zhihu').map(row => row.url.split(/[?#]/)[0]))].slice(0, 2)
  const found = new Map<string, Source>()
  const add = (items: Source[]) => { for (const item of items) if (!found.has(item.href)) found.set(item.href, item) }
  if (!questions.length) {
    const search = story.listings.find(row => row.feed === 'zhihu_search')
    if (!search) return []
    const results = await readPage(search.url, signal)
    const question = questionFor(search.title, results)
    // Search cards hold only an opening excerpt, so prefer the full answers.
    if (question) add(await readPage(question, signal).catch(() => []))
    add(results)
  }
  for (const question of questions) add(await readPage(question, signal))
  return [...found.values()].filter(item => item.excerpt.length >= 20)
    .sort((a, b) => (b.metrics?.votes ?? 0) - (a.metrics?.votes ?? 0)).slice(0, maximumAnswers)
}

const clean = (value: unknown, limit: number) => typeof value === 'string'
  ? value.replace(/https?:\/\/\S+|[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, limit) : ''
// Quotes are shown as someone's words, so they must appear in a cited answer.
const letters = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '')
const chinese = (text: string) => /\p{Script=Han}/u.test(text)

async function analyze(story: Story, answers: Source[], model: AiModel, signal: AbortSignal): Promise<Analysis | null> {
  const answerLength = Math.min(1800, Math.floor(inputBudget / answers.length))
  // Only public posts are sent. Author names are not needed to compare opinions.
  const output = await structuredTurn<Output>('topic', JSON.stringify({
    titles: [...new Set([storyTitle(story, story.listings[0]), ...story.listings.map(row => row.title)])],
    description: topicSummary(story, story.listings[0]) ?? '',
    previous: story.trend?.before,
    answers: answers.map((item, id) => ({ id: id + 1, votes: item.metrics?.votes, question: item.title.slice(0, 120), text: item.excerpt.slice(0, answerLength) })),
  }), model, signal)
  const title = clean(output?.title, 60)
  const overview = clean(output?.overview, 700)
  if (!title && !overview) return null
  if (!chinese(title) || !chinese(overview) || overview.length < 20 || !Array.isArray(output.points) || !Array.isArray(output.views)) throw new Error('Invalid analysis')
  const views = output.views.slice(0, maximumViews).flatMap(view => {
    const stance = clean(view?.stance, 40)
    const detail = clean(view?.detail, 320)
    // An opinion that no answer supports is not reported.
    const cited = [...new Set(Array.isArray(view?.ids) ? view.ids : [])].flatMap(id => answers[id - 1] ?? []).slice(0, 3)
    if (!stance || !detail || !cited.length) return []
    const quote = clean(view.quote, 120).replace(/^[“"「]+|[”"」]+$/g, '')
    const words = letters(quote)
    const origin = words.length >= 6 ? cited.find(item => letters(item.excerpt).includes(words)) : undefined
    return [{ stance, detail, sources: cited.map(item => item.href), ...(origin && { quote: { text: quote, url: origin.href, ...(origin.metrics?.votes && { votes: origin.metrics.votes }) } }) }]
  })
  return { version, title, overview, points: output.points.map(point => clean(point, 180)).filter(Boolean).slice(0, 5), views,
    open: clean(output.open, 200), answers: answers.length }
}

export function createNewsAnalysis(latest: () => Edition | undefined, save: (edition: Edition) => void, session: AiSession) {
  const [status, setStatus] = createSignal<Status>('idle')
  // Topics the reader asked for by hand. Scheduled work stays silent.
  const [asked, setAsked] = createSignal<readonly string[]>([])
  let controller: AbortController | undefined
  let slot = 0
  let disposed = false
  const failed = new Set<string>()
  // Counts changes of the set, for what the interface shows of it.
  const [failures, setFailures] = createSignal(0)
  const key = (story: Story) => headlineKey(story.listings[0])

  const readable = (story: Story) => story.listings.some(row => row.feed !== 'x')
  const outdated = ({ analysis }: Story) => analysis === undefined || (analysis !== null && (analysis.version ?? 1) < version)

  /** Whether summaries of the shown topics are still to come. Only signing in or a check at Zhihu needs the reader;
   *  an account that does not answer for a while is no reason to call a brief finished. */
  function pending(edition: Edition) {
    return session.state() !== 'signedOut' && status() !== 'login' && status() !== 'blocked' && featured(edition).some(story => readable(story) && outdated(story))
  }

  /** Whether a topic is about to get its summary, or a newer one. */
  function expected(story: Story) {
    failures()
    return status() === 'working' && readable(story) && outdated(story) && !failed.has(key(story))
  }

  /** How far the summaries of the latest brief are, while they are being written. */
  function progress() {
    const edition = latest()
    if (status() !== 'working' || !edition) return
    const topics = featured(edition).filter(readable)
    const left = topics.filter(expected).length
    return left ? { done: topics.length - left, total: topics.length, minutes: Math.max(1, Math.round(left * pause() * 1.3 / 60000)), seconds: pause() / 1000 } : undefined
  }

  function queue(edition: Edition) {
    const wanted = allStories(edition).filter(story => asked().includes(key(story)) && (!story.analysis || outdated(story)))
    const leading = featured(edition).filter(outdated)
    return [...new Set([...wanted, ...leading])].filter(story => readable(story) && !failed.has(key(story)))
  }

  async function start(retry = false) {
    const edition = latest()
    if (disposed || !edition || newsSlot(Date.now()) !== edition.slot) return
    if (slot !== edition.slot) {
      controller?.abort()
      controller = undefined
      slot = edition.slot
      setAsked([])
      failed.clear()
      setStatus('idle')
    }
    if (controller || (!retry && status() !== 'idle')) return
    if (retry) {
      failed.clear()
      setFailures(count => count + 1)
    }
    // Merged topics should be read once, not once per headline.
    if (!asked().length && edition.stories.length > 1 && edition.matched !== edition.fetched) {
      // The reader has done their part. The topics are merged first, and then the summaries begin.
      if (retry) setStatus('idle')
      void session.check()
      return
    }
    if (!queue(edition).length) {
      if (retry) setStatus('idle')
      return
    }
    const task = new AbortController()
    controller = task
    setStatus('working')
    let misses = 0
    let stop: Status | undefined
    const turns = new Set<Promise<void>>()
    const active = new Set<string>()
    try {
      if (!await session.check() || task.signal.aborted) return setStatus('idle')
      const model = await preferredModel()
      while (!stop && !task.signal.aborted) {
        flush()
        const current = latest()
        if (current?.slot !== edition.slot || newsSlot(Date.now()) !== edition.slot) break
        const waiting = queue(current).filter(story => !active.has(key(story)))
        const story = waiting[0]
        if (!story) {
          if (!turns.size) break
          await Promise.race(turns)
          continue
        }
        const id = key(story)
        active.add(id)
        const finish = (analysis?: Analysis | null) => {
          active.delete(id)
          if (task.signal.aborted) return
          setAsked(ids => ids.filter(value => value !== id))
          if (analysis === undefined) {
            failed.add(id)
            setFailures(count => count + 1)
            return
          }
          flush()
          const now = latest()
          if (now?.slot !== edition.slot) return
          // Ranks may have changed while GPT was reading. Follow the topic, not its position.
          const apply = (item: Story) => item.listings.some(row => headlineKey(row) === id) || digestKey(item) === digestKey(story)
            ? { ...item, analysis } : item
          save({ ...now, stories: now.stories.map(apply), extra: now.extra?.map(apply) })
        }
        let answers: Source[]
        try {
          answers = await collect(story, task.signal)
          misses = 0
        } catch (error) {
          if (error instanceof Error && error.message === 'site-login') stop = 'login'
          else if (error instanceof Error && error.message === 'site-blocked') stop = 'blocked'
          // Do not keep opening pages when the site or the connection refuses them.
          else if (++misses >= 3) stop = 'failed'
          finish()
          continue
        }
        if (task.signal.aborted) return
        if (!answers.length) { finish(null); continue }
        const signal = AbortSignal.any([task.signal, AbortSignal.timeout(150000)])
        const turn: Promise<void> = analyze(story, answers, model, signal).catch(session.report).then(finish).finally(() => turns.delete(turn))
        turns.add(turn)
        if (turns.size >= parallelTurns) await Promise.race(turns)
      }
      await Promise.all(turns)
      if (!task.signal.aborted) setStatus(stop ?? (failed.size ? 'failed' : 'idle'))
    } catch (error) {
      if (!task.signal.aborted) session.report(error)
      if (!task.signal.aborted) setStatus('failed')
    } finally {
      if (controller === task) { controller = undefined; setAsked([]) }
    }
  }

  session.onPause(() => {
    controller?.abort()
    controller = undefined
    setAsked([])
    setStatus('idle')
  })
  onCleanup(() => {
    disposed = true
    controller?.abort()
  })
  return { status, start, pending, expected, progress, manual: () => asked().length > 0, waiting: (story: Story) => asked().includes(key(story)), retry: () => void start(true),
    request(story: Story) {
      if (session.state() !== 'ready' || latest()?.slot !== newsSlot(Date.now())) return
      const current = allStories(latest()).find(item => item.listings.some(row => headlineKey(row) === key(story)))
      if (!current || !readable(current) || (current.analysis && !outdated(current))) return
      story = current
      setAsked(ids => [...ids, key(story)])
      flush()
      failed.delete(key(story))
      void start(true)
    } }
}
