import { createSignal, flush, onCleanup } from 'solid-js'
import { allStories, digestKey, headlineKey, featured, newsSlot, type Analysis, type Edition, type Reply, type Story } from '../core/dailyNews'
import { t } from '../i18n'
import { invoke } from './invoke'
import { sources, type Source } from './siteSearch'

type Status = 'idle' | 'working' | 'login' | 'blocked' | 'failed'

const maximumReplies = 5
// Far longer than most answers. The rest is one click away on Zhihu.
const replyLength = 4000
const version = 4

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

async function readPage(url: string, signal: AbortSignal, least = pause()): Promise<Source[]> {
  const wait = Math.min(least, lastVisit() + least - Date.now())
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

/** The answers to one question, or for a trending search the question it is about. */
async function collect(story: Story, signal: AbortSignal): Promise<{ title: string; answers: Source[] }> {
  const rows = story.listings.filter(row => row.feed === 'zhihu')
  if (!rows.length) {
    const search = story.listings.find(row => row.feed === 'zhihu_search')
    if (!search) return { title: '', answers: [] }
    const results = await readPage(search.url, signal)
    const question = questionFor(search.title, results)
    const answers = question ? await readPage(question, signal).catch(() => []) : []
    // Search cards hold only an opening excerpt, so prefer the full answers.
    return answers.length ? { title: byline(answers[0]).question, answers } : { title: search.title, answers: results }
  }
  const found = new Map<string, Source>()
  for (const url of [...new Set(rows.map(row => row.url.split(/[?#]/)[0]))].slice(0, 2)) {
    for (const item of await readPage(url, signal)) found.set(item.href, item)
  }
  return { title: rows[0].title, answers: [...found.values()] }
}

// A page names each answer "question · author".
function byline(item: Source) {
  const cut = item.title.lastIndexOf(' · ')
  return cut < 0 ? { question: item.title, author: '' } : { question: item.title.slice(0, cut), author: item.title.slice(cut + 3).replace(/\u200b/g, '').trim() }
}

/** The answers most people agreed with, in their authors' own words. Nothing is rewritten. */
export function topReplies(answers: Source[], most = maximumReplies): Reply[] {
  const votes = (item: Source) => item.metrics?.votes ?? 0
  return answers.filter(item => item.excerpt.length >= 4).sort((a, b) => votes(b) - votes(a))
    // Below the first few, an answer hardly anyone agreed with is not worth the place.
    .filter((item, i) => i < 3 || votes(item) >= 10).slice(0, most)
    .map(item => {
      const text = item.excerpt.replace(/\u200b/g, '').replace(/[^\S\n]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      return { author: byline(item).author, text: text.length > replyLength ? text.slice(0, replyLength) + '…' : text, url: item.href,
        ...(votes(item) && { votes: votes(item) }) }
    })
}

/** The top answers to a question that the reader has just opened, as comments below it. */
export async function questionAnswers(url: string) {
  // One page for one click. Only quick clicks one after the other wait a little.
  const answers = await readPage(url.replace(/\/$/, ''), new AbortController().signal, Math.min(pause(), 3000))
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const rows = topReplies(answers, 10).map((reply, i) => ({ number: i + 1, name: reply.author || t('Zhihu user'), url: reply.url, likes: reply.votes ?? 0,
    at: answers.find(item => item.href === reply.url)?.publishedAt ?? '',
    html: reply.text.split(/\n+/).map(line => `<p>${escape(line)}</p>`).join('') }))
  return { total: rows.length, rows }
}

export function createNewsAnalysis(latest: () => Edition | undefined, save: (edition: Edition) => void) {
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

  /** Whether answers for the shown topics are still to come. Only signing in or a check at Zhihu needs the reader. */
  function pending(edition: Edition) {
    return status() !== 'login' && status() !== 'blocked' && featured(edition).some(story => readable(story) && outdated(story))
  }

  /** Whether a topic is about to get its answers. */
  function expected(story: Story) {
    failures()
    return status() === 'working' && readable(story) && outdated(story) && !failed.has(key(story))
  }

  /** How far the latest brief is, while its answers are being read. */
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
    if (!queue(edition).length) {
      if (retry) setStatus('idle')
      return
    }
    const task = new AbortController()
    controller = task
    setStatus('working')
    let misses = 0
    let stop: Status | undefined
    try {
      while (!stop && !task.signal.aborted) {
        flush()
        const current = latest()
        if (current?.slot !== edition.slot || newsSlot(Date.now()) !== edition.slot) break
        const story = queue(current)[0]
        if (!story) break
        const id = key(story)
        let analysis: Analysis | null | undefined
        try {
          const { title, answers } = await collect(story, task.signal)
          const replies = topReplies(answers)
          // null: nobody has answered yet, so the next topic takes the place.
          analysis = replies.length ? { version, title, overview: '', points: [], views: [], answers: answers.length, replies } : null
          misses = 0
        } catch (error) {
          if (error instanceof Error && error.message === 'site-login') stop = 'login'
          else if (error instanceof Error && error.message === 'site-blocked') stop = 'blocked'
          // Do not keep opening pages when the site or the connection refuses them.
          else if (++misses >= 3) stop = 'failed'
        }
        if (task.signal.aborted) return
        setAsked(ids => ids.filter(value => value !== id))
        if (analysis === undefined) {
          failed.add(id)
          setFailures(count => count + 1)
          continue
        }
        flush()
        const now = latest()
        if (now?.slot !== edition.slot) break
        // Ranks may have changed meanwhile. Follow the topic, not its position.
        const apply = (item: Story) => item.listings.some(row => headlineKey(row) === id) || digestKey(item) === digestKey(story)
          ? { ...item, analysis } : item
        save({ ...now, stories: now.stories.map(apply), extra: now.extra?.map(apply) })
      }
      if (!task.signal.aborted) setStatus(stop ?? (failed.size ? 'failed' : 'idle'))
    } catch {
      if (!task.signal.aborted) setStatus('failed')
    } finally {
      if (controller === task) { controller = undefined; setAsked([]) }
    }
  }

  onCleanup(() => {
    disposed = true
    controller?.abort()
  })
  return { status, start, pending, expected, progress, manual: () => asked().length > 0, waiting: (story: Story) => asked().includes(key(story)), retry: () => void start(true),
    request(story: Story) {
      if (latest()?.slot !== newsSlot(Date.now())) return
      const current = allStories(latest()).find(item => item.listings.some(row => headlineKey(row) === key(story)))
      if (!current || !readable(current) || (current.analysis && !outdated(current))) return
      story = current
      setAsked(ids => [...ids, key(story)])
      flush()
      failed.delete(key(story))
      void start(true)
    } }
}
