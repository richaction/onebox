import { createSignal } from 'solid-js'
import type { Topic } from '../core/dailyNews'

export function createResearchNavigation() {
  const [view, setView] = createSignal<'search' | 'news'>()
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
  function back() {
    if (view() === 'search' && request()) news(request())
    else close()
  }
  return { view, entry, request, resume, close, news, search, back }
}
