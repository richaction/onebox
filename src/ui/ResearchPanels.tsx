import { Show, untrack, type ComponentProps } from 'solid-js'
import SourceSearch from './SourceSearch'
import DailyNewsPanel from './DailyNews'
import type { XBriefs } from '../io/xBrief'
import type { Reader } from '../io/reader'
import ReaderPanel from './Reader'
import { research, type createResearchNavigation } from './researchNavigation'

type Props = Omit<ComponentProps<typeof SourceSearch>, 'onClose' | 'visible' | 'entry' | 'returnToNews'> & {
  navigation: ReturnType<typeof createResearchNavigation>
  xBriefs?: XBriefs
  reader?: Reader
  saveArticle?: ComponentProps<typeof ReaderPanel>['save']
  noteFolder?: ComponentProps<typeof ReaderPanel>['noteFolder']
  openNote?: ComponentProps<typeof ReaderPanel>['openNote']
  widen?: ComponentProps<typeof ReaderPanel>['widen']
}

export default function ResearchPanels(props: Props) {
  const nav = untrack(() => props.navigation)
  return <>
    <Show when={research.enabled}><SourceSearch visible={nav.view() === 'search'} siteSearch={props.siteSearch} news={props.news}
      onClose={nav.back} entry={nav.entry()} returnToNews={nav.news}
      onActivity={props.onActivity} onInsert={props.onInsert} onExternal={props.onExternal} /></Show>
    <Show when={nav.view() === 'news' && props.news}>{news =>
      <DailyNewsPanel news={news()} x={props.xBriefs} visible back={nav.close} resume={nav.resume()}
        open={url => props.onExternal?.(url)} explore={research.enabled ? nav.search : undefined} />
    }</Show>
    <Show when={nav.view() === 'reader' && props.reader}>{reader =>
      <ReaderPanel reader={reader()} save={props.saveArticle} noteFolder={props.noteFolder} openNote={props.openNote} widen={props.widen} back={nav.close} open={url => props.onExternal?.(url)} />
    }</Show>
  </>
}
