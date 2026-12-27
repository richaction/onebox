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
      <SignInPrompt site="x" reason={t('Sign in to X so that Onebox can read whom you follow.')} onDone={() => void mine.connect()} />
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

function Review(props: { reader: Reader; open: (url: string) => void; close: () => void }) {
  const mine = untrack(() => props.reader.x)
  const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = createSignal(false)
  const [chosen, setChosen] = createSignal<Advice>()
  const reader = untrack(() => props.reader)
  // The weakest first where the reader may want to leave, the best first where they stay.
  const sorted = createMemo(() => new Map(groups.map(({ advice }) => [advice, reader.sources().filter(row => row.advice === advice)
    .sort((a, b) => ((a.score?.score ?? 0) - (b.score?.score ?? 0)) * (advice === 'keep' ? -1 : 1) || (a.score?.latest ?? 0) - (b.score?.latest ?? 0))])))
  const shown = createMemo(() => groups.find(group => group.advice === chosen()) ?? groups.find(group => sorted().get(group.advice)?.length) ?? groups[0])
  const rows = () => sorted().get(shown().advice) ?? []
  const chosenRows = createMemo(() => reader.sources().filter(row => picked().has(row.id)))
  const names = () => chosenRows().flatMap(row => row.handle ?? [])
  const feeds = () => chosenRows().filter(row => !row.handle)
  const pick = (id: string, on: boolean) => setPicked(old => {
    const next = new Set(old)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })
  const measured = () => reader.sources().filter(row => row.score && row.score.state !== 'unreadable').length
  const busy = () => !!mine.work()
  const open = () => mine.list()?.scores.filter(row => row.open).length ?? 0
  const link = (page: string) => (event: MouseEvent) => { event.preventDefault(); props.close(); props.open(page) }
  const leave = () => {
    const now = names().slice(0, unfollowLimit)
    setAsking(false)
    const gone = feeds().map(row => row.id)
    if (gone.length) void reader.unsubscribe(gone)
    // What could not be left stays ticked.
    if (now.length) void mine.unfollow(now)
  }
  return <>
    <div class="follow-status">
      <span role="status">
        <Show when={mine.work()} fallback={t('{0} accounts, {1} with a result for the past week', number(reader.sources().length), number(measured()))}>
          {work => <>{work().kind === 'list' ? t('Reading your following list: {0}', number(work().done))
            : work().kind === 'scores' ? t('Scoring {0} of {1}. You can close this window.', number(work().done), number(work().total ?? 0))
              : t('Unfollowing {0} of {1}. Keep Onebox open.', number(work().done), number(work().total ?? 0))}</>}
        </Show>
      </span>
      <Show when={busy()} fallback={<>
        <button type="button" onClick={() => void mine.connect()}>{t('Update list from X')}</button>
        <button type="button" onClick={() => void mine.rate(true)}>{t('Score again')}</button>
      </>}>
        <Show when={mine.work()?.kind !== 'list'}><button type="button" onClick={mine.stop}>{t('Stop')}</button></Show>
      </Show>
    </div>
    <FollowingNotice reader={reader} />
    <Show when={open()}>{count => <p class="daily-info" role="status">{t('{0} accounts are scored by numbers alone, because GPT was not available. None of them is suggested for removal. GPT adds its part once ChatGPT is signed in.', number(count()))}</p>}</Show>
    <nav class="follow-groups">
      <For each={groups}>{group =>
        <button type="button" aria-pressed={shown().advice === group.advice ? 'true' : 'false'} disabled={!sorted().get(group.advice)?.length}
          onClick={() => setChosen(group.advice)}>{group.label} <span>{sorted().get(group.advice)?.length ?? 0}</span></button>
      }</For>
    </nav>
    <div class="follow-hint">
      <span>{shown().hint}</span>
      <Show when={rows().length && shown().advice !== 'keep'}>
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
          <input type="checkbox" aria-label={row().handle ? t('Unfollow @{0}', row().handle) : t('Unsubscribe from {0}', row().name)} checked={picked().has(row().id)} disabled={mine.work()?.kind === 'unfollow'}
            onChange={event => pick(row().id, event.currentTarget.checked)} />
          <b class="x-score" data-level={row().score?.score === undefined ? '' : row().score!.score! >= 60 ? 'high' : row().score!.score! < 40 ? 'low' : ''}>{row().score?.score ?? '–'}</b>
          <div>
            <a href={row().page} onClick={event => link(row().page)(event)}><strong>{row().name}</strong> {row().handle ? '@' + row().handle : t('Feed')}</a>
            <Show when={row().score?.reason || row().description}>{text => <p>{text()}</p>}</Show>
            <span>{details(row())}</span>
          </div>
          <Show when={state()} fallback={
            <button type="button" class="ob-button" onClick={() => { const keep = !row().keep; void reader.keep(row(), keep); if (keep) pick(row().id, false) }}>
              {row().keep ? t('Undo keep') : t('Keep')}</button>}>
            {value => <span class="x-settled" data-state={value()}>{states[value()]}</span>}
          </Show>
        </li>
      }}</For>
    </ul>
    <footer class="ob-dialog-footer">
      <Show when={asking()} fallback={<>
        <button type="button" class="ob-button" onClick={props.close}>{t('Close')}</button>
        <button type="button" class="ob-button ob-button-primary" disabled={!chosenRows().length || busy()} onClick={() => setAsking(true)}>
          {chosenRows().length ? t('Remove {0}…', chosenRows().length) : t('Remove…')}</button>
      </>}>
        <p class="follow-confirm" role="alert">
          <Show when={feeds().length}><strong>{t('Unsubscribe from {0} feeds?', feeds().length)}</strong>{' '}{feeds().map(row => row.name).join(', ')}{' '}</Show>
          <Show when={names().length}>
            <strong>{t('Unfollow {0} accounts on X?', Math.min(names().length, unfollowLimit))}</strong>{' '}
            {names().slice(0, unfollowLimit).map(name => '@' + name).join(' ')}
            <span>{t('This changes your X account and cannot be undone here. Onebox presses X\'s own button for one account after another, with pauses. X does not allow bulk unfollowing by tools and may restrict accounts that do it often.')}
              <Show when={names().length > unfollowLimit}>{' '}{t('At most {0} at a time. The others stay selected.', unfollowLimit)}</Show></span>
          </Show>
        </p>
        <button type="button" class="ob-button" onClick={() => setAsking(false)}>{t('Cancel')}</button>
        <button type="button" class="ob-button follow-leave" disabled={busy()} onClick={leave}>{names().length ? t('Unfollow') : t('Unsubscribe')}</button>
      </Show>
    </footer>
  </>
}

/** Shows how the subscriptions did lately. The reader picks which ones to leave. */
export function showSubscriptionReview(reader: Reader, open: (url: string) => void) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts follow-review', title: t('Scores and clean-up'),
    description: t('Scores the past seven days: 45 quality judged by GPT, 25 response for the account\'s size, 20 how regularly it posts, 10 substance. You decide who stays.'),
    onClose: () => dialog.close() })
  footer.remove()
  const dispose = render(() => <Review reader={reader} open={open} close={() => dialog.close()} />, body)
  dialog.onclose = () => { dispose(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
}
