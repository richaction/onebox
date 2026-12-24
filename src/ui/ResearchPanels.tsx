import { createSignal, Show, untrack, type ComponentProps } from 'solid-js'
import type { Topic } from '../core/dailyNews'
import SourceSearch from './SourceSearch'
import DailyNewsPanel from './DailyNews'
import type { XBriefs } from '../io/xBrief'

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

type Props = Omit<ComponentProps<typeof SourceSearch>, 'onClose' | 'visible' | 'entry' | 'returnToNews'> & {
  navigation: ReturnType<typeof createResearchNavigation>
  xBriefs?: XBriefs
}

export default function ResearchPanels(props: Props) {
  const nav = untrack(() => props.navigation)
  return <>
    <SourceSearch visible={nav.view() === 'search'} siteSearch={props.siteSearch} news={props.news}
      onClose={nav.back} entry={nav.entry()} returnToNews={nav.news}
      onActivity={props.onActivity} onInsert={props.onInsert} onExternal={props.onExternal} />
    <Show when={nav.view() === 'news' && props.news}>{news =>
      <DailyNewsPanel news={news()} x={props.xBriefs} visible back={nav.close} resume={nav.resume()}
        open={url => props.onExternal?.(url)} explore={nav.search} />
    }</Show>
  </>
}
