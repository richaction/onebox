import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { hours } from '../core/dailyNews'
import type { Kind, XBrief, XFound, XItem, XPost } from '../core/xBrief'
import type { MineItem } from '../core/xFollowing'
import { locale, t } from '../i18n'
import type { XBriefs } from '../io/xBrief'
import { FollowingNotice, showFollowingReview } from './FollowingReview'
import { showAccountReview } from './XAccountReview'
import { createReadingPlaces } from './readingPlaces'
import { Rich } from './RichText'

const kindLabels: Record<Kind, string> = { ai: t('AI first-hand'), tool: t('Open source and tools'), money: t('Ways to earn'),
  free: t('Free offers'), insight: t('Methods and opinions'), news: t('Industry news') }
const briefLabel = (hour: number) => hour === 8 ? t('Morning brief') : hour === 12 ? t('Midday brief') : t('Evening brief')
const partKey = 'onebox.x-brief.part'
export type Part = 'picks' | 'mine'
export const savedPart = (): Part => { try { return localStorage.getItem(partKey) === 'mine' ? 'mine' : 'picks' } catch { return 'picks' } }
const calendar = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' })
const moment = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

/** One post of an account the reader follows: a summary on top, the post itself unchanged below. */
function Post(props: { item: MineItem; x: XBriefs; expanded: boolean; toggle: () => void; open: (url: string) => void }) {
  const link = (event: MouseEvent) => { event.preventDefault(); props.open(props.item.post.url) }
  const post = () => props.item.post
  const long = () => post().text.length > 1200
  return <article class="x-post" data-x-post={post().id}>
    <div class="daily-story">
      <div class="x-post-author"><a href={post().url} onClick={link}><strong>{post().name}</strong> @{post().handle}</a>
        <span>{moment.format(post().at)}
          <Show when={post().likes}> · {t('{0} likes', post().likes.toLocaleString(locale))}</Show>
          <Show when={(post().boost ?? 0) >= 2}> · {t('{0}× median engagement', post().boost!.toLocaleString(locale))}</Show></span></div>
      <Show when={props.item.summary}>{summary => <div class="x-post-summary">
        <h4>{t('Summary by GPT')}</h4>
        <p><Rich text={summary()} /></p>
        <Show when={props.item.points?.length}><ul><For each={props.item.points}>{point => <li><Rich text={point} /></li>}</For></ul></Show>
      </div>}</Show>
      <div class={['x-post-text', { 'x-post-cut': long() && !props.expanded }]}>{post().text}</div>
      <Show when={long()}><button type="button" class="daily-toggle" aria-expanded={props.expanded ? 'true' : 'false'} onClick={() => props.toggle()}>
        {props.expanded ? t('Collapse') : t('Show the whole post')}</button></Show>
      <Show when={post().media?.length}><div class="x-post-media" data-count={post().media!.length}>
        <For each={post().media}>{media => <a href={post().url} onClick={link} aria-label={media.video ? t('Play on X') : t('Original post')} data-video={media.video ? '' : undefined}>
          <img src={media.image} alt="" loading="lazy" referrerpolicy="no-referrer" onError={event => { event.currentTarget.parentElement!.hidden = true }} /></a>}</For>
      </div></Show>
      <Show when={post().quote}>{quote => <blockquote class="x-original">{quote().handle && <strong>@{quote().handle} </strong>}{quote().text}</blockquote>}</Show>
      <div class="daily-meta">
        <a class="daily-source" href={post().url} onClick={link}>{t('Original post')} ↗</a>
        <Rating posts={[post()]} x={props.x} />
      </div>
    </div>
  </article>
}

function Rating(props: { posts: XPost[]; x: XBriefs }) {
  const [rated, setRated] = createSignal<1 | -1>()
  const rate = (step: 1 | -1) => { setRated(step); props.x.rate(props.posts, step) }
  return <span class="x-rating">
    <Show when={!rated()} fallback={<span role="status">{rated() === 1 ? t('More from this account next time.') : t('Less from this account next time.')}</span>}>
      <button type="button" onClick={() => rate(1)}>{t('Useful')}</button>
      <button type="button" onClick={() => rate(-1)}>{t('Show less')}</button>
    </Show>
  </span>
}

