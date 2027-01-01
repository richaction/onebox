import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import type { Source } from '../core/reader'
import type { Advice } from '../core/xFollowing'
import { locale, t } from '../i18n'
import type { Reader } from '../io/reader'
import { createDialog } from './dialogKit'

const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const number = (value: number) => value.toLocaleString(locale)
const groups: { advice: Advice; label: string; hint: string }[] = [
  { advice: 'remove', label: t('Suggested to remove'), hint: t('Low score, no posts for over 45 days, or weak and never opened by you.') },
  { advice: 'consider', label: t('Worth a look'), hint: t('A middling week. Look before you decide.') },
  { advice: 'quiet', label: t('Quiet this week'), hint: t('No posts in seven days. That alone is no reason to leave.') },
  { advice: 'unknown', label: t('Not scored'), hint: t('Could not be read. The account may be private, or the public service missed it. Onebox tries again.') },
  { advice: 'keep', label: t('Suggested to keep'), hint: t('Good score, or marked by you to keep.') },
]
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
  return parts.join(' · ')
}

function Review(props: { reader: Reader; open: (url: string) => void; close: () => void }) {
  const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = createSignal(false)
  const [chosen, setChosen] = createSignal<Advice>()
  const reader = untrack(() => props.reader)
  const all = reader.sources
  // The weakest first where the reader may want to leave, the best first where they stay.
  const sorted = createMemo(() => new Map(groups.map(({ advice }) => [advice, all().filter(row => row.advice === advice)
    .sort((a, b) => ((a.score?.score ?? 0) - (b.score?.score ?? 0)) * (advice === 'keep' ? -1 : 1) || (a.score?.latest ?? 0) - (b.score?.latest ?? 0))])))
  const shown = createMemo(() => groups.find(group => group.advice === chosen()) ?? groups.find(group => sorted().get(group.advice)?.length) ?? groups[0])
  const rows = () => sorted().get(shown().advice) ?? []
  const chosenRows = createMemo(() => all().filter(row => picked().has(row.id)))
  const pick = (id: string, on: boolean) => setPicked(old => {
    const next = new Set(old)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })
  const measured = () => all().filter(row => row.score && row.score.state !== 'unreadable').length
  const link = (page: string) => (event: MouseEvent) => { event.preventDefault(); props.close(); props.open(page) }
  const leave = () => {
    setAsking(false)
    void reader.unsubscribe(chosenRows().map(row => row.id))
  }
  return <>
    <div class="follow-status"><span role="status">{t('{0} accounts, {1} with a result for the past week', number(all().length), number(measured()))}</span></div>
    <nav class="follow-groups">
      <For each={groups}>{group =>
        <button type="button" aria-pressed={shown().advice === group.advice ? 'true' : 'false'} disabled={!sorted().get(group.advice)?.length}
          onClick={() => setChosen(group.advice)}>{group.label} <span>{number(sorted().get(group.advice)?.length ?? 0)}</span></button>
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
        return <li>
          <input type="checkbox" aria-label={t('Unsubscribe from {0}', row().name)} checked={picked().has(row().id)}
            onChange={event => pick(row().id, event.currentTarget.checked)} />
          <b class="x-score" data-level={row().score?.score === undefined ? '' : row().score!.score! >= 60 ? 'high' : row().score!.score! < 40 ? 'low' : ''}>{row().score?.score ?? '–'}</b>
          <div>
            <a href={row().page} onClick={event => link(row().page)(event)}><strong>{row().name}</strong> {row().handle ? '@' + row().handle : t('Feed')}</a>
            <Show when={row().score?.reason}>{text => <p>{text()}</p>}</Show>
            <span>{details(row())}</span>
          </div>
          <button type="button" class="ob-button" onClick={() => { const keep = !row().keep; void reader.keep(row().id, keep); if (keep) pick(row().id, false) }}>
            {row().keep ? t('Undo keep') : t('Keep')}</button>
        </li>
      }}</For>
    </ul>
    <footer class="ob-dialog-footer">
      <Show when={asking()} fallback={<>
        <button type="button" class="ob-button" onClick={props.close}>{t('Close')}</button>
        <button type="button" class="ob-button ob-button-primary" disabled={!chosenRows().length} onClick={() => setAsking(true)}>
          {chosenRows().length ? t('Unsubscribe from {0}…', chosenRows().length) : t('Unsubscribe…')}</button>
      </>}>
        <p class="follow-confirm" role="alert">
          <strong>{t('Unsubscribe from {0} accounts?', chosenRows().length)}</strong>{' '}{chosenRows().map(row => row.name).join(', ')}
          <span>{t('They leave Onebox with their posts. Whom you follow on X stays as it is.')}</span>
        </p>
        <button type="button" class="ob-button" onClick={() => setAsking(false)}>{t('Cancel')}</button>
        <button type="button" class="ob-button follow-leave" onClick={leave}>{t('Unsubscribe')}</button>
      </Show>
    </footer>
  </>
}

/** Shows how the subscriptions did lately. The reader picks which ones to leave. */
export function showSubscriptionReview(reader: Reader, open: (url: string) => void) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts follow-review', title: t('Scores and clean-up'),
    description: t('X accounts by the past seven days: 45 quality judged by GPT, 25 response for the account\'s size, 20 how regularly it posts, 10 substance. Blogs and feeds by the past thirty: 70 quality, 20 regularity, 10 substance. You decide who stays.'),
    onClose: () => dialog.close() })
  footer.remove()
  const dispose = render(() => <Review reader={reader} open={open} close={() => dialog.close()} />, body)
  dialog.onclose = () => { dispose(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
}
