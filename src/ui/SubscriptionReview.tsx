import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import type { Source } from '../core/reader'
import type { Advice } from '../core/xFollowing'
import { locale, t } from '../i18n'
import type { Reader } from '../io/reader'
import { unfollowLimit, type Leaving } from '../io/xFollowing'
import { createDialog } from './dialogKit'
import { SignInPrompt, signInSite } from './SiteLogin'

const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const number = (value: number) => value.toLocaleString(locale)
const groups: { advice: Advice; label: string; hint: string }[] = [
  { advice: 'remove', label: t('Suggested to remove'), hint: t('Low score, no posts for over 45 days, or weak and never opened by you.') },
  { advice: 'consider', label: t('Worth a look'), hint: t('A middling week. Look before you decide.') },
  { advice: 'quiet', label: t('Quiet this week'), hint: t('No posts in seven days. That alone is no reason to leave.') },
  { advice: 'unknown', label: t('Not scored'), hint: t('Could not be read. The account may be private, or the public service missed it. Onebox tries again.') },
  { advice: 'keep', label: t('Suggested to keep'), hint: t('Good score, or marked by you to keep.') },
]
const states: Record<Leaving, string> = { waiting: t('Waiting'), working: t('Unfollowing…'), done: t('Unfollowed'), missing: t('Profile unavailable'), failed: t('Not confirmed') }

/** What the reader's own X session was asked to do, and why it stopped. */
export function FollowingNotice(props: { reader: Reader }) {
  const mine = untrack(() => props.reader.x)
  const message = () => {
    const problem = mine.problem()
    return !problem || signInSite(problem) ? undefined
      : problem === 'x-unfollow-failed' ? t('X did not confirm the last account, so Onebox stopped. Check it on X before you go on.') : problem
  }
  return <>
    <Show when={mine.problem() && signInSite(mine.problem())}>
      <SignInPrompt site="x" reason={t('Sign in to X so that Onebox can read whom you follow.')} onDone={() => void mine.sync()} />
    </Show>
    <Show when={message()}>{text => <p class="daily-info" role="alert">{text()}</p>}</Show>
  </>
}

function details(account: Source) {
  const row = account.score
  const parts = []
  if (row?.state === 'scored') {
    parts.push(account.handle ? t('{0} posts in 7 days', number(row.posts ?? 0)) : t('{0} posts in 30 days', number(row.posts ?? 0)))
    if (account.handle) parts.push(t('typical engagement {0}', number(row.typical ?? 0)))
    if (row.quality === undefined) parts.push(t('numbers only, not judged by GPT'))
    if (row.ads) parts.push(t('{0} ads', row.ads))
  } else if (row?.latest) parts.push(t('Last post on {0}', date.format(row.latest)))
  if (account.ignored) parts.push(t('not opened for a month, {0} unread', number(account.unread)))
  if (account.followers) parts.push(t('{0} followers', number(account.followers)))
  return parts.join(' · ')
}