function Story(props: { item: XItem; rank: number; x: XBriefs; expanded: boolean; toggle: () => void; open: (url: string) => void }) {
  const link = (url: string) => (event: MouseEvent) => { event.preventDefault(); props.open(url) }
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
          <Rating posts={props.item.posts} x={props.x} />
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
  const [part, setPart] = createSignal<Part>(savedPart())
  function turn(next: Part) {
    setPart(next)
    try { localStorage.setItem(partKey, next) } catch { /* Session only. */ }
    props.scroller().scrollTop = 0
  }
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
  const total = () => found()!.reduce((sum, group) => sum + group.items.length + (group.mine?.length ?? 0), 0)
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
        <For each={group.mine ?? []}>{item => <Post item={item} x={x} expanded={places.isOpen(group.slot, item.post.id)} toggle={() => places.toggle(group.slot, item.post.id)} open={props.open} />}</For>
      </>}</For>
    </>}</Show>
  </>
  function Mine() {
    const mine = x.mine
    const list = () => mine.list()
    return <Show when={list()} fallback={<div class="x-connect">
      <h3>{t('Posts of the accounts you follow')}</h3>
      <p>{t('Onebox reads whom you follow from your own X page, once and only when you ask. Their posts then come from a public service, without your account.')}</p>
      <Show when={mine.work()} fallback={<button type="button" class="ob-button ob-button-primary" onClick={() => void mine.connect()}>{t('Read my following list')}</button>}>
        {work => <p role="status">{t('Reading your following list: {0}', work().done.toLocaleString(locale))}</p>}
      </Show>
      <FollowingNotice x={x} />
    </div>}>
      <div class="x-brief-heading">
        <span>{current()?.mine ? t('Read {0} of {1} accounts this time · {2} followed', current()!.mine!.read, current()!.mine!.accounts, list()!.accounts.length) : t('{0} accounts followed', list()!.accounts.length)}</span>
        <button type="button" class="x-score-button" onClick={() => showFollowingReview(x, props.open)}>
          {mine.work()?.kind === 'scores' ? t('Scoring {0}/{1}', mine.work()!.done, mine.work()!.total ?? 0) : t('Weekly scores')}</button>
      </div>
      <FollowingNotice x={x} />
      <Show when={mine.reading() && current() === x.latest() && !current()?.mine?.done}><p class="daily-info" role="status">
        {current()?.mine ? t('GPT is writing the summaries. The originals are ready.') : t('Reading the posts of your accounts: {0} of {1}', mine.reading()!.done, mine.reading()!.total)}</p></Show>
      <Show when={current()?.mine?.items.length && !current()!.mine!.done && !['ready', 'unknown'].includes(x.gpt())}><p class="daily-info" role="status">
        {x.gpt() === 'limited' ? t('The GPT limit is used up, so the summaries follow later. The originals are complete.')
          : t('GPT is not available, so there are no summaries yet. The originals are complete. Sign in to ChatGPT in the AI sidebar to add them.')}</p></Show>
      <Show when={current()?.mine} fallback={<Show when={!mine.reading()}><p>{t('This brief has no posts of your accounts.')}</p></Show>}>{part => <>
        <Show when={!part().items.length}><p>{t('Nothing new from your accounts this round.')}</p></Show>
        <For each={part().items} keyed={item => item.post.id}>{item => <Post item={item()} x={x} expanded={places.isOpen(current()!.slot, item().post.id)}
          toggle={() => places.toggle(current()!.slot, item().post.id)} open={props.open} />}</For>
      </>}</Show>
    </Show>
  }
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
    </>}</Show>
    <div class="x-parts" role="tablist" aria-label={t('X trends')}>
      <button type="button" role="tab" aria-selected={part() === 'picks' ? 'true' : 'false'} onClick={() => turn('picks')}>{t('Picks')}</button>
      <button type="button" role="tab" aria-selected={part() === 'mine' ? 'true' : 'false'} onClick={() => turn('mine')}>{t('Accounts I follow')}</button>
      <Show when={x.latest() !== current() && x.unread()}>
        <button type="button" class="source-updates" onClick={() => void choose(x.latest()!.slot)}>{t('Latest brief')} ↑</button>
      </Show>
    </div>
    <Show when={part() === 'picks'} fallback={<Mine />}><Picks /></Show>
  </> }
  function Picks() { return <>
    <Show when={current()}>{brief =>
      <div class="x-brief-heading">{t('Past {0} hours · read {1} of {2} accounts', brief().hours ?? 24, brief().read, brief().accounts)}
        <button type="button" class="x-score-button" onClick={() => showAccountReview(x, props.open)}>{t('Account scores')}</button>
      </div>
    }</Show>
    <Show when={x.status() === 'failed'}>
      <div class="daily-info" role="status">{t('Latest brief unavailable.')} <button onClick={x.refresh}>{t('Retry')}</button></div>
    </Show>
    <Show when={current()}>{brief => <>
      <Show when={!brief().items.length}><p>{t('Nothing new worth your time this round.')}</p></Show>
      <For each={brief().items}>{(item, i) => <Story item={item} rank={i() + 1} x={x} expanded={places.isOpen(brief().slot, item.posts[0].id)} toggle={() => places.toggle(brief().slot, item.posts[0].id)} open={props.open} />}</For>
    </>}</Show>
  </> }
}
