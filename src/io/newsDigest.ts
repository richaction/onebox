import { createSignal, onCleanup, onSettled } from 'solid-js'
import { allStories, digestKey, newsSlot, validDigest, type Digest, type Edition, type Story } from '../core/dailyNews'
import { ai, type AiModel } from './ai'
import { preferredModel, structuredTurn } from './structuredTurn'

type Status = 'idle' | 'working' | 'signedOut' | 'signingIn' | 'failed'
type Output = { stories: (Digest & { id: number })[] }
const batchSize = 12

async function summarize(batch: Story[], fetched: number, model: AiModel, signal: AbortSignal) {
  // Never send the user's Research queries, saved excerpts, local files or account data.
  const stories = batch.map((story, id) => ({
    id, listings: story.listings.map(({ feed, title, summary, url, published, earlier }) =>
      ({ feed, title, summary, url, at: new Date(published ?? earlier ?? fetched).toISOString() })),
  }))
  const output = await structuredTurn<Output>('briefing', JSON.stringify({ stories }), model, signal)
  if (!Array.isArray(output?.stories)) throw new Error('Invalid briefing')
  const results = new Map<string, Digest | null>()
  for (const [id, story] of batch.entries()) {
    const matches = output.stories.filter(item => item?.id === id)
    if (matches.length !== 1) continue
    const { title, summary, source } = matches[0]
    if (title === '' && summary === '' && source === '') {
      results.set(digestKey(story), null)
      continue
    }
    if (typeof source !== 'string') continue
    const digest = { title, summary, source: source.split(/[?#]/)[0] }
    if (validDigest(digest, story)) results.set(digestKey(story), digest)
  }
  return results
}

export function createNewsDigest(latest: () => Edition | undefined, save: (edition: Edition) => void) {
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
    const pending = allStories(edition).filter(s => s.digest === undefined && !s.quote)
    // Keep the first batches of original posts independent of slower question lookups.
    const hasPost = (story: Story) => story.listings.some(row => row.feed === 'x')
    pending.sort((a, b) => Number(hasPost(b)) - Number(hasPost(a)))
    if (!pending.length) return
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
      for (let i = 0; i < pending.length; i += batchSize) {
        if (task.signal.aborted || newsSlot(Date.now()) !== edition.slot) return
        const batch = pending.slice(i, i + batchSize)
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
          if (story.digest !== undefined || story.quote) return story
          const digest = results.get(digestKey(story))
          return digest === undefined ? story : { ...story, digest }
        }
        if (results.size !== batch.length) incomplete = true
        save({ ...current, stories: current.stories.map(apply), extra: current.extra?.map(apply) })
      }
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
