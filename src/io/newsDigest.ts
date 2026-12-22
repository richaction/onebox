import { createSignal, flush, onCleanup, onSettled } from 'solid-js'
import { allStories, digestKey, headlineKey, needsTranslation, newsSlot, ongoingStories, regroup, storyTitle, topicSummary, validDigest, type Digest, type Edition, type Story } from '../core/dailyNews'
import { ai, type AiModel } from './ai'
import { preferredModel, structuredTurn } from './structuredTurn'

type Status = 'idle' | 'working' | 'signedOut' | 'signingIn' | 'failed'
type Output = { stories: (Digest & { id: number; translation?: string })[] }
type Result = { digest?: Digest | null; translation?: string }
const batchSize = 12

async function summarize(batch: Story[], fetched: number, model: AiModel, signal: AbortSignal) {
  // Never send the user's Research queries, saved excerpts, local files or account data.
  const stories = batch.map((story, id) => ({
    id, listings: story.listings.map(({ feed, title, summary, url, published, earlier }) =>
      ({ feed, title, summary, url, at: new Date(published ?? earlier ?? fetched).toISOString() })),
  }))
  const output = await structuredTurn<Output>('briefing', JSON.stringify({ stories }), model, signal)
  if (!Array.isArray(output?.stories)) throw new Error('Invalid briefing')
  const results = new Map<string, Result>()
  for (const [id, story] of batch.entries()) {
    const matches = output.stories.filter(item => item?.id === id)
    if (matches.length !== 1) continue
    const { title, summary, source, translation } = matches[0]
    const result: Result = {}
    if (title === '' && summary === '' && source === '') result.digest = null
    else if (typeof source === 'string') {
      const digest = { title, summary, source: source.split(/[?#]/)[0] }
      if (validDigest(digest, story)) result.digest = digest
    }
    if (typeof translation === 'string' && needsTranslation(story)) {
      const text = translation.replace(/https?:\/\/\S+/g, '').trim().slice(0, 2000)
      result.translation = /\p{Script=Han}/u.test(text) ? text : ''
    }
    if (result.digest !== undefined || result.translation !== undefined) results.set(digestKey(story), result)
  }
  return results
}

// Titles in two languages, or two phrasings of a question, share too few
// characters to compare. Send only public headlines and their summaries.
async function findLinks(stories: Story[], model: AiModel, signal: AbortSignal) {
  const input = stories.map((story, id) => ({ id,
    titles: [...new Set([storyTitle(story, story.listings[0]), ...story.listings.map(row => row.title)])].map(text => text.slice(0, 120)),
    summary: topicSummary(story, story.listings[0])?.slice(0, 120) ?? '' }))
  const output = await structuredTurn<{ groups: { ids: number[] }[] }>('match', JSON.stringify({ stories: input }), model, signal)
  if (!Array.isArray(output?.groups)) throw new Error('Invalid matches')
  const used = new Set<number>()
  const links: string[][] = []
  for (const group of output.groups) {
    const ids = [...new Set(Array.isArray(group?.ids) ? group.ids : [])].filter(id => stories[id] && !used.has(id))
    // One event rarely has more headlines than this. A larger group is a theme.
    if (ids.length < 2 || ids.length > 8) continue
    for (const id of ids) used.add(id)
    links.push(ids.flatMap(id => stories[id].listings.map(headlineKey)))
  }
  return links
}

export function createNewsDigest(latest: () => Edition | undefined, save: (edition: Edition) => void,
  replace: (edition: Edition) => void, history: () => Edition[]) {
  const [status, setStatus] = createSignal<Status>('idle')
  let controller: AbortController | undefined
  let slot = 0
  let disposed = false
  let loginId: string | undefined
  let unsubscribe: (() => void) | undefined

  async function start(retry = false) {
    const edition = latest()
    if (disposed || !edition || newsSlot(Date.now()) !== edition.slot) return
    if (slot !== edition.slot) {
      controller?.abort()
      controller = undefined
      slot = edition.slot
      setStatus('idle')
    }
    if (controller || (!retry && status() !== 'idle')) return
    const pending = allStories(edition).filter(s => (s.digest === undefined && !s.quote) || needsTranslation(s))
    // Keep the first batches of original posts independent of slower question lookups.
    const hasPost = (story: Story) => story.listings.some(row => row.feed === 'x')
    pending.sort((a, b) => Number(hasPost(b)) - Number(hasPost(a)))
    const unmatched = () => { const now = latest(); return !!now && now.stories.length > 1 && now.matched !== now.fetched }
    if (!pending.length && !unmatched()) return
    const task = new AbortController()
    controller = task
    setStatus('working')
    try {
      const account = await ai.account()
      if (task.signal.aborted) return
      if (!account) return setStatus('signedOut')
      const model = await preferredModel()
      let incomplete = false
      let consecutiveFailures = 0
      let tried = false
      const match = async () => {
        // Read the titles that the last batch just saved.
        flush()
        const before = latest()
        if (tried || !before || !unmatched()) return
        tried = true
        const signal = AbortSignal.any([task.signal, AbortSignal.timeout(150000)])
        const links = await findLinks([...before.stories, ...ongoingStories(before)], model, signal).catch(() => undefined)
        const current = latest()
        if (task.signal.aborted || current?.slot !== edition.slot) return
        if (!links) { incomplete = true; return }
        // The links still hold after a refresh, but its new headlines need another look.
        const next = links.length ? regroup(current, history(), links) : current
        replace({ ...next, matched: before.fetched })
      }
      for (let i = 0; i < pending.length; i += batchSize) {
        if (task.signal.aborted || newsSlot(Date.now()) !== edition.slot) return
        const batch = pending.slice(i, i + batchSize)
        // Posts now have Chinese titles, and questions already had them.
        if (!batch.some(hasPost)) await match()
        if (task.signal.aborted) return
        const signal = AbortSignal.any([task.signal, AbortSignal.timeout(150000)])
        // One bad batch should not prevent later stories from getting summaries.
        // Stop on repeated failures so an outage does not consume the entire queue.
        const results = await summarize(batch, edition.fetched, model, signal).catch(() => undefined)
        const current = latest()
        if (task.signal.aborted || current?.slot !== edition.slot) return
        if (!results?.size) {
          incomplete = true
          if (++consecutiveFailures >= 2) break
          continue
        }
        consecutiveFailures = 0
        // A refresh or user search can complete while GPT is working.
        const apply = (story: Story) => {
          const result = results.get(digestKey(story))
          if (!result) return story
          const digest = story.quote ? story.digest : story.digest ?? result.digest
          const translation = story.translation ?? result.translation
          return digest === story.digest && translation === story.translation ? story
            : { ...story, digest, ...(translation !== undefined && { translation }) }
        }
        if (batch.some(story => {
          const next = apply(story)
          return (next.digest === undefined && !next.quote) || needsTranslation(next)
        })) incomplete = true
        save({ ...current, stories: current.stories.map(apply), extra: current.extra?.map(apply) })
      }
      if (consecutiveFailures < 2) await match()
      if (task.signal.aborted) return
      setStatus(incomplete ? 'failed' : 'idle')
    } catch {
      if (!task.signal.aborted) setStatus('failed')
    } finally {
      if (controller === task) controller = undefined
    }
  }

  async function signIn() {
    if (status() === 'signingIn') return
    setStatus('signingIn')
    try {
      const id = await ai.login()
      if (disposed) void ai.cancelLogin(id).catch(() => {})
      else if (status() === 'signingIn') loginId = id
    } catch { if (!disposed) setStatus('signedOut') }
  }
  onSettled(() => {
    void ai.events(event => {
      if (disposed) return
      if (event.method === 'account/login/completed' && (!loginId || event.params.loginId === loginId)) {
        loginId = undefined
        if (event.params.success) void start(true)
        else if (status() === 'signingIn') setStatus('signedOut')
      } else if (event.method === 'account/updated' && status() === 'signedOut') {
        void start(true)
      }
    }).then(off => { if (disposed) off(); else unsubscribe = off }).catch(() => {})
  })
  onCleanup(() => {
    disposed = true
    controller?.abort()
    unsubscribe?.()
    if (loginId) void ai.cancelLogin(loginId).catch(() => {})
  })
  return { status, start, signIn, retry: () => void start(true) }
}
