import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { allStories, boardOrder, feeds, hours, quoteSite, topicSummary, type Feed, type Headline, type Topic } from '../core/dailyNews'
import { locale, t } from '../i18n'
import { defaultAccounts, parseAccounts, type DailyNews } from '../io/dailyNews'
import ContextMenu, { type ContextAction } from './ContextMenu'
import { createSiteLogin } from './SiteLogin'
import './dailyNews.css'

const label = (hour: number) => hour === 8 ? t('Morning brief') : hour === 12 ? t('Midday brief') : t('Evening brief')
const publisher = { x: t('X highlights'), zhihu: t('Zhihu Hot') }
const date = (slot: number) => new Date(slot).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
const clock = (timestamp: number) => new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })

function metric(row: Headline) {
  if (row.feed === 'zhihu') return [row.heatLabel, row.newViews && t('{0} new views', row.newViews.toLocaleString(locale)),
    row.answers && t('{0} answers', row.answers.toLocaleString(locale))].filter(Boolean).join(' · ')
  return [row.published && date(row.published) + ' ' + clock(row.published),
    row.likes && t('{0} likes', row.likes.toLocaleString(locale)),
    row.reposts && t('{0} reposts', row.reposts.toLocaleString(locale)),
    row.boost && t('{0}× median engagement', row.boost.toFixed(1))].filter(Boolean).join(' · ')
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
  const current = () => news.editions().find(e => e.slot === chosen()) ?? news.editions()[0]
  const days = () => [...new Set(news.editions().map(e => date(e.slot)))]
  const day = () => current() ? date(current().slot) : ''
  const counts = createMemo(() => {
    const edition = current()
    const totals = { x: 0, zhihu: 0 }
    for (const story of allStories(edition)) for (const row of story.listings) totals[row.feed]++
    return { ...totals, combined: edition?.stories.length ?? 0,
      candidates: feeds.reduce((sum, feed) => sum + (edition?.candidates?.[feed] ?? 0), 0) }
  })
  const stories = createMemo(() => {
    const feed = filter()
    const rows = (feed ? allStories(current()) : current()?.stories ?? []).flatMap(story => {
      const row = feed ? story.listings.find(item => item.feed === feed) : story.listings[0]
      return row ? [{ story, row, summary: topicSummary(story, row) }] : []
    })
    return feed ? rows.sort((a, b) => boardOrder(a.row, b.row)) : rows
  })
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
    if (!news.busy()) items.push({ label: t('Refresh trends'), run: news.refresh })
    if (news.digest.status() === 'failed') items.push({ label: t('Generate missing summaries'), run: news.digest.retry })
    return items
  }
  const slot = createMemo(() => current()?.slot)
  createEffect(() => [slot(), filter()] as const, ([slot]) => {
    if (slot) {
      setChosen(slot)
      scroller.scrollTop = resume?.slot === slot ? resume.scroll : 0
      resume = undefined
    }
  })
  createEffect(() => props.visible && current()?.fetched, fetched => {
    if (fetched) news.markRead(fetched)
  })
  return <section class="daily-news" aria-label={t('Daily news')}>
    <header class="sources-heading">
      <button type="button" onClick={props.back} aria-label={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{t('Daily news')}</strong>
      <Show when={news.unread() && current() !== news.editions()[0]}>
        <button class="source-updates" onClick={() => setChosen(news.editions()[0].slot)}>{t('Latest brief')} ↑</button>
      </Show>
      <Show when={current() === news.editions()[0]}>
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
        <nav class="source-tabs">
          <For each={hours}>{hour => {
            const edition = () => news.editions().find(e => date(e.slot) === day() && new Date(e.slot).getHours() === hour)
            return <button disabled={!edition()} aria-pressed={!!edition() && current() === edition() ? 'true' : 'false'}
              onClick={() => setChosen(edition()!.slot)}>{label(hour)} <span>{String(hour).padStart(2, '0')}:00</span></button>
          }}</For>
          <Show when={current()}>
            <select aria-label={t('Brief date')} value={day()} onChange={e => setChosen(news.editions().find(b => date(b.slot) === e.currentTarget.value)!.slot)}>
              <For each={days()}>{value => <option value={value}>{value}</option>}</For>
            </select>
          </Show>
        </nav>
        <div class="daily-filters">
          <For each={[undefined, ...feeds]}>{feed =>
            <button type="button" data-feed={feed} aria-pressed={filter() === feed ? 'true' : 'false'}
              onClick={() => setFilter(feed)}>{feed ? publisher[feed] : t('Top trends')}
              <Show when={current()}> <span>{String(feed ? counts()[feed] : counts().combined)}</span></Show>
            </button>
          }</For>
          <Show when={current() && !news.busy()}>
            <span class="daily-info">
              <Show when={counts().candidates}>{t('{0} candidates', counts().candidates)} · </Show>
              {t('Fetched at {0}', clock(current().fetched))}
            </span>
          </Show>
          <Show when={news.busy()}><span class="source-reading" role="status">{t('Fetching news…')}</span></Show>
        </div>
        <Show when={!news.busy() && (news.failed() || (current() === news.editions()[0] && current()?.missing.length))}>
          <div class="daily-info" role="status">
            {news.failed() ? t('Latest brief unavailable.') : t('Unavailable now · {0}', current().missing.map(f => publisher[f]).join(' / '))}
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
        <Show when={current() && !stories().length && !news.busy()}><p>{t('No new stories this time.')}</p></Show>
        <For each={stories()}>{({ row, story, summary }, i) =>
          <article>
            <span class="daily-rank" data-level={story.heat}>{filter() && row.earlier ? '—' : String(filter() ? row.rank : i() + 1).padStart(2, '0')}</span>
            <div class="daily-story">
              <h3>
                <a href={row.url} title={story.digest ? row.title : undefined} onClick={event => { event.preventDefault(); props.open(row.url) }}>
                  {story.update && t('Update · ')}{story.digest?.title ?? row.title}
                  <Show when={!summary && !story.quote}><small>{row.feed === 'zhihu' ? t('View question') : t('View topic')} ↗</small></Show>
                </a>
              </h3>
              <Show when={summary && !story.quote}><p>{summary}</p></Show>
              <Show when={story.quote}>{quote => <p>
                <a class="daily-quote" href={quote().url} onClick={event => { event.preventDefault(); props.open(quote().url) }}>
                  {t('{0} excerpt', quoteSite(quote().url) === 'x' ? 'X' : t('Zhihu'))} ↗
                </a> {quote().text}
              </p>}</Show>
              <div class="daily-meta">
                <For each={story.listings}>{listing =>
                  <a data-feed={listing.feed} href={listing.url} onClick={event => { event.preventDefault(); props.open(listing.url) }}>
                    {listing.feed === 'x' ? 'X · @' + listing.url.split('/')[3] : listing.hourly ? t('Zhihu hourly') : publisher.zhihu}
                    <Show when={listing.earlier}>{time => ' · ' + t('Rank at {0}', (date(time()) === day() ? '' : date(time()) + ' ') + clock(time()))}</Show>
                    <Show when={listing.feed === 'zhihu' && !listing.hourly}>{' #'}{listing.rank}</Show>
                    <Show when={metric(listing)}>{value => <span> · {value()}</span>}</Show>
                  </a>
                }</For>
                <Show when={story.digest}>{digest =>
                  <span>{t('GPT summary')}
                    <Show when={digest().source}>{source =>
                      <> · <a href={source()} onClick={event => { event.preventDefault(); props.open(source()) }}>{t('View supporting source')} ↗</a></>
                    }</Show>
                  </span>
                }</Show>
                <button type="button" class="daily-explore" onClick={() => props.explore({ slot: current().slot, row, story, filter: filter(), scroll: scroller.scrollTop })}>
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
          : t('Top 100 new topics, prioritizing AI and technology. Source tabs also show previously covered items.')}</footer></Show>
      </div>
    </div>
    <Login />
  </section>
}
