import { createSignal, Show, untrack, type ComponentProps } from 'solid-js'
import type { Topic } from '../core/dailyNews'
import SourceSearch from './SourceSearch'
import DailyNewsPanel from './DailyNews'
import type { XBriefs } from '../io/xBrief'

export function createResearchNavigation() {
  const [view, setView] = createSignal<'search' | 'news'>()
  const [request, setRequest] = createSignal<Topic>()
  const [resume, setResume] = createSignal<Topic>()
  function close() {
    setView(undefined)
    setRequest(undefined)
    setResume(undefined)
  }
  function news(origin?: Topic) {
    setResume(origin)
    setRequest(undefined)
    setView('news')
  }
  function search(origin?: Topic) {
    setRequest(origin)
    setView('search')
  }
  function back() {
    if (view() === 'search' && request()) news(request())
    else close()
  }
  return { view, request, resume, close, news, search, back }
}

type Props = Omit<ComponentProps<typeof SourceSearch>, 'onClose' | 'visible' | 'fromNews' | 'returnToNews'> & {
  navigation: ReturnType<typeof createResearchNavigation>
  xBriefs?: XBriefs
}

export default function ResearchPanels(props: Props) {
  const nav = untrack(() => props.navigation)
  return <>
    <SourceSearch visible={nav.view() === 'search'} siteSearch={props.siteSearch} news={props.news}
      onClose={nav.back} fromNews={nav.request()} returnToNews={nav.news}
      onActivity={props.onActivity} onInsert={props.onInsert} onExternal={props.onExternal} />
    <Show when={nav.view() === 'news' && props.news}>{news =>
      <DailyNewsPanel news={news()} x={props.xBriefs} visible back={nav.close} resume={nav.resume()}
        open={url => props.onExternal?.(url)} explore={nav.search} />
    }</Show>
  </>
}
