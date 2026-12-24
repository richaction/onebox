import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { hours } from '../core/dailyNews'
import { followed, parseAccounts, defaultAccounts, type Kind, type XBrief, type XItem } from '../core/xBrief'
import { locale, t } from '../i18n'
import type { XBriefs, XFound } from '../io/xBrief'
import { addXAccounts } from './AddXAccounts'
import { showAccountReview } from './XAccountReview'
import { createDialog, dialogButton } from './dialogKit'
import { createReadingPlaces } from './readingPlaces'
import { Rich } from './RichText'

const kindLabels: Record<Kind, string> = { ai: t('AI first-hand'), tool: t('Open source and tools'), money: t('Ways to earn'),
  free: t('Free offers'), insight: t('Methods and opinions'), news: t('Industry news') }
const briefLabel = (hour: number) => hour === 8 ? t('Morning brief') : hour === 12 ? t('Midday brief') : t('Evening brief')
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

function Story(props: { item: XItem; rank: number; x: XBriefs; expanded: boolean; toggle: () => void; open: (url: string) => void }) {
  const [rated, setRated] = createSignal<1 | -1>()
  const link = (url: string) => (event: MouseEvent) => { event.preventDefault(); props.open(url) }
  const rate = (step: 1 | -1) => { setRated(step); props.x.rate(props.item, step) }
  const lead = () => props.item.posts[0]
  return <article data-x-post={lead().id}>
    <span class="daily-rank" data-level={props.rank <= 3 ? 3 : props.rank <= 10 ? 2 : 1}>{String(props.rank).padStart(2, '0')}</span>
    <div class="daily-story">
      <h3><a href={lead().url} onClick={link(lead().url)}>{props.item.title}</a></h3>
      <Show when={props.item.overview}><p>{props.item.original ? props.item.overview : <Rich text={props.item.overview} />}</p></Show>
      <button type="button" class="daily-toggle" aria-expanded={props.expanded ? 'true' : 'false'} onClick={() => props.toggle()}>
        {props.item.original ? t('Original post') : kindLabels[props.item.kind]} · @{lead().handle}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      <Show when={props.expanded}>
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
          <Show when={!props.item.original}><span>{t('Summarized by GPT')}</span></Show>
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

export function XBriefView(props: { x: XBriefs; scroller: () => HTMLElement; reading?: XBrief; release: () => void; visible: boolean; finding: boolean; closeFind: () => void; open: (url: string) => void }) {
  const x = untrack(() => props.x)
  const places = createReadingPlaces('x')
  // Reopening returns to the brief that was being read, unless a newer one is waiting.
  let left = untrack(() => {
    const slot = x.unread() || x.status() === 'working' ? undefined : places.last(x.latest()?.slot)
    return slot && [...x.slots(), ...x.briefs().map(brief => brief.slot)].includes(slot) ? slot : undefined
  })
  const [chosen, setChosen] = createSignal<number | undefined>(left)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const current = createMemo(() => {
    if (props.reading && props.reading.slot === chosen()) return props.reading
    if (chosen()) return x.briefs().find(brief => brief.slot === chosen())
    if (x.status() === 'working' && x.latest()?.items[0]?.original) return x.briefs()[1] ?? x.latest()
    return x.latest()
  })
  // A new brief does not replace the one being read.
  createEffect(() => current()?.slot, slot => { if (slot) setChosen(slot) })
  createEffect(() => props.visible && x.status() !== 'working' && (!props.reading || current() === x.latest()) && current()?.fetched, fetched => { if (fetched) x.markRead(fetched) })
  async function choose(slot: number) {
    setLoadFailed(false)
    try {
      await x.select(slot)
      props.release()
      setChosen(slot)
      return true
    } catch { setLoadFailed(true) }
  }
  const [found, setFound] = createSignal<XFound[]>()
  createEffect(() => [current()?.slot, !!found()] as const, ([slot, searching]) => {
    if (!slot && left) {
      const missing = left
      left = undefined
      void choose(missing).then(done => { if (!done) setChosen(value => value === missing ? undefined : value) })
    }
    if (!slot || searching) return
    places.visit(slot, untrack(x.latest)?.slot)
    return places.restore(slot, untrack(props.scroller))
  })
  onSettled(() => {
    const scroller = props.scroller()
    const leave = () => {
      const slot = current()?.slot
      if (slot && !found() && !props.finding) places.leave(slot, scroller)
    }
    scroller.addEventListener('scroll', leave)
    return () => scroller.removeEventListener('scroll', leave)
  })
  let searches = 0
  async function find(value: string) {
    const query = value.trim()
    const task = ++searches
    setLoadFailed(false)
    try {
      const result = query ? await x.search(query) : undefined
      if (task === searches) setFound(result)
    } catch { if (task === searches) setLoadFailed(true) }
  }
  const total = () => found()!.reduce((sum, group) => sum + group.items.length, 0)
  const days = createMemo(() => {
    const groups = new Map<string, number[]>()
    for (const slot of x.slots().length ? x.slots() : x.briefs().map(brief => brief.slot)) {
      const day = calendar.format(slot)
      groups.set(day, [...groups.get(day) ?? [], slot])
    }
    return groups
  })
  const day = () => current() ? calendar.format(current()!.slot) : ''
  const at = (hour: number) => days().get(day())?.find(slot => new Date(slot).getHours() === hour)
  return <>
    <Show when={x.storageError() || loadFailed()}>
      <div role="alert" class="daily-info">{t('Could not access the local news archive.')}</div>
    </Show>
    <Show when={props.finding}>
      <form class="daily-history" onSubmit={event => { event.preventDefault(); void find(String(new FormData(event.currentTarget).get('q') ?? '')) }}>
        <input type="search" name="q" placeholder={t('Search X history')} aria-label={t('Search X history')} />
        <button type="submit">{t('Search')}</button>
        <button type="button" onClick={() => { void find(''); props.closeFind() }}>{t('Close')}</button>
      </form>
    </Show>
    <Show when={found()} fallback={<Brief />}>{groups => <>
      <p class="x-brief-heading" role="status">{total() ? t('Found {0} items', total()) : t('No matching news.')}</p>
      <For each={groups()}>{group => <>
        <h2 class="x-found-brief">{calendar.format(group.slot)} · {briefLabel(new Date(group.slot).getHours())}</h2>
        <For each={group.items}>{(item, i) => <Story item={item} rank={i() + 1} x={x} expanded={places.isOpen(group.slot, item.posts[0].id)} toggle={() => places.toggle(group.slot, item.posts[0].id)} open={props.open} />}</For>
      </>}</For>
    </>}</Show>
  </>
  function Brief() { return <>
    <Show when={current()}>{brief => <>
      <nav class="source-tabs">
        <For each={hours}>{hour =>
          <button disabled={!at(hour)} aria-pressed={at(hour) && brief().slot === at(hour) ? 'true' : 'false'}
            onClick={() => void choose(at(hour)!)}>{briefLabel(hour)} <span>{String(hour).padStart(2, '0')}:00</span></button>
        }</For>
        <select aria-label={t('Brief date')} value={day()} onChange={event => {
          const slots = days().get(event.currentTarget.value)
          if (slots) void choose(slots.find(slot => new Date(slot).getHours() === new Date(brief().slot).getHours()) ?? slots[0])
        }}>
          <For each={[...days().keys()]}>{value => <option value={value}>{value}</option>}</For>
        </select>
      </nav>
      <div class="x-brief-heading">{t('Past {0} hours · read {1} of {2} accounts', brief().hours ?? 24, brief().read, brief().accounts)}
        <button type="button" class="x-score-button" onClick={() => showAccountReview(x, props.open)}>{t('Account scores')}</button>
        <button type="button" class="x-add-button" onClick={() => addXAccounts(x)}>＋ {t('Add X accounts')}</button>
        <Show when={x.latest() !== brief() && x.unread()}>
          <button type="button" class="source-updates" onClick={() => void choose(x.latest()!.slot)}>{t('Latest brief')} ↑</button>
        </Show>
      </div>
    </>}</Show>
    <Show when={x.status() === 'failed'}>
      <div class="daily-info" role="status">{t('Latest brief unavailable.')} <button onClick={x.refresh}>{t('Retry')}</button></div>
    </Show>
    <Show when={current()}>{brief => <>
      <Show when={!brief().items.length}><p>{t('Nothing new worth your time this round.')}</p></Show>
      <For each={brief().items}>{(item, i) => <Story item={item} rank={i() + 1} x={x} expanded={places.isOpen(brief().slot, item.posts[0].id)} toggle={() => places.toggle(brief().slot, item.posts[0].id)} open={props.open} />}</For>
    </>}</Show>
  </> }
}