/** `x` shows whom the reader follows on X, to choose subscriptions from or to leave them there. Otherwise it is about the subscriptions, and X is not touched. */
function Review(props: { reader: Reader; x: boolean; open: (url: string) => void; close: () => void }) {
  const mine = untrack(() => props.reader.x)
  const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = createSignal(false)
  const [chosen, setChosen] = createSignal<Advice | undefined>(untrack(() => props.x) ? 'keep' : undefined)
  const reader = untrack(() => props.reader)
  const x = untrack(() => props.x)
  const all = x ? reader.followed : reader.sources
  const subscribed = createMemo(() => new Set(reader.sources().map(row => row.id)))
  const [adding, setAdding] = createSignal<ReadonlySet<string>>(new Set())
  const [problem, setProblem] = createSignal('')
  const add = async (row: Source) => {
    setAdding(ids => new Set([...ids, row.id]))
    setProblem('')
    try { await reader.subscribe(row.page) } catch { setProblem(t('Could not subscribe to {0}. Try again.', row.name)) }
    setAdding(ids => new Set([...ids].filter(id => id !== row.id)))
  }
  // The weakest first where the reader may want to leave, the best first where they stay.
  const sorted = createMemo(() => new Map(groups.map(({ advice }) => [advice, all().filter(row => row.advice === advice)
    .sort((a, b) => ((a.score?.score ?? 0) - (b.score?.score ?? 0)) * (advice === 'keep' ? -1 : 1) || (a.score?.latest ?? 0) - (b.score?.latest ?? 0))])))
  const shown = createMemo(() => groups.find(group => group.advice === chosen()) ?? groups.find(group => sorted().get(group.advice)?.length) ?? groups[0])
  const rows = () => sorted().get(shown().advice) ?? []
  const chosenRows = createMemo(() => all().filter(row => picked().has(row.id)))
  const names = () => x ? chosenRows().flatMap(row => row.handle ?? []) : []
  const pick = (id: string, on: boolean) => setPicked(old => {
    const next = new Set(old)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })
  const measured = () => all().filter(row => row.score && row.score.state !== 'unreadable').length
  const busy = () => !!mine.work()
  const open = () => mine.list()?.scores.filter(row => row.open).length ?? 0
  const link = (page: string) => (event: MouseEvent) => { event.preventDefault(); props.close(); props.open(page) }
  const leave = () => {
    const now = names().slice(0, unfollowLimit)
    setAsking(false)
    // What could not be left stays ticked.
    if (x) void mine.unfollow(now)
    else void reader.unsubscribe(chosenRows().map(row => row.id))
  }
  return <>
    <div class="follow-status">
      <span role="status">
        <Show when={mine.work()} fallback={t('{0} accounts, {1} with a result for the past week', number(all().length), number(measured()))}>
          {work => <>{work().kind === 'list' ? t('Reading your following list: {0}', number(work().done))
            : work().kind === 'scores' ? t('Scoring {0} of {1}. You can close this window.', number(work().done), number(work().total ?? 0))
              : t('Unfollowing {0} of {1}. Keep Onebox open.', number(work().done), number(work().total ?? 0))}</>}
        </Show>
      </span>
      <Show when={x}><Show when={busy()} fallback={<>
        <button type="button" onClick={() => void mine.sync()}>{t('Update list from X')}</button>
        <button type="button" onClick={() => void mine.rate(true)}>{t('Score again')}</button>
      </>}>
        <Show when={mine.work()?.kind !== 'list'}><button type="button" onClick={mine.stop}>{t('Stop')}</button></Show>
      </Show></Show>
    </div>
    <Show when={x}><FollowingNotice reader={reader} /></Show>
    <Show when={problem()}><p class="daily-info" role="alert">{problem()}</p></Show>
    <Show when={x && open()}>{count => <p class="daily-info" role="status">{t('{0} accounts are scored by numbers alone, because GPT was not available. None of them is suggested for removal. GPT adds its part once ChatGPT is signed in.', number(count()))}</p>}</Show>
    <nav class="follow-groups">
      <For each={groups}>{group =>
        <button type="button" aria-pressed={shown().advice === group.advice ? 'true' : 'false'} disabled={!sorted().get(group.advice)?.length}
          onClick={() => setChosen(group.advice)}>{group.label} <span>{number(sorted().get(group.advice)?.length ?? 0)}</span></button>
      }</For>
    </nav>
    <div class="follow-hint">
      <span>{shown().hint}</span>
      <Show when={rows().length && shown().advice !== 'keep' && !x}>
        <button type="button" onClick={() => {
          const all = rows().every(row => picked().has(row.id))
          setPicked(old => {
            const next = new Set(old)
            for (const { id } of rows()) if (all) next.delete(id); else next.add(id)
            return next
          })
        }}>{rows().every(row => picked().has(row.id)) ? t('Select none') : t('Select all {0}', rows().length)}</button>
      </Show>
    </div>
    <ul class="follow-list">
      <For each={rows()} keyed={row => row.id}>{row => {
        const state = () => mine.leaving()[(row().handle ?? '').toLowerCase()]
        return <li>
          <input type="checkbox" aria-label={x ? t('Unfollow @{0}', row().handle) : t('Unsubscribe from {0}', row().name)} checked={picked().has(row().id)} disabled={mine.work()?.kind === 'unfollow'}
            onChange={event => pick(row().id, event.currentTarget.checked)} />
          <b class="x-score" data-level={row().score?.score === undefined ? '' : row().score!.score! >= 60 ? 'high' : row().score!.score! < 40 ? 'low' : ''}>{row().score?.score ?? '–'}</b>
          <div>
            <a href={row().page} onClick={event => link(row().page)(event)}><strong>{row().name}</strong> {row().handle ? '@' + row().handle : t('Feed')}</a>
            <Show when={row().score?.reason || row().description}>{text => <p>{text()}</p>}</Show>
            <span>{details(row())}</span>
          </div>
          <Show when={state()} fallback={<Show when={x} fallback={
            <button type="button" class="ob-button" onClick={() => { const keep = !row().keep; void reader.keep(row().id, keep); if (keep) pick(row().id, false) }}>
              {row().keep ? t('Undo keep') : t('Keep')}</button>}>
            <button type="button" class="ob-button" disabled={adding().has(row().id) || subscribed().has(row().id)} onClick={() => void add(row())}>
              {subscribed().has(row().id) ? t('Subscribed') : adding().has(row().id) ? t('Adding…') : t('Subscribe')}</button>
          </Show>}>
            {value => <span class="x-settled" data-state={value()}>{states[value()]}</span>}
          </Show>
        </li>
      }}</For>
    </ul>
    <footer class="ob-dialog-footer">
      <Show when={asking()} fallback={<>
        <button type="button" class="ob-button" onClick={props.close}>{t('Close')}</button>
        <button type="button" class="ob-button ob-button-primary" disabled={!chosenRows().length || busy()} onClick={() => setAsking(true)}>
          {x ? chosenRows().length ? t('Unfollow {0} on X…', chosenRows().length) : t('Unfollow on X…') : chosenRows().length ? t('Unsubscribe from {0}…', chosenRows().length) : t('Unsubscribe…')}</button>
      </>}>
        <p class="follow-confirm" role="alert">
          <Show when={x} fallback={<><strong>{t('Unsubscribe from {0} accounts?', chosenRows().length)}</strong>{' '}{chosenRows().map(row => row.name).join(', ')}
            <span>{t('They leave Onebox with their posts. Whom you follow on X stays as it is.')}</span></>}>
            <strong>{t('Unfollow {0} accounts on X?', Math.min(names().length, unfollowLimit))}</strong>{' '}
            {names().slice(0, unfollowLimit).map(name => '@' + name).join(' ')}
            <span>{t('This changes your X account and cannot be undone here. Onebox presses X\'s own button for one account after another, with pauses. X does not allow bulk unfollowing by tools and may restrict accounts that do it often.')}
              <Show when={names().length > unfollowLimit}>{' '}{t('At most {0} at a time. The others stay selected.', unfollowLimit)}</Show></span>
          </Show>
        </p>
        <button type="button" class="ob-button" onClick={() => setAsking(false)}>{t('Cancel')}</button>
        <button type="button" class="ob-button follow-leave" disabled={busy()} onClick={leave}>{x ? t('Unfollow') : t('Unsubscribe')}</button>
      </Show>
    </footer>
  </>
}

function show(reader: Reader, x: boolean, open: (url: string) => void) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts follow-review', title: x ? t('Choose from whom you follow on X') : t('Scores and clean-up'),
    description: x ? t('Only accounts you subscribe to here are read. The scores are of the day you asked for them.')
      : t('Scores the past seven days, or thirty for feeds: 45 quality judged by GPT, 25 response for the account\'s size, 20 how regularly it posts, 10 substance. You decide who stays.'),
    onClose: () => dialog.close() })
  footer.remove()
  const dispose = render(() => <Review reader={reader} x={x} open={open} close={() => dialog.close()} />, body)
  dialog.onclose = () => { dispose(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
}

/** Shows how the subscriptions did lately. The reader picks which ones to leave. */
export const showSubscriptionReview = (reader: Reader, open: (url: string) => void) => show(reader, false, open)
/** Shows whom the reader follows on X, the best first, to subscribe to some of them. */
export const showFollowedOnX = (reader: Reader, open: (url: string) => void) => show(reader, true, open)
