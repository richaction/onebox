import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import { advise, type Advice, type Followed, type WeekScore } from '../core/xFollowing'
import { locale, t } from '../i18n'
import type { XBriefs } from '../io/xBrief'
import { unfollowLimit, type Leaving } from '../io/xFollowing'
import { createDialog } from './dialogKit'
import { SignInPrompt, signInSite } from './SiteLogin'

const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const number = (value: number) => value.toLocaleString(locale)
const groups: { advice: Advice; label: string; hint: string }[] = [
  { advice: 'remove', label: t('Suggested to remove'), hint: t('Low score, or no posts for over 45 days.') },
  { advice: 'consider', label: t('Worth a look'), hint: t('A middling week. Look before you decide.') },
  { advice: 'quiet', label: t('Quiet this week'), hint: t('No posts in seven days. That alone is no reason to leave.') },
  { advice: 'unknown', label: t('Not scored'), hint: t('Could not be read. The account may be private, or the public service missed it. Onebox tries again.') },
  { advice: 'keep', label: t('Suggested to keep'), hint: t('Good score, or marked by you to keep.') },
]
const states: Record<Leaving, string> = { waiting: t('Waiting'), working: t('Unfollowing…'), done: t('Unfollowed'), missing: t('Profile unavailable'), failed: t('Not confirmed') }

