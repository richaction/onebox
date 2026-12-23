import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { followed, parseAccounts, defaultAccounts, type Kind, type XItem } from '../core/xBrief'
import { locale, t } from '../i18n'
import type { DailyNews } from '../io/dailyNews'
import type { XBriefs } from '../io/xBrief'
import { createDialog, dialogButton } from './dialogKit'
import { Rich } from './RichText'

const kindLabels: Record<Kind, string> = { ai: t('AI first-hand'), tool: t('Open source and tools'), money: t('Ways to earn'),
  free: t('Free offers'), insight: t('Methods and opinions'), news: t('Industry news') }
const calendar = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' })
const moment = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

/** Edits the followed accounts, one per line. */
export function editXAccounts(x: XBriefs) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts', title: t('X accounts'),
    description: t('One account per line: @handle or a profile link. Changes apply from the next brief.'), onClose: () => dialog.close() })
  const input = document.createElement('textarea')
  input.rows = 14
  input.spellcheck = false
  input.setAttribute('aria-label', t('X accounts'))
  input.value = followed(untrack(x.accounts)).join('\n')
  const hint = document.createElement('p')
  hint.className = 'ob-field-hint'
  const count = () => {
    hint.removeAttribute('role')
    hint.textContent = t('{0} accounts', parseAccounts(input.value).handles.length)
  }
  input.oninput = count
  count()
  body.append(input, hint)
  footer.append(
    dialogButton(t('Restore defaults'), () => { input.value = defaultAccounts.join('\n'); count() }),
    dialogButton(t('Cancel'), () => dialog.close()),
    dialogButton(t('Save'), () => {
      const { handles, invalid } = parseAccounts(input.value)
      if (invalid.length || !handles.length) {
        hint.setAttribute('role', 'alert')
        hint.textContent = invalid.length ? t('Not an X account: {0}', invalid.slice(0, 3).join(', ')) : t('Keep at least one account.')
        return
      }
      x.follow(handles)
      dialog.close()
    }, 'primary'))
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
}

function Story(props: { item: XItem; rank: number; x: XBriefs; open: (url: string) => void }) {
  const [expanded, setExpanded] = createSignal(false)
  const [rated, setRated] = createSignal<1 | -1>()
  const link = (url: string) => (event: MouseEvent) => { event.preventDefault(); props.open(url) }
  const rate = (step: 1 | -1) => { setRated(step); props.x.rate(props.item, step) }
  const lead = () => props.item.posts[0]
  return <article data-x-post={lead().id}>
    <span class="daily-rank" data-level={props.rank <= 3 ? 3 : props.rank <= 10 ? 2 : 1}>{String(props.rank).padStart(2, '0')}</span>
    <div class="daily-story">
      <h3><a href={lead().url} onClick={link(lead().url)}>{props.item.title}</a></h3>
      <p><Rich text={props.item.overview} /></p>
      <button type="button" class="daily-toggle" aria-expanded={expanded() ? 'true' : 'false'} onClick={() => setExpanded(!expanded())}>
        {kindLabels[props.item.kind]} · @{lead().handle}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      <Show when={expanded()}>
        <div class="daily-discussion">
          <Show when={props.item.points.length}>
            <h4>{t('Key facts')}</h4>
            <ul><For each={props.item.points}>{point => <li><Rich text={point} /></li>}</For></ul>
          </Show>
          <Show when={props.item.reason}><h4>{t('Why it matters')}</h4><p>{props.item.reason}</p></Show>
          <Show when={props.item.action}><h4>{t('What you can do')}</h4><p>{props.item.action}</p></Show>
          <h4>{t('Original posts')}</h4>
          <For each={props.item.posts}>{post =>
            <blockquote class="x-original">{post.text}
              <footer>
                <span>{post.name} @{post.handle} · {moment.format(post.at)}
                  <Show when={post.likes}> · {t('{0} likes', post.likes.toLocaleString(locale))}</Show>
                  <Show when={(post.boost ?? 0) >= 2}> · {t('{0}× median engagement', post.boost!.toLocaleString(locale))}</Show> · </span>
                <a class="daily-source" href={post.url} onClick={link(post.url)}>{t('Original post')} ↗</a>
              </footer>
            </blockquote>
          }</For>
        </div>
        <div class="daily-meta">
          <span>{t('Summarized by GPT')}</span>
          <span class="x-rating">
            <Show when={!rated()} fallback={<span role="status">{rated() === 1 ? t('More from this account next time.') : t('Less from this account next time.')}</span>}>
              <button type="button" onClick={() => rate(1)}>{t('Useful')}</button>
              <button type="button" onClick={() => rate(-1)}>{t('Show less')}</button>
            </Show>
          </span>
        </div>
      </Show>
    </div>
  </article>
}

export function XBriefView(props: { x: XBriefs; news: DailyNews; visible: boolean; open: (url: string) => void }) {
  const x = untrack(() => props.x)
  const [chosen, setChosen] = createSignal<number>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  const current = createMemo(() => chosen() ? x.briefs().find(brief => brief.slot === chosen()) : x.latest())
  createEffect(() => props.visible && current()?.fetched, fetched => { if (fetched) x.markRead(fetched) })
  async function choose(slot: number) {
    setLoadFailed(false)
    try {
      await x.select(slot)
      setChosen(slot === x.latest()?.slot ? undefined : slot)
    } catch { setLoadFailed(true) }
  }
  return <>
    <Show when={x.storageError() || loadFailed()}>
      <div role="alert" class="daily-info">{t('Could not access the local news archive.')}</div>
    </Show>
    <Show when={current()}>{brief =>
      <div class="x-brief-heading">
        <span>{t('Past 24 hours · read {0} of {1} accounts', brief().read, brief().accounts)}</span>
        <select aria-label={t('Brief date')} value={String(brief().slot)} onChange={event => void choose(Number(event.currentTarget.value))}>
          <For each={x.slots().length ? x.slots() : [brief().slot]}>{slot => <option value={String(slot)}>{calendar.format(slot)}</option>}</For>
        </select>
      </div>
    }</Show>
    <Show when={x.status() === 'signedOut'}>
      <div class="daily-info daily-gpt" role="status">
        <Show when={props.news.digest.status() !== 'signingIn'} fallback={t('Waiting for ChatGPT sign-in…')}>
          <button type="button" onClick={props.news.digest.signIn}>{t('Sign in to ChatGPT for summaries')}</button>
        </Show>
      </div>
    </Show>
    <Show when={x.status() === 'failed'}>
      <div class="daily-info" role="status">{t('Latest brief unavailable.')} <button onClick={x.refresh}>{t('Retry')}</button></div>
    </Show>
    <Show when={!current() && x.status() === 'working'}><p>{t('Preparing the first X brief. This takes a few minutes.')}</p></Show>
    <Show when={current()}>{brief => <>
      <Show when={!brief().items.length}><p>{t('Nothing worth your time in the past 24 hours.')}</p></Show>
      <For each={brief().items}>{(item, i) => <Story item={item} rank={i() + 1} x={x} open={props.open} />}</For>
    </>}</Show>
  </>
}
