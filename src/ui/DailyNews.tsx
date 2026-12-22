import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { allStories, boardOrder, feeds, foreign, headlineKey, hours, ongoingStories, quoteSite, storyTitle, topicSummary, type Feed, type Headline, type Story, type Topic, type Trend } from '../core/dailyNews'
import { locale, t } from '../i18n'
import { siteName } from '../io/researchSites'
import { defaultAccounts, parseAccounts, type DailyNews } from '../io/dailyNews'
import ContextMenu, { type ContextAction } from './ContextMenu'
import { createSiteLogin } from './SiteLogin'
import './dailyNews.css'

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
const searchBatch = 10

// Ranks on different boards do not compare. Follow the one with the longest record.
function rankPath(trend: Trend, slot: number) {
  const today = new Date(slot).setHours(0, 0, 0, 0)
  const length = (feed: Feed) => trend.path.filter(point => point.ranks[feed]).length
  const feed = length('zhihu') > length('zhihu_search') ? 'zhihu' : 'zhihu_search'
  return trend.path.flatMap(point => {
    const rank = point.ranks[feed]
    if (!rank) return []
    const name = label(new Date(point.slot).getHours())
    return (point.slot < today ? date(point.slot) + ' ' : '') + name + ' #' + rank
  }).join(' → ')
}

// Search terms are written as short headlines, questions are not.
const shortTitle = (story: Story) => storyTitle(story, story.listings.find(row => row.feed === 'zhihu_search') ?? story.listings[0])

const metric: Record<Feed, (row: Headline) => string> = {
  zhihu_search: row => row.heatLabel ? t('Heat {0}', row.heatLabel) : '',
  zhihu: row => [row.heatLabel, row.newViews && t('{0} new views', row.newViews.toLocaleString(locale)),
    row.answers && t('{0} answers', row.answers.toLocaleString(locale))].filter(Boolean).join(' · '),
  x: row => [row.published && date(row.published) + ' ' + clock(row.published),
    row.likes && t('{0} likes', row.likes.toLocaleString(locale)),
    row.reposts && t('{0} reposts', row.reposts.toLocaleString(locale)),
    row.boost && t('{0}× median engagement', row.boost.toFixed(1))].filter(Boolean).join(' · '),
}