/** What the reader's own X session was asked to do, and why it stopped. */
export function FollowingNotice(props: { x: XBriefs }) {
  const mine = untrack(() => props.x.mine)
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

function details(account: Followed, row?: WeekScore) {
  const parts = []
  if (row?.state === 'scored') {
    parts.push(t('{0} posts in 7 days', number(row.posts ?? 0)), t('typical engagement {0}', number(row.typical ?? 0)))
    if (row.quality === undefined) parts.push(t('numbers only, not judged by GPT'))
    if (row.ads) parts.push(t('{0} ads', row.ads))
  } else if (row?.latest) parts.push(t('Last post on {0}', date.format(row.latest)))
  if (account.followers) parts.push(t('{0} followers', number(account.followers)))
  return parts.join(' · ')
}

function Review(props: { x: XBriefs; open: (url: string) => void; close: () => void }) {
  const mine = untrack(() => props.x.mine)
  const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = createSignal(false)
  const [chosen, setChosen] = createSignal<Advice>()
  const key = (handle: string) => handle.toLowerCase()
  const sorted = createMemo(() => {
    const list = mine.list()
    const scores = new Map(list?.scores.map(row => [key(row.handle), row]))
    const now = Date.now()
    const rows = (list?.accounts ?? []).map(account => {
      const row = scores.get(key(account.handle))
      return { account, row, advice: advise(account, row, now) }
    })
    // The weakest first where the reader may want to leave, the best first where they stay.
    return new Map(groups.map(({ advice }) => [advice, rows.filter(row => row.advice === advice)
      .sort((a, b) => ((a.row?.score ?? 0) - (b.row?.score ?? 0)) * (advice === 'keep' ? -1 : 1) || (a.row?.latest ?? 0) - (b.row?.latest ?? 0))]))
  })
  const shown = createMemo(() => groups.find(group => group.advice === chosen()) ?? groups.find(group => sorted().get(group.advice)?.length) ?? groups[0])
  const rows = () => sorted().get(shown().advice) ?? []
  const names = createMemo(() => mine.list()?.accounts.filter(row => picked().has(key(row.handle))).map(row => row.handle) ?? [])
  const pick = (handle: string, on: boolean) => setPicked(old => {
    const next = new Set(old)
    if (on) next.add(key(handle))
    else next.delete(key(handle))
    return next
  })
  const measured = () => mine.list()?.scores.filter(row => row.state !== 'unreadable').length ?? 0
  const busy = () => !!mine.work()
  const open = () => mine.list()?.scores.filter(row => row.open).length ?? 0
  const link = (handle: string) => (event: MouseEvent) => { event.preventDefault(); props.close(); props.open('https://x.com/' + handle) }
  const leave = () => {
    const now = names().slice(0, unfollowLimit)
    setAsking(false)
    void mine.unfollow(now).then(() => {
      // What could not be left stays ticked.
      const left = new Set(mine.list()?.accounts.map(row => key(row.handle)))
      setPicked(old => new Set([...old].filter(handle => left.has(handle))))
    })
  }
  return <>
    <div class="follow-status">
      <span role="status">
        <Show when={mine.work()} fallback={t('{0} accounts, {1} with a result for the past week', number(mine.list()?.accounts.length ?? 0), number(measured()))}>
          {work => <>{work().kind === 'list' ? t('Reading your following list: {0}', number(work().done))
            : work().kind === 'scores' ? t('Scoring {0} of {1}. You can close this window.', number(work().done), number(work().total ?? 0))
              : t('Unfollowing {0} of {1}. Keep Onebox open.', number(work().done), number(work().total ?? 0))}</>}
        </Show>
      </span>
      <Show when={busy()} fallback={<>
        <button type="button" onClick={() => void mine.connect()}>{t('Update list')}</button>
        <button type="button" onClick={() => void mine.rate(true)}>{t('Score again')}</button>
      </>}>
        <Show when={mine.work()?.kind !== 'list'}><button type="button" onClick={mine.stop}>{t('Stop')}</button></Show>
      </Show>
    </div>
    <FollowingNotice x={props.x} />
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
          const all = rows().every(row => picked().has(key(row.account.handle)))
          setPicked(old => {
            const next = new Set(old)
            for (const { account } of rows()) if (all) next.delete(key(account.handle)); else next.add(key(account.handle))
            return next
          })
        }}>{rows().every(row => picked().has(key(row.account.handle))) ? t('Select none') : t('Select all {0}', rows().length)}</button>
      </Show>
    </div>
    <ul class="follow-list">
      <For each={rows()} keyed={row => row.account.handle}>{row => {
        const handle = () => row().account.handle
        const state = () => mine.leaving()[key(handle())]
        return <li>
          <input type="checkbox" aria-label={t('Unfollow @{0}', handle())} checked={picked().has(key(handle()))} disabled={mine.work()?.kind === 'unfollow'}
            onChange={event => pick(handle(), event.currentTarget.checked)} />
          <b class="x-score" data-level={row().row?.score === undefined ? '' : row().row!.score! >= 60 ? 'high' : row().row!.score! < 40 ? 'low' : ''}>{row().row?.score ?? '–'}</b>
          <div>
            <a href={'https://x.com/' + handle()} onClick={event => link(handle())(event)}><strong>{row().account.name || handle()}</strong> @{handle()}</a>
            <Show when={row().row?.reason || row().account.description}>{text => <p>{text()}</p>}</Show>
            <span>{details(row().account, row().row)}</span>
          </div>
          <Show when={state()} fallback={
            <button type="button" class="ob-button" onClick={() => { mine.keep(handle(), !row().account.keep); if (!row().account.keep) pick(handle(), false) }}>
              {row().account.keep ? t('Undo keep') : t('Keep')}</button>}>
            {value => <span class="x-settled" data-state={value()}>{states[value()]}</span>}
          </Show>
        </li>
      }}</For>
    </ul>
    <footer class="ob-dialog-footer">
      <Show when={asking()} fallback={<>
        <button type="button" class="ob-button" onClick={props.close}>{t('Close')}</button>
        <button type="button" class="ob-button ob-button-primary" disabled={!names().length || busy()} onClick={() => setAsking(true)}>
          {names().length ? t('Unfollow {0} on X…', names().length) : t('Unfollow on X…')}</button>
      </>}>
        <p class="follow-confirm" role="alert">
          <strong>{t('Unfollow {0} accounts on X?', Math.min(names().length, unfollowLimit))}</strong>{' '}
          {names().slice(0, unfollowLimit).map(name => '@' + name).join(' ')}
          <span>{t('This changes your X account and cannot be undone here. Onebox presses X\'s own button for one account after another, with pauses. X does not allow bulk unfollowing by tools and may restrict accounts that do it often.')}
            <Show when={names().length > unfollowLimit}>{' '}{t('At most {0} at a time. The others stay selected.', unfollowLimit)}</Show></span>
        </p>
        <button type="button" class="ob-button" onClick={() => setAsking(false)}>{t('Cancel')}</button>
        <button type="button" class="ob-button follow-leave" disabled={busy()} onClick={leave}>{t('Unfollow')}</button>
      </Show>
    </footer>
  </>
}

/** Shows how the followed accounts did this week. The reader picks which ones to leave. */
export function showFollowingReview(x: XBriefs, open: (url: string) => void) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts follow-review', title: t('Accounts I follow on X'),
    description: t('Scores the past seven days: 45 quality judged by GPT, 25 response for the account\'s size, 20 how regularly it posts, 10 substance. You decide who stays.'),
    onClose: () => dialog.close() })
  footer.remove()
  const dispose = render(() => <Review x={x} open={open} close={() => dialog.close()} />, body)
  dialog.onclose = () => { dispose(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
}
