import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { featured, allStories, foreign, headlineKey, hours, newsSlot, quoteSite, shownStories, storyTitle, topicSummary, type Analysis, type Edition, type Feed, type Headline, type Reply, type Topic } from '../core/dailyNews'
import { locale, t } from '../i18n'
import { siteName } from '../io/researchSites'
import type { DailyNews } from '../io/dailyNews'
import type { XBrief } from '../core/xBrief'
import type { XBriefs } from '../io/xBrief'
import { Rich } from './RichText'
import { SignInPrompt } from './SiteLogin'
import { XBriefView } from './XBrief'
import { createReadingPlaces, holdCard } from './readingPlaces'
import ContextMenu, { type ContextAction } from './ContextMenu'
import './dailyNews.css'

const tabKey = 'onebox.daily-news.tab'
const label = (hour: number) => hour === 8 ? t('Morning brief') : hour === 12 ? t('Midday brief') : t('Evening brief')
const publisher: Record<Feed, string> = { x: t('X highlights'), zhihu: t('Zhihu Hot'), zhihu_search: t('Trending searches') }
const date = (slot: number) => new Date(slot).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
const calendar = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' })
const issueDate = (slot: number) => calendar.format(slot)
const clock = (timestamp: number) => new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })

const byline: Record<Feed, (row: Headline) => string> = {
  x: row => 'X · @' + row.url.split('/')[3],
  zhihu: row => row.hourly ? t('Zhihu hourly') : publisher.zhihu,
  zhihu_search: () => t('Zhihu trending searches'),
}

const tags = { hot: t('Hot search tag'), new: t('New search tag'), activity: t('Activity tag') }
const metric: Record<Feed, (row: Headline) => string> = {
  zhihu_search: row => row.heatLabel ? t('Heat {0}', row.heatLabel) : '',
  zhihu: row => [row.heatLabel, row.newViews && t('{0} new views', row.newViews.toLocaleString(locale)),
    row.answers && t('{0} answers', row.answers.toLocaleString(locale))].filter(Boolean).join(' · '),
  x: row => [row.published && date(row.published) + ' ' + clock(row.published),
    row.likes && t('{0} likes', row.likes.toLocaleString(locale)),
    row.reposts && t('{0} reposts', row.reposts.toLocaleString(locale)),
    row.boost && t('{0}× median engagement', row.boost.toFixed(1))].filter(Boolean).join(' · '),
}

function Discussion(props: { analysis: Analysis; open: (url: string) => void }) {
  const link = (url: string) => (event: MouseEvent) => { event.preventDefault(); props.open(url) }
  return <div class="daily-discussion">
    <Show when={props.analysis.points.length}>
      <h4>{t('Key facts')}</h4>
      <ul><For each={props.analysis.points}>{point => <li><Rich text={point} /></li>}</For></ul>
    </Show>
    <Show when={props.analysis.views.length}>
      <h4>{t('What people are saying')}</h4>
      <ol><For each={props.analysis.views}>{view =>
        <li>
          <h5>{view.stance.replaceAll('**', '')}</h5>
          <p><Rich text={view.detail} />
            <Show when={!view.quote}>
              <For each={view.sources}>{(url, i) => <> <a class="daily-source" href={url} onClick={link(url)}>{t('Answer {0}', i() + 1)} ↗</a></>}</For>
            </Show>
          </p>
          <Show when={view.quote}>{quote =>
            <blockquote>“{quote().text}”
              <footer>
                <Show when={quote().votes}>{votes => <span>{t('{0} upvotes', votes().toLocaleString(locale))} · </span>}</Show>
                <a class="daily-source" href={quote().url} onClick={event => link(quote().url)(event)}>{t('Original answer')} ↗</a>
              </footer>
            </blockquote>
          }</Show>
        </li>
      }</For></ol>
    </Show>
  </div>
}

// Longer than about eight lines, an answer starts folded.
const long = (text: string) => text.length > 320 || text.split('\n').filter(Boolean).length > 8

