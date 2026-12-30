import { createSignal, flush, onCleanup } from 'solid-js'
import { headlineKey, newsSlot, ongoingStories, regroup, storyTitle, topicSummary, type Edition, type Story } from '../core/dailyNews'
import type { AiModel } from './ai'
import type { AiSession } from './aiSession'
import { preferredModel, structuredTurn } from './structuredTurn'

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

/** Joins headlines about one event, with a single request per fetch. A brief is complete without it. */
export function createNewsMatch(latest: () => Edition | undefined, replace: (edition: Edition) => void,
  history: () => Edition[], session: AiSession) {
  const [working, setWorking] = createSignal(false)
  let running: Promise<void> | undefined
  let controller: AbortController | undefined
  let tried = 0
  let disposed = false

  async function match(edition: Edition) {
    if (!await session.check() || disposed) return
    const task = new AbortController()
    controller = task
    tried = edition.fetched
    setWorking(true)
    try {
      const signal = AbortSignal.any([task.signal, AbortSignal.timeout(150000)])
      const links = await findLinks([...edition.stories, ...ongoingStories(edition)], await preferredModel(), signal)
      flush()
      const current = latest()
      if (task.signal.aborted || current?.slot !== edition.slot) return
      // The links still hold after a refresh, but its new headlines need another look.
      const next = links.length ? regroup(current, history(), links) : current
      replace({ ...next, matched: edition.fetched })
    } catch (error) {
      if (!task.signal.aborted) session.report(error)
    } finally {
      controller = undefined
      if (!disposed) setWorking(false)
    }
  }

  /** Resolves once there is nothing left to join, whether or not that worked. */
  function start(retry = false): Promise<void> {
    if (retry) tried = 0
    const edition = latest()
    if (!running && !disposed && edition && newsSlot(Date.now()) === edition.slot && edition.stories.length > 1
      && edition.matched !== edition.fetched && tried !== edition.fetched) {
      running = match(edition).finally(() => { running = undefined })
    }
    return running ?? Promise.resolve()
  }

  session.onPause(() => controller?.abort())
  onCleanup(() => {
    disposed = true
    controller?.abort()
  })
  return { working, start }
}
