import { createSignal } from 'solid-js'
import type { Topic } from '../core/dailyNews'

/** Research is being rethought. Its entries stay hidden meanwhile; the code and everything saved are kept. */
export const research = { enabled: false }
/** The daily news is switched off for now, and nothing is fetched for it. The code and the saved briefs are kept. */
export const dailyNews = { enabled: false }

export function createResearchNavigation() {
  const [view, setView] = createSignal<'search' | 'news' | 'reader'>()
  const [entry, setEntry] = createSignal<'home' | 'results' | Topic>()
  const request = () => {
    const origin = entry()
    return typeof origin === 'object' ? origin : undefined
  }
  const [resume, setResume] = createSignal<Topic>()
  function close() {
    setView(undefined)
    setEntry(undefined)
    setResume(undefined)
  }
  function news(origin?: Topic) {
    setResume(origin)
    setEntry(undefined)
    setView('news')
  }
  function search(origin: Topic | 'home' | 'results' = 'home') {
    setEntry(origin)
    setView('search')
  }
  function reader() {
    setResume(undefined)
    setEntry(undefined)
    setView('reader')
  }
  function back() {
    if (view() === 'search' && request()) news(request())
    else close()
  }
  return { view, entry, request, resume, close, news, search, reader, back }
}