function TopReply(props: { reply: Reply; open: (url: string) => void }) {
  const [full, setFull] = createSignal(false)
  return <section class="daily-reply">
    <header>
      <strong>{props.reply.author || t('Zhihu user')}</strong>
      <Show when={props.reply.votes}>{votes => <span>{t('{0} upvotes', votes().toLocaleString(locale))}</span>}</Show>
      <a class="daily-source" href={props.reply.url} onClick={event => { event.preventDefault(); props.open(props.reply.url) }}>{t('Original answer')} ↗</a>
    </header>
    <div class={['daily-reply-text', { 'daily-reply-folded': long(props.reply.text) && !full() }]}>{props.reply.text}</div>
    <Show when={long(props.reply.text)}>
      <button type="button" class="daily-toggle" aria-expanded={full() ? 'true' : 'false'} onClick={() => setFull(!full())}>{full() ? t('Collapse') : t('Show full answer')}</button>
    </Show>
  </section>
}

/** Keeps the order the reader is in the middle of, but not from getting its summaries. */
function withSummaries(edition: Edition, latest?: Edition): Edition {
  if (!latest || latest === edition) return edition
  const found = new Map(allStories(latest).flatMap(story => story.listings.map(row => [headlineKey(row), story] as const)))
  const fill = (story: Topic['story']) => {
    const analysis = found.get(headlineKey(story.listings[0]))?.analysis
    return analysis && analysis !== story.analysis ? { ...story, analysis } : story
  }
  return { ...edition, stories: edition.stories.map(fill), extra: edition.extra?.map(fill) }
}

