import { Channel } from '@tauri-apps/api/core'
import { createSignal, flush, onCleanup } from 'solid-js'
import { allStories, digestKey, headlineKey, featured, newsSlot, type Analysis, type Edition, type Reply, type Story } from '../core/dailyNews'
import { bestAnswers } from '../core/answerRanking'
import { invoke } from './invoke'
import { sources, type Source } from './siteSearch'

type Status = 'idle' | 'working' | 'blocked' | 'failed'

const maximumReplies = 5
/** How many are shown from those a page opens with. The rest are chosen once there is more to choose from. */
const earlyReplies = 3
// Far longer than most answers. The rest is one click away on Zhihu.
const replyLength = 4000
const version = 4

// The daily news reads Zhihu without an account, as any visitor sees it. Keep well below what a person would open.
export const pace = { pause: 15000, opened: 3000 }
/** `early` gets what the page opened with, while more answers are still being collected. Only with a `session`. */
export const topicPages = { read: (url: string, session = false, early?: (raw: string) => void) => {
  const channel = new Channel<string>()
  channel.onmessage = raw => early?.(raw)
  return invoke<string | null>('zhihu_topic', { url, session, early: channel })
} }

// Kept across restarts and reloads, which would otherwise each begin with a visit of their own.
const visitKey = 'onebox.daily-news.zhihu-visit'
function lastVisit() { try { return Number(localStorage.getItem(visitKey)) || 0 } catch { return 0 } }
function visited() { try { localStorage.setItem(visitKey, String(Date.now())) } catch { /* Session only. */ } }
// Once Zhihu has asked for a check, the rest of the session goes at half the speed.
let caution = 1
const pause = () => pace.pause * caution

type Page = { items: (Source & { html?: string; avatar?: string })[]; detail?: { html: string; text: string } }
async function visitPage(url: string, signal: AbortSignal, gap = pause(), session = false, early?: (page: Page) => void): Promise<Page> {
  const wait = Math.min(gap, lastVisit() + gap - Date.now())
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
  signal.throwIfAborted()
  visited()
  const raw = await (early ? topicPages.read(url, session, raw => {
    const page = JSON.parse(raw)
    if (page?.status === 'ready' && Array.isArray(page.items)) early(page)
  }) : topicPages.read(url, session)).finally(visited)
  const page = raw ? JSON.parse(raw) : undefined
  if (page?.status === 'empty') return { items: [], detail: page.detail }
  if (session && page?.status === 'login') throw new Error('site-login:zhihu')
  if (session && page?.status === 'blocked') throw new Error('site-verify')
  // Zhihu turns visitors away for a while. More requests would not help.
  if (page?.status === 'blocked' || page?.status === 'login') {
    caution = 2
    throw new Error('site-blocked')
  }
  if (page?.status !== 'ready' || !Array.isArray(page.items)) throw new Error('Topic page unavailable')
  return page
}
const readPage = async (url: string, signal: AbortSignal) => sources('zhihu', (await visitPage(url, signal)).items)

/** Nothing but search terms. Without a question there is no page of answers to read. */
const searched = (story: Story) => story.listings.every(row => row.feed === 'zhihu_search')

async function collect(story: Story, signal: AbortSignal): Promise<{ title: string; answers: Source[] }> {
  const rows = story.listings.filter(row => row.feed === 'zhihu')
  if (!rows.length) return { title: '', answers: [] }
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
export function topReplies(answers: Source[]): Reply[] {
  const votes = (item: Source) => item.metrics?.votes ?? 0
  return answers.filter(item => item.excerpt.length >= 4).sort((a, b) => votes(b) - votes(a))
    // Below the first few, an answer hardly anyone agreed with is not worth the place.
    .filter((item, i) => i < 3 || votes(item) >= 10).slice(0, maximumReplies).map(replyOf)
}
function replyOf(item: Source): Reply {
  const text = item.excerpt.replace(/\u200b/g, '').replace(/[^\S\n]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const votes = item.metrics?.votes
  return { author: byline(item).author, text: text.length > replyLength ? text.slice(0, replyLength) + '…' : text, url: item.href, ...(votes && { votes }) }
}

export type Question = { detail?: Page['detail']; replies: Reply[] }
/**
 * One question the reader opened, read with their own sign-in: its description as it is laid out, and its best answers.
 * Zhihu turns visitors away, and would show them three answers at most. Fails with `site-login:zhihu` or `site-verify`
 * when the reader has to do something first. Visits stay a few seconds apart, so that Zhihu has no reason to ask.
 * `early` gets the description and the first answers as soon as the page is there. They come first in the result, too.
 */
export async function readQuestion(url: string, early?: (question: Question) => void): Promise<Question> {
  let shown: string[] = []
  const page = await visitPage(url.split(/[?#]/)[0], new AbortController().signal, pace.opened, true, early && (page => {
    const first = repliesOf(page, earlyReplies)
    shown = first.map(reply => reply.url)
    early({ detail: page.detail, replies: first })
  }))
  return { detail: page.detail, replies: repliesOf(page, maximumReplies, shown) }
}
function repliesOf({ items }: Page, most: number, shown: readonly string[] = []): Reply[] {
  const laidOut = new Map(items.map(item => [item.href, item]))
  const answers = sources('zhihu', items).filter(item => item.excerpt.length >= 4)
    .map(item => ({ item, text: item.excerpt, votes: item.metrics?.votes ?? 0, at: item.publishedAt, pictures: Math.max(item.media?.length ?? 0, (laidOut.get(item.href)?.html?.match(/<figure/g) ?? []).length) }))
  const kept = shown.flatMap(url => answers.find(answer => answer.item.href === url) ?? [])
  return bestAnswers(answers, Date.now(), most, kept).map(({ item }) => replyOf(item)).map(reply => {
    const { html, avatar, publishedAt } = laidOut.get(reply.url) ?? {}
    return { ...reply, ...(html && { html }), ...(avatar && /^https:\/\/[\w-]+\.zhimg\.com\//.test(avatar) && { avatar }), ...(publishedAt && !Number.isNaN(Date.parse(publishedAt)) && { at: publishedAt }) }
  })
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

  /** Whether answers for the shown topics are still to come. */
  function pending(edition: Edition) {
    return featured(edition).some(story => readable(story) && outdated(story))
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
        const waiting = queue(current)
        // Those without a question need no visit. They make place for the next ones at once.
        const story = waiting.find(searched) ?? waiting[0]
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
          if (error instanceof Error && error.message === 'site-blocked') stop = 'blocked'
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
