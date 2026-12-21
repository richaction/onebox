import { createEffect, createSignal, For, Show, untrack } from 'solid-js'
import { domestic, hours, type Feed } from '../core/dailyNews'
import { locale, t } from '../i18n'
import type { DailyNews } from '../io/dailyNews'
import './dailyNews.css'

const label = (hour: number) => hour === 8 ? t('Morning brief') : hour === 12 ? t('Midday brief') : t('Evening brief')
const publisher: Record<Feed, string> = {
  baidu: t('Baidu Hot'), china: t('China News Service'), world: t('China News Service'), rfi: 'RFI', bbc: 'BBC',
}
const date = (slot: number) => new Date(slot).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
const clock = (timestamp: number) => new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })

export default function DailyNewsPanel(props: {
  news: DailyNews
  visible: boolean
  back: () => void
  open: (url: string) => void
}) {
  const news = untrack(() => props.news)
  const [chosen, setChosen] = createSignal<number>()
  const current = () => news.editions().find(e => e.slot === chosen()) ?? news.editions()[0]
  const days = () => [...new Set(news.editions().map(e => date(e.slot)))]
  const day = () => current() ? date(current().slot) : ''
  let scroller!: HTMLDivElement
  createEffect(() => current()?.slot, slot => {
    if (slot) {
      setChosen(slot)
      scroller.scrollTop = 0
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
    </header>
    <div class="daily-scroll" ref={scroller}>
      <div class="daily-body">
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
        <Show when={news.busy()}><div class="source-reading" role="status">{t('Fetching news…')}</div></Show>
        <Show when={!news.busy() && (news.failed() || (current() === news.editions()[0] && current()?.missing.length))}>
          <div class="daily-info" role="status">
            {news.failed() ? t('Latest brief unavailable.') : t('Some feeds are unavailable.')}
            <button onClick={news.retry}>{t('Retry')}</button>
          </div>
        </Show>
        <Show when={current()}>{edition => <>
          <div class="daily-info">{t('Fetched at {0}', date(edition().fetched) + ' ' + clock(edition().fetched))} · {t('Heat reflects source rank, coverage and recency.')}</div>
          <Show when={!edition().stories.length}><p>{t('No new stories this time.')}</p></Show>
          <For each={[true, false]}>{local => {
            const stories = () => edition().stories.filter(row => domestic(row.feed) === local)
            return <Show when={stories().length}>
              <h2>{local ? t('Domestic feeds') : t('International feeds')}</h2>
              <For each={stories()}>{row => <article>
                <h3>
                  <span class="daily-heat" data-level={row.heat}>{row.heat === 3 ? t('Top story') : row.heat === 2 ? t('Trending') : t('On the radar')}</span>
                  <a href={row.url} onClick={event => { event.preventDefault(); props.open(row.url) }}>
                    {row.update && t('Update · ')}{row.title}
                  </a>
                </h3>
                <p>{row.summary}</p>
                <div class="daily-info">{publisher[row.feed]}
                  {row.published && ' · ' + date(row.published) + ' ' + clock(row.published)}
                  {row.index && ' · ' + t('Search index {0}', row.index.toLocaleString(locale))}
                  {row.coverage > 1 && ' · ' + t('{0} sources', row.coverage)}
                </div>
              </article>}</For>
            </Show>
          }}</For>
        </>}</Show>
      </div>
    </div>
  </section>
}