export default function DailyNewsPanel(props: {
  news: DailyNews
  x?: XBriefs
  visible: boolean
  back: () => void
  open: (url: string) => void
  resume?: Topic
  explore?: (topic: Topic) => void
}) {
  const news = untrack(() => props.news)
  const x = untrack(() => props.x)
  let resume = untrack(() => props.resume)
  // Coming back from a related search always returns to the topic it started from.
  const [tab, setTab] = createSignal<'zhihu' | 'x'>(x && !resume && localStorage.getItem(tabKey) === 'x' ? 'x' : 'zhihu')
  const [findingX, setFindingX] = createSignal(false)
  // Pin what the reader actually interacted with, including same-slot updates.
  const [reading, setReading] = createSignal<Edition>()
  const [readingX, setReadingX] = createSignal<XBrief>()
  function pinReading() {
    if (tab() === 'x') {
      if (!readingX() && x?.latest()?.items[0]?.original) setReadingX(x.latest())
    } else if (!keyword() && !reading() && !news.analysis.manual()) setReading(current())
  }
  const show = (next: 'zhihu' | 'x') => {
    setReading(undefined)
    setReadingX(undefined)
    // Coming back from the other platform is opening it anew. A search keeps its results.
    if (!keyword()) setChosen(undefined)
    setTab(next)
    try { localStorage.setItem(tabKey, next) } catch { /* Session only. */ }
  }
  const [menu, setMenu] = createSignal<{ x: number; y: number; toggle: HTMLButtonElement }>()
  const places = createReadingPlaces('zhihu')
  // Opening always starts with the latest brief. Only a topic taken to Research leads back to its own.
  const [chosen, setChosen] = createSignal<number | undefined>(resume?.slot)
  const [keyword, setKeyword] = createSignal(resume?.keyword ?? '')
  const [matching, setMatching] = createSignal<number[] | undefined>(resume?.matchingSlots)
  const [finding, setFinding] = createSignal(!!resume?.keyword)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  // A new brief opens with its headlines at once. Its summaries come in while it is being read.
  const newest = () => news.editions()[0]
  const slots = createMemo(() => matching() ?? news.slots())
  const calendarSlots = createMemo(() => {
    const groups = new Map<string, number[]>()
    for (const slot of slots()) {
      const key = issueDate(slot)
      const day = groups.get(key)
      if (day) day.push(slot)
      else groups.set(key, [slot])
    }
    return groups
  })
  const days = createMemo(() => [...calendarSlots().keys()])
  const current = createMemo(() => {
    if (matching()?.length === 0) return undefined
    if (reading() && reading()?.slot === chosen() && !keyword()) return withSummaries(reading()!, news.editions().find(e => e.slot === chosen()))
    return chosen() ? news.editions().find(e => e.slot === chosen()) : newest()
  })
  const day = () => current() ? issueDate(current()!.slot) : ''
  let generation = 0
  async function choose(slot: number) {
    const task = ++generation
    setLoading(true)
    setLoadFailed(false)
    try {
      if (await news.select(slot) && generation === task) {
        setReading(undefined)
        setChosen(slot)
        return true
      }
    } catch {
      if (generation === task) setLoadFailed(true)
    } finally { if (generation === task) setLoading(false) }
  }
  async function find(value: string) {
    const query = value.trim()
    const task = ++generation
    setLoading(true)
    setLoadFailed(false)
    try {
      const matches = query ? await news.search(query) : undefined
      if (task !== generation) return
      setKeyword(query)
      setMatching(matches)
      const first = matches ? matches[0] : newest()?.slot
      if (first) await choose(first)
    } catch { if (task === generation) setLoadFailed(true) }
    finally { if (task === generation) setLoading(false) }
  }
  function matches(story: Topic['story']) {
    const needle = keyword().toLowerCase()
    return !needle || [story.digest?.title, story.digest?.summary, story.translation, story.quote?.text, story.analysis?.title, story.analysis?.overview,
      ...story.analysis?.points ?? [], ...story.analysis?.replies?.map(reply => reply.text) ?? [], ...(story.analysis?.views ?? []).flatMap(view => [view.stance, view.detail, view.quote?.text]),
      ...story.listings.flatMap(item => [item.title, item.summary])].some(value => value?.toLowerCase().includes(needle))
  }
  const latest = () => !!current() && current()?.slot === newest()?.slot
  const progress = () => latest() ? news.analysis.progress() : undefined
  /** GPT first joins headlines about the same event. The answers follow. */
  const preparing = () => latest() && !progress() && news.matching.working()
  // While summaries are coming in, every topic keeps its place and fills up there.
  const stories = createMemo(() => (keyword() ? allStories(current()).filter(matches) : progress() || preparing() ? featured(current()) : shownStories(current())).map(story => {
    const row = story.listings[0]
    return { story, row, summary: topicSummary(story, row) }
  }))
  const firstQuestion = () => allStories(current()).flatMap(story => story.listings).find(row => row.feed === 'zhihu')?.url.match(/\/question\/(\d+)/)?.[1]
  let scroller!: HTMLDivElement
  function actions() {
    const items: ContextAction[] = []
    if (x && tab() === 'x') {
      if (x.status() !== 'working') items.push({ label: t('Refresh X brief'), run: () => { setReadingX(undefined); x.refresh() } })
      if (!findingX()) items.push({ label: t('Search X history'), run: () => {
        setFindingX(true)
        scroller.scrollTop = 0
        queueMicrotask(() => scroller.querySelector<HTMLInputElement>('.daily-history input')?.focus())
      } })
      return items
    }
    if (!news.busy() && current()?.slot === news.editions()[0]?.slot) items.push({ label: t('Refresh trends'), run: () => { setReading(undefined); news.refresh() } })
    if (!finding()) items.push({ label: t('Search news history'), run: () => {
      setFinding(true)
      scroller.scrollTop = 0
      queueMicrotask(() => scroller.querySelector<HTMLInputElement>('.daily-history input')?.focus())
    } })
    return items
  }
  createEffect(() => news.session.state() !== 'unknown' && current()?.slot, value => {
    if (value) setChosen(value)
  })
  const slot = createMemo(() => current()?.slot)
  // Kept by topic, so an update to the list does not close what is being read.
  const expanded = (key: string) => places.isOpen(slot(), key)
  createEffect(() => [slot(), keyword(), tab()] as const, ([slot, keyword, tab]) => {
    if (!slot && resume && news.slots().includes(resume.slot)) {
      void choose(resume.slot)
      return
    }
    if (!slot) return
    news.pin(slot)
    if (tab !== 'zhihu') return
    const origin = resume?.slot === slot ? resume : undefined
    resume = undefined
    if (!origin && !keyword) return places.restore(slot, scroller)
    scroller.scrollTop = origin?.scroll ?? 0
    if (!origin) return
    // Rank and row height may change while the user is in Research.
    const card = Array.from(scroller.querySelectorAll<HTMLElement>('article[data-story]'))
      .find(node => node.dataset.story === headlineKey(origin.row))
    if (!card) return
    const release = holdCard(scroller, card, origin.offset ?? 0)
    card.querySelector<HTMLButtonElement>('.daily-explore')?.focus({ preventScroll: true })
    card.classList.add('daily-returned')
    const timer = setTimeout(() => card.classList.remove('daily-returned'), 1800)
    return () => { release(); clearTimeout(timer) }
  })
  // Looking at a brief that is still being summarized does not use up its alert.
  createEffect(() => props.visible && tab() === 'zhihu' && !keyword() && current() && (!reading() || current() === newest()) && news.done(current()!) && current()!.fetched, fetched => {
    if (fetched) news.markRead(fetched)
  })
  // Summaries arrive one by one. What is being read stays where it is.
  createEffect(() => [progress()?.done, slot(), tab()] as const, ([done, slot, tab]) => {
    if (done === undefined || !slot || tab !== 'zhihu' || globalThis.CSS?.supports?.('overflow-anchor', 'auto')) return
    return places.hold(slot, scroller)
  }, { defer: true })
  const showLatest = () => {
    setMatching(undefined)
    setKeyword('')
    setFinding(false)
    void choose(news.editions()[0].slot)
  }
  return <section class="source-panel daily-news" aria-label={t('Daily news')}>
    <header class="sources-heading">
      <button type="button" onClick={props.back} aria-label={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{t('Daily news')}</strong>
      <Show when={tab() === 'zhihu' && current() && !latest() && (news.unread() || !news.done(newest()))}>
        <button class="source-updates" onClick={showLatest}>{t('Latest brief')} ↑</button>
      </Show>
      <Show when={actions().length}>
      <button class="daily-more" type="button" aria-label={t('More actions')} title={t('More actions')}
          aria-haspopup="menu" aria-expanded={menu() ? 'true' : 'false'} onClick={event => {
            const toggle = event.currentTarget
            const { right, bottom } = toggle.getBoundingClientRect()
            setMenu(menu() ? undefined : { x: right - 186, y: bottom + 4, toggle })
          }}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" />
          </svg>
        </button>
      </Show>
    </header>
    <Show when={menu()} keyed>{at =>
      <ContextMenu at={at} class="daily-menu" label={t('More actions')} actions={actions()}
        close={restore => {
          setMenu(undefined)
          if (restore) at.toggle.focus({ preventScroll: true })
        }} />
    }</Show>
    <div class="daily-scroll" ref={scroller} onScroll={() => {
      if (scroller.scrollTop > 0) pinReading()
      if (tab() === 'zhihu' && slot() && !finding() && !keyword()) places.leave(slot()!, scroller)
    }}
      onClick={event => { if (event.target instanceof Element && event.target.closest('article .daily-toggle')) pinReading() }}>
      <div class="daily-body">
        <Show when={x}>{briefs =>
          <div class="daily-platforms" role="tablist" aria-label={t('Daily news')}>
            <button type="button" role="tab" aria-selected={tab() === 'zhihu' ? 'true' : 'false'} onClick={() => show('zhihu')}>
              {t('Zhihu trends')}<Show when={tab() !== 'zhihu' && news.unread()}><span class="news-unread" title={t('New daily brief')} /></Show>
            </button>
            <button type="button" role="tab" aria-selected={tab() === 'x' ? 'true' : 'false'} onClick={() => show('x')}>
              {t('X trends')}<Show when={tab() !== 'x' && briefs().unread()}><span class="news-unread" title={t('New daily brief')} /></Show>
            </button>
          </div>
        }</Show>
        <Show when={tab() === 'x' && x}>{briefs => <XBriefView x={briefs()} scroller={() => scroller} reading={readingX()} release={() => setReadingX(undefined)} visible={props.visible} finding={findingX()} closeFind={() => setFindingX(false)} open={props.open} />}</Show>
        <Show when={tab() === 'zhihu'}>
        <Show when={finding()}>
          <form class="daily-history" onSubmit={e => { e.preventDefault(); void find(String(new FormData(e.currentTarget).get('q') ?? '')) }}>
            <input type="search" name="q" value={keyword()} placeholder={t('Search news history')} aria-label={t('Search news history')} />
            <button type="submit">{t('Search')}</button>
            <button type="button" onClick={() => { setFinding(false); void find('') }}>{t('Close')}</button>
          </form>
        </Show>
        <Show when={news.storageError() || loadFailed()}>
          <div role="alert" class="daily-info">{t('Could not access the local news archive.')}</div>
        </Show>
        <nav class="source-tabs" aria-busy={loading() ? 'true' : 'false'}>
          <For each={hours}>{hour => {
            const target = () => calendarSlots().get(day())?.find(s => new Date(s).getHours() === hour)
            return <button disabled={!target()} aria-pressed={target() && slot() === target() ? 'true' : 'false'}
              onClick={() => void choose(target()!)}>{label(hour)} <span>{String(hour).padStart(2, '0')}:00</span></button>
          }}</For>
          <Show when={current()}>
            <select aria-label={t('Brief date')} value={day()} onChange={e => {
              const date = e.currentTarget.value
              const inDay = calendarSlots().get(date)
              if (!inDay?.length) return
              void choose(inDay.find(s => new Date(s).getHours() === new Date(current()!.slot).getHours()) ?? inDay[0])
            }}>
              <For each={days()}>{value => <option value={value}>{value}</option>}</For>
            </select>
          </Show>
        </nav>
        <Show when={!loading() && matching()?.length === 0}><p>{t('No matching news.')}</p></Show>
        <Show when={!news.busy() && (news.failed() || (current() === news.editions()[0] && current()?.missing.length))}>
          <div class="daily-info" role="status">
            {news.failed() ? t('Latest brief unavailable.') : t('Unavailable now · {0}', current()!.missing.map(f => publisher[f]).join(' / '))}
            <button onClick={news.retry}>{t('Retry')}</button>
          </div>
        </Show>
        <Show when={preparing()}><div class="daily-progress" role="status"><span>{t('Sorting the topics of this brief. Answers follow.')}</span></div></Show>
        <Show when={progress()}>{state =>
          <div class="daily-progress" role="status">
            <span>{t('Collecting the top answers on Zhihu')} · {state().done}/{state().total}</span>
            <small>{t('About {0} min left. One topic every {1} seconds, so that Zhihu does not ask for a check. You can read on or close this.', state().minutes, state().seconds)}</small>
          </div>
        }</Show>
        <Show when={latest() && ['login', 'blocked'].includes(news.analysis.status())}>
          <div class="daily-reading">
            <SignInPrompt site="zhihu" verify={news.analysis.status() === 'blocked' ? firstQuestion() : undefined} onDone={() => { setReading(undefined); news.analysis.retry() }}
              reason={news.analysis.status() === 'login' ? t('Sign in to Zhihu to read the top answers.')
                : t('Zhihu asks you to confirm that you are human. Reading has stopped.')}
              action={news.analysis.status() === 'login' ? undefined : t('Verify on Zhihu')} />
          </div>
        </Show>
        <Show when={current() && !stories().length && !news.busy()}><p>{t('No new stories this time.')}</p></Show>
        <For each={stories()} keyed={item => headlineKey(item.row)}>{(item, i) => {
          const row = () => item().row
          const story = () => item().story
          const summary = () => item().summary
          return <article data-story={headlineKey(row())}>
            <span class="daily-rank" data-level={i() < 3 ? 3 : i() < 10 ? 2 : 1}>{String(i() + 1).padStart(2, '0')}</span>
            <div class="daily-story">
              <h3>
                <a href={row().url} title={storyTitle(story(), row()) !== row().title ? row().title : undefined} onClick={event => { event.preventDefault(); props.open(row().url) }}>
                  {story().update && t('Update · ')}{storyTitle(story(), row())}
                  <Show when={!summary() && !story().quote}><small>{row().feed === 'zhihu' ? t('View question') : t('View topic')} ↗</small></Show>
                </a>
              </h3>
              <Show when={summary() && (story().analysis?.replies || !story().quote) && !story().analysis?.overview}><p class={{ 'daily-background': !!story().analysis?.replies }}>{summary()}</p></Show>
              <Show when={story().analysis?.overview}>{overview => <p><Rich text={overview()} /></p>}</Show>
              <Show when={story().analysis?.replies?.[0]}>{reply => <TopReply reply={reply()} open={props.open} />}</Show>
              <Show when={latest() && !story().analysis && (preparing() ? story().analysis === undefined : news.analysis.expected(story()))}>
                <div class="daily-expected" aria-hidden="true"><i /><i /></div>
              </Show>
              <Show when={!story().analysis?.replies && story().quote}>{quote => <p>
                <a class="daily-quote" href={quote().url} onClick={event => { event.preventDefault(); props.open(quote().url) }}>
                  {t('{0} excerpt', siteName(quoteSite(quote().url)!))} ↗
                </a> {quote().text}
              </p>}</Show>
              <Show when={expanded(headlineKey(row()))}>
                <For each={story().analysis?.replies?.slice(1) ?? []}>{reply => <TopReply reply={reply} open={props.open} />}</For>
              </Show>
              <button type="button" class="daily-toggle" aria-expanded={expanded(headlineKey(row())) ? 'true' : 'false'}
                onClick={() => places.toggle(slot()!, headlineKey(row()))}>
                {expanded(headlineKey(row())) ? (story().analysis?.replies?.length ?? 0) > 1 ? t('Hide the other answers') : t('Collapse') : (story().analysis?.replies?.length ?? 0) > 1 ? t('{0} more top answers', story().analysis!.replies!.length - 1) : story().analysis?.views.length ? t('{0} viewpoints', story().analysis!.views.length) : t('Details')}
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m4 6 4 4 4-4" />
                </svg>
              </button>
              <Show when={expanded(headlineKey(row()))}>
                <Show when={!story().analysis?.replies && story().analysis}>{analysis => <Discussion analysis={analysis()} open={props.open} />}</Show>
                <div class="daily-meta">
                  <For each={story().listings}>{listing =>
                    <a data-feed={listing.feed} href={listing.url} onClick={event => { event.preventDefault(); props.open(listing.url) }}>
                      {byline[listing.feed](listing)}
                      <Show when={listing.earlier}>{time => ' · ' + t('Rank at {0}', (issueDate(time()) === day() ? '' : date(time()) + ' ') + clock(time()))}</Show>
                      <Show when={listing.feed !== 'x' && !listing.hourly}>{' #'}{listing.rank}</Show>
                      <Show when={listing.tag}>{tag => <em class="daily-tag" data-tag={tag()}>{tags[tag()]}</em>}</Show>
                      <Show when={metric[listing.feed](listing)}>{value => <span> · {value()}</span>}</Show>
                    </a>
                  }</For>
                  <Show when={!story().analysis?.replies && story().analysis}>{analysis => <span>{t('Summarized by GPT from {0} answers', analysis().answers)}</span>}</Show>
                  <Show when={!story().analysis && row().feed !== 'x' && current()?.slot === news.editions()[0]?.slot && current()?.slot === newsSlot(Date.now())}>
                    <button type="button" class="daily-analyze" disabled={news.analysis.waiting(story())}
                      onClick={() => { setReading(undefined); news.analysis.request(story()) }}>{news.analysis.waiting(story()) ? t('Reading…') : t('Get top answers')}</button>
                  </Show>
                  <Show when={!story().analysis && story().digest}>{digest =>
                    <span>{t('GPT summary')}
                      <Show when={digest().source}>{source =>
                        <> · <a href={source()} onClick={event => { event.preventDefault(); props.open(source()) }}>{t('View supporting source')} ↗</a></>
                      }</Show>
                    </span>
                  }</Show>
                  <Show when={!story().digest && story().translation && foreign(row())}><span>{t('Translated by GPT')}</span></Show>
                  <Show when={props.explore}>{explore =>
                    <button type="button" class="daily-explore" onClick={e => {
                      const card = e.currentTarget.closest('article')!
                      explore()({ slot: current()!.slot, row: row(), story: story(), scroll: scroller.scrollTop,
                        offset: card.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
                        keyword: keyword(), matchingSlots: matching() })
                    }}>
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                        <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
                      </svg>
                      {t('Search related')}
                    </button>
                  }</Show>
                </div>
              </Show>
            </div>
          </article>
        }        }</For>
        </Show>
      </div>
    </div>
  </section>
}