export default function DailyNewsPanel(props: {
  news: DailyNews
  visible: boolean
  back: () => void
  open: (url: string) => void
  resume?: Topic
  explore: (topic: Topic) => void
}) {
  const news = untrack(() => props.news)
  const { connect, Login } = createSiteLogin()
  let resume = untrack(() => props.resume)
  const [menu, setMenu] = createSignal<{ x: number; y: number; toggle: HTMLButtonElement }>()
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [saveFailed, setSaveFailed] = createSignal(false)
  const [chosen, setChosen] = createSignal<number | undefined>(resume?.slot)
  const [filter, setFilter] = createSignal<Feed | undefined>(resume?.filter)
  const [keyword, setKeyword] = createSignal(resume?.keyword ?? '')
  const [batch, setBatch] = createSignal(resume?.filter === 'zhihu_search' ? Math.floor((resume.row.rank - 1) / searchBatch) : 0)
  const [matching, setMatching] = createSignal<number[] | undefined>(resume?.matchingSlots)
  const [finding, setFinding] = createSignal(!!resume?.keyword)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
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
    return chosen() ? news.editions().find(e => e.slot === chosen()) : news.editions()[0]
  })
  const day = () => current() ? issueDate(current()!.slot) : ''
  let generation = 0
  async function choose(slot: number) {
    const task = ++generation
    setLoading(true)
    setLoadFailed(false)
    try {
      if (await news.select(slot) && generation === task) setChosen(slot)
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
      setFilter(undefined)
      const first = (matches ?? news.slots())[0]
      if (first) await choose(first)
    } catch { if (task === generation) setLoadFailed(true) }
    finally { if (task === generation) setLoading(false) }
  }
  function matches(story: Topic['story']) {
    const needle = keyword().toLowerCase()
    return !needle || [story.digest?.title, story.digest?.summary, story.translation, story.quote?.text,
      ...story.listings.flatMap(item => [item.title, item.summary])].some(value => value?.toLowerCase().includes(needle))
  }
  const displayed = createMemo(() => allStories(current()).filter(matches))
  const counts = createMemo(() => {
    const edition = current()
    const totals = Object.fromEntries(feeds.map(feed => [feed, 0])) as Record<Feed, number>
    for (const story of displayed()) for (const row of story.listings) totals[row.feed]++
    return { ...totals, combined: keyword() ? displayed().length : edition?.stories.length ?? 0,
      candidates: feeds.reduce((sum, feed) => sum + (edition?.candidates?.[feed] ?? 0), 0) }
  })
  const stories = createMemo(() => {
    const feed = filter()
    const rows = (feed || keyword() ? displayed() : current()?.stories ?? []).flatMap(story => {
      const row = feed ? story.listings.find(item => item.feed === feed) : story.listings[0]
      return row ? [{ story, row, summary: topicSummary(story, row) }] : []
    })
    return feed ? rows.sort((a, b) => boardOrder(a.row, b.row)) : rows
  })
  const batches = createMemo(() => filter() === 'zhihu_search' && !keyword()
    ? Math.ceil(Math.max(0, ...stories().map(item => item.row.rank)) / searchBatch) : 0)
  const shown = createMemo(() => batches() < 2 ? stories()
    : stories().filter(item => Math.floor((item.row.rank - 1) / searchBatch) === batch() % batches()))
  const ongoing = createMemo(() => filter() || keyword() ? [] : ongoingStories(current()))
  let scroller!: HTMLDivElement
  function actions() {
    const items: ContextAction[] = [{ label: t('Manage tracked X accounts'), run: () => {
      if (!editing()) {
        setDraft(news.accounts().map(name => '@' + name).join(' '))
        setSaveFailed(false)
        setEditing(true)
      }
      scroller.scrollTop = 0
    } }]
    if (!news.busy() && current() === news.editions()[0]) items.push({ label: t('Refresh trends'), run: news.refresh })
    if (!finding()) items.push({ label: t('Search news history'), run: () => {
      setFinding(true)
      scroller.scrollTop = 0
      queueMicrotask(() => scroller.querySelector<HTMLInputElement>('.daily-history input')?.focus())
    } })
    if (news.digest.status() === 'failed') items.push({ label: t('Generate missing summaries'), run: news.digest.retry })
    return items
  }
  const slot = createMemo(() => current()?.slot)
  createEffect(() => [slot(), filter(), keyword()] as const, ([slot]) => {
    if (!slot && resume && news.slots().includes(resume.slot)) {
      void choose(resume.slot)
      return
    }
    if (!slot) return
    setChosen(slot)
    news.pin(slot)
    const origin = resume?.slot === slot ? resume : undefined
    // On refresh a topic may leave the top 100 but remain on its original board.
    if (origin && !filter() && !stories().some(item => headlineKey(item.row) === headlineKey(origin.row))
      && displayed().some(story => story.listings.some(row => headlineKey(row) === headlineKey(origin.row)))) {
      setFilter(origin.row.feed)
      return
    }
    resume = undefined
    scroller.scrollTop = origin?.scroll ?? 0
    if (!origin) return
    // Rank and row height may change while the user is in Research.
    const card = Array.from(scroller.querySelectorAll<HTMLElement>('article[data-story]'))
      .find(node => node.dataset.story === headlineKey(origin.row))
    if (!card) return
    const restore = () => {
      if (!card.isConnected) return
      const offset = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      scroller.scrollTop += offset - (origin.offset ?? 0)
    }
    if (origin.offset !== undefined) restore()
    card.querySelector<HTMLButtonElement>('.daily-explore')?.focus({ preventScroll: true })
    card.classList.add('daily-returned')
    const frame = requestAnimationFrame(restore)
    const timer = setTimeout(() => card.classList.remove('daily-returned'), 1800)
    return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
  })
  createEffect(() => props.visible && !keyword() && current()?.fetched, fetched => {
    if (fetched) news.markRead(fetched)
  })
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
      <Show when={news.unread() && current() !== news.editions()[0]}>
        <button class="source-updates" onClick={showLatest}>{t('Latest brief')} ↑</button>
      </Show>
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
    </header>
    <Show when={menu()} keyed>{at =>
      <ContextMenu at={at} class="daily-menu" label={t('More actions')} actions={actions()}
        close={restore => {
          setMenu(undefined)
          if (restore) at.toggle.focus({ preventScroll: true })
        }} />
    }</Show>
    <div class="daily-scroll" ref={scroller}>
      <div class="daily-body">
        <Show when={editing()}>
          <form class="daily-settings" onSubmit={event => {
            event.preventDefault()
            if (news.saveAccounts(draft())) setEditing(false)
            else setSaveFailed(true)
          }}>
            <label>{t('Track up to 24 public X accounts. Separate handles with spaces.')}
              <textarea rows={3} value={draft()} onInput={e => setDraft(e.currentTarget.value)} spellcheck={false} />
            </label>
            <Show when={saveFailed()}><span role="alert">{t('Could not save accounts.')}</span></Show>
            <button type="button" onClick={() => setDraft(defaultAccounts)}>{t('Use default accounts')}</button>
            <button type="button" onClick={() => setEditing(false)}>{t('Cancel')}</button>
            <button type="submit" disabled={news.busy() || !parseAccounts(draft())}>{t('Save')}</button>
          </form>
        </Show>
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
        <nav class="source-tabs">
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
        <div class="daily-filters" aria-busy={loading() ? 'true' : 'false'}>
          <For each={[undefined, ...feeds]}>{feed =>
            <button type="button" data-feed={feed} aria-pressed={filter() === feed ? 'true' : 'false'}
              onClick={() => { setBatch(0); setFilter(feed) }}>{feed ? publisher[feed] : keyword() ? t('Search results') : t('Top trends')}
              <Show when={current()}> <span>{String(feed ? counts()[feed] : counts().combined)}</span></Show>
            </button>
          }</For>
          <Show when={current() && !news.busy()}>
            <span class="daily-info">
              <Show when={counts().candidates}>{t('{0} candidates', counts().candidates)} · </Show>
              {t('Fetched at {0}', clock(current()!.fetched))}
            </span>
          </Show>
          <Show when={news.busy()}><span class="source-reading" role="status">{t('Fetching news…')}</span></Show>
        </div>
        <Show when={!news.busy() && (news.failed() || (current() === news.editions()[0] && current()?.missing.length))}>
          <div class="daily-info" role="status">
            {news.failed() ? t('Latest brief unavailable.') : t('Unavailable now · {0}', current()!.missing.map(f => publisher[f]).join(' / '))}
            <Show when={news.needsXLogin()}>
              <button onClick={async () => { if (await connect('x', '')) news.retry() }}>{t('Sign in on {0}', 'X')}</button>
            </Show>
            <button onClick={news.retry}>{t('Retry')}</button>
          </div>
        </Show>
        <Show when={current() && current() === news.editions()[0] &&
          (news.digest.status() === 'signedOut' || news.digest.status() === 'signingIn')}>
          <div class="daily-info daily-gpt" role="status">
            <Show when={news.digest.status() === 'signedOut'}>
              <button type="button" onClick={news.digest.signIn}>{t('Sign in to ChatGPT for summaries')}</button>
            </Show>
            <Show when={news.digest.status() === 'signingIn'}>{t('Waiting for ChatGPT sign-in…')}</Show>
          </div>
        </Show>
        <Show when={filter() === 'zhihu_search' && !keyword() && current()}>
          <div class="daily-batch">
            <Show when={batches() > 1}>
              <span class="daily-info">{batch() % batches() + 1} / {batches()}</span>
              <button type="button" class="daily-next" onClick={() => setBatch((batch() + 1) % batches())}>{t('Next batch')}</button>
            </Show>
            <Show when={current() === news.editions()[0]}>
              <button type="button" class="daily-reload" disabled={news.busy()}
                onClick={() => { setBatch(0); news.refreshFeed('zhihu_search') }}>{t('Refresh')}</button>
            </Show>
          </div>
        </Show>
        <Show when={ongoing().length}>
          <section class="daily-ongoing" aria-label={t('Still trending')}>
            <h3>{t('Still trending')}</h3>
            <For each={ongoing()}>{story =>
              <div>
                <a href={story.listings[0].url} title={story.digest?.summary}
                  onClick={event => { event.preventDefault(); props.open(story.listings[0].url) }}>{shortTitle(story)}</a>
                <span>{story.trend!.returned ? t('Back on the board') : t('{0} briefs in a row', story.trend!.editions)}
                  {' · '}{rankPath(story.trend!, current()!.slot)}</span>
              </div>
            }</For>
          </section>
        </Show>
        <Show when={current() && !stories().length && !news.busy()}><p>{t('No new stories this time.')}</p></Show>
        <For each={shown()}>{({ row, story, summary }, i) =>
          <article data-story={headlineKey(row)}>
            <span class="daily-rank" data-level={story.heat}>{filter() && row.earlier ? '—' : String(filter() ? row.rank : i() + 1).padStart(2, '0')}</span>
            <div class="daily-story">
              <h3>
                <a href={row.url} title={storyTitle(story, row) !== row.title ? row.title : undefined} onClick={event => { event.preventDefault(); props.open(row.url) }}>
                  {story.update && t('Update · ')}{storyTitle(story, row)}
                  <Show when={!summary && !story.quote}><small>{row.feed === 'zhihu' ? t('View question') : t('View topic')} ↗</small></Show>
                </a>
              </h3>
              <Show when={summary && !story.quote}><p>{summary}</p></Show>
              <Show when={story.quote}>{quote => <p>
                <a class="daily-quote" href={quote().url} onClick={event => { event.preventDefault(); props.open(quote().url) }}>
                  {t('{0} excerpt', siteName(quoteSite(quote().url)!))} ↗
                </a> {quote().text}
              </p>}</Show>
              <div class="daily-meta">
                <For each={story.listings}>{listing =>
                  <a data-feed={listing.feed} href={listing.url} onClick={event => { event.preventDefault(); props.open(listing.url) }}>
                    {byline[listing.feed](listing)}
                    <Show when={listing.earlier}>{time => ' · ' + t('Rank at {0}', (issueDate(time()) === day() ? '' : date(time()) + ' ') + clock(time()))}</Show>
                    <Show when={listing.feed !== 'x' && !listing.hourly}>{' #'}{listing.rank}</Show>
                    <Show when={listing.tag}>{tag => <em class="daily-tag" data-tag={tag()}>{tags[tag()]}</em>}</Show>
                    <Show when={metric[listing.feed](listing)}>{value => <span> · {value()}</span>}</Show>
                  </a>
                }</For>
                <Show when={story.digest}>{digest =>
                  <span>{t('GPT summary')}
                    <Show when={digest().source}>{source =>
                      <> · <a href={source()} onClick={event => { event.preventDefault(); props.open(source()) }}>{t('View supporting source')} ↗</a></>
                    }</Show>
                  </span>
                }</Show>
                <Show when={!story.digest && story.translation && foreign(row)}><span>{t('Translated by GPT')}</span></Show>
                <button type="button" class="daily-explore" onClick={e => {
                  const card = e.currentTarget.closest('article')!
                  props.explore({ slot: current()!.slot, row, story, filter: filter(), scroll: scroller.scrollTop,
                    offset: card.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
                    keyword: keyword(), matchingSlots: matching() })
                }}>
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                    <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
                  </svg>
                  {t('Search related')}
                </button>
              </div>
            </div>
          </article>
        }</For>
        <Show when={stories().length}><footer class="daily-info">{filter() === 'x' ? t('Recent original posts ranked by engagement, relative performance and recency.')
          : filter() === 'zhihu' ? t('Zhihu hot list via 60s, supplemented by Zhihu’s hourly question ranking.')
          : filter() === 'zhihu_search' ? t('What people are searching for on Zhihu. Topics are search terms, not verified events.')
          : t('Top 100 new topics, prioritizing AI and technology. Source tabs also show previously covered items.')}</footer></Show>
      </div>
    </div>
    <Login />
  </section>
}
