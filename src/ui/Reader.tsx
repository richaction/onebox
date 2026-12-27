import { createEffect, createMemo, createSignal, flush, For, Show, untrack } from 'solid-js'
import { arrange, mentions, opening, readingTime, suggestedFeeds, thin, type Order, type Post as ReaderPost, type Source } from '../core/reader'
import { locale, t } from '../i18n'
import type { Reader } from '../io/reader'
import { articleBody, plainBody } from './articleBody'
import { Rich } from './RichText'
import { SignInPrompt, signInSite } from './SiteLogin'
import { FollowingNotice, showFollowedOnX, showSubscriptionReview } from './SubscriptionReview'
import './dailyNews.css'
import './reader.css'

const page = 30
const orderKey = 'onebox.reader.order'
const allKey = 'onebox.reader.all'
const saved = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const remember = (key: string, value: string) => { try { localStorage.setItem(key, value) } catch { /* Session only. */ } }
const moment = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const number = (value: number) => value.toLocaleString(locale)
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
const day = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60000)
  return minutes < 60 ? relative.format(-Math.max(0, minutes), 'minute') : minutes < 24 * 60 ? relative.format(-Math.round(minutes / 60), 'hour')
    : minutes < 7 * 24 * 60 ? relative.format(-Math.round(minutes / 1440), 'day') : day.format(at)
}
const titleOf = (post: ReaderPost) => post.title || opening(post, 90)
const level = (score?: number) => score === undefined ? '' : score >= 60 ? 'high' : score < 40 ? 'low' : ''

/** One post as it was published, with a summary above it when there is one. */
type Notes = {
  /** Saves a post as a note and resolves to its path, or to nothing when no workspace is open. */
  save?: (post: ReaderPost, source?: Source) => Promise<string | undefined>
  /** Opens a saved note. Resolves to false when it is not there any more. */
  openNote?: (path: string) => Promise<boolean>
}

function SaveNote(props: Notes & { reader: Reader; post: ReaderPost; source?: Source }) {
  const [saving, setSaving] = createSignal(false)
  const [issue, setIssue] = createSignal('')
  async function save() {
    const post = props.post
    setSaving(true)
    setIssue('')
    try {
      const path = await props.save!(post, props.source)
      if (path) await props.reader.noted(post.id, path)
      else setIssue(t('Open a workspace first'))
    } catch { setIssue(t('Could not save')) } finally { setSaving(false) }
  }
  async function open() {
    const { id, note } = props.post
    if (await props.openNote?.(note!)) return
    setIssue(t('The note is not there any more. You can save it again.'))
    await props.reader.noted(id, null)
  }
  return <>
    <button type="button" class="daily-toggle" disabled={saving()} onClick={() => void (props.post.note ? open() : save())}>
      {saving() ? t('Saving…') : props.post.note ? t('Open the note') : t('Save as a note')}</button>
    <Show when={issue()}><span role="status">{issue()}</span></Show>
  </>
}

function Post(props: Notes & { source?: Source; reader: Reader; post: ReaderPost; author?: Source; fresh: boolean; busy: boolean; show?: (id: string) => void; open: (url: string) => void }) {
  const post = () => props.post
  const [whole, setWhole] = createSignal(false)
  const long = () => post().text.length > 1200
  const link = (event: MouseEvent) => { event.preventDefault(); props.open(post().url) }
  return <article class="x-post" data-post={post().id} data-new={props.fresh ? '' : undefined}>
    <div class="daily-story">
      <div class="x-post-author">
        <Show when={props.author}>{author => <button type="button" class="reader-author" onClick={() => props.show?.(author().id)}><strong>{author().name}</strong></button>}</Show>
        <span><Show when={props.fresh}><i class="reader-new" role="img" aria-label={t('New')} /></Show>{moment.format(post().at)}
          <Show when={post().data.likes}>{likes => <> · {t('{0} likes', number(likes()))}</>}</Show></span></div>
      <Show when={post().title}><h3><a href={post().url} onClick={link}>{post().title}</a></h3></Show>
      <Show when={post().summary} fallback={<Show when={props.busy}><div class="daily-expected" aria-label={t('Summarizing…')}><i /><i /></div></Show>}>{summary => <div class="x-post-summary">
        <h4>{t('Summary by GPT')}</h4>
        <p><Rich text={summary().text} /></p>
        <Show when={summary().points?.length}><ul><For each={summary().points}>{point => <li><Rich text={point} /></li>}</For></ul></Show>
      </div>}</Show>
      <Show when={post().text}><div class={['x-post-text', { 'x-post-cut': long() && !whole() }]}>{post().text}</div></Show>
      <Show when={thin(post())}><p class="reader-whole">
        <Show when={props.reader.closed().has(post().id) && !props.reader.fetching().has(post().id)}><span role="status">{t('The article could not be read here. Open the original.')}</span></Show>
        <button type="button" class="daily-toggle" disabled={props.reader.fetching().has(post().id)} onClick={() => void props.reader.readWhole(post())}>
          {props.reader.fetching().has(post().id) ? t('Reading the article…') : props.reader.closed().has(post().id) ? t('Try again') : t('Read the whole article')}</button>
      </p></Show>
      <Show when={long()}><button type="button" class="daily-toggle" aria-expanded={whole() ? 'true' : 'false'} onClick={() => setWhole(!whole())}>
        {whole() ? t('Collapse') : t('Show the whole post')}</button></Show>
      <Show when={post().data.media?.length}><div class="x-post-media" data-count={post().data.media!.length}>
        <For each={post().data.media}>{media => <a href={post().url} onClick={link} aria-label={media.video ? t('Play on X') : t('Original post')} data-video={media.video ? '' : undefined}>
          <img src={media.image} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={event => { event.currentTarget.parentElement!.hidden = true }} /></a>}</For>
      </div></Show>
      <Show when={post().data.quote}>{quote => <blockquote class="x-original">{quote().handle && <strong>@{quote().handle} </strong>}{quote().text}</blockquote>}</Show>
      <div class="daily-meta"><a class="daily-source" href={post().url} onClick={link}>{t('Original post')} ↗</a>
        <Show when={post().data.comments}>{url => <a class="daily-source" href={url()} onClick={event => { event.preventDefault(); props.open(url()) }}>{t('Discussion')} ↗</a>}</Show>
        <Show when={props.save}><SaveNote reader={props.reader} post={post()} source={props.source} save={props.save} openNote={props.openNote} /></Show></div>
    </div>
  </article>
}

function Row(props: { post: ReaderPost; source?: Source; chosen: boolean; choose: () => void }) {
  const picture = () => props.post.data.media?.[0]?.image
  const text = () => props.post.title ? opening(props.post) : ''
  return <button type="button" class="reader-entry" data-post={props.post.id} data-read={props.post.read ? '' : undefined} aria-current={props.chosen ? 'true' : undefined} onClick={() => props.choose()}>
    <span class="reader-entry-text">
      <small><Show when={!props.post.read}><i class="reader-new" role="img" aria-label={t('New')} /></Show>
        <Show when={props.source}>{source => <><b>{source().name}</b> · </>}</Show>{ago(props.post.at)}</small>
      <strong>{titleOf(props.post)}</strong>
      <Show when={text()}><span>{text()}</span></Show>
    </span>
    <Show when={picture()}>{image => <img src={image()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={event => { event.currentTarget.hidden = true }} />}</Show>
  </button>
}

/** One article to read: as it was laid out by its author, and in the type of Onebox. */
function Article(props: Notes & { reader: Reader; post: ReaderPost; source?: Source; back: () => void; summarize: () => void; step: (by: number) => void; show: (id: string) => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  const post = () => props.post
  let page!: HTMLDivElement
  const reading = () => reader.fetching().has(post().id)
  const link = (event: MouseEvent) => { event.preventDefault(); props.open(post().url) }
  createEffect(() => ({ id: post().id, text: post().text, title: post().title }), ({ id, text, title }) => {
    let current = true
    void reader.html(id).then(html => {
      if (!current) return
      const made = html ? articleBody(html, title, url => props.open(url)) : undefined
      // Structure without words is worth less than the plain text.
      if (made && (made.body.textContent!.trim().length >= Math.min(80, text.length / 2) || !text)) {
        page.replaceChildren(made.body)
        void made.highlight()
      } else page.replaceChildren(plainBody(text))
    })
    return () => { current = false }
  })
  return <article class="reader-page" data-post={post().id}>
    <div class="reader-bar">
      <button type="button" class="reader-back" onClick={() => props.back()}>‹ {t('Articles')}</button>
      <button type="button" title={t('Previous article (K)')} aria-label={t('Previous article (K)')} onClick={() => props.step(-1)}>↑</button>
      <button type="button" title={t('Next article (J)')} aria-label={t('Next article (J)')} onClick={() => props.step(1)}>↓</button>
      <span />
      <Show when={reader.needsSummary(post()) || reader.summarizing().has(post().id)}><button type="button" disabled={reader.summarizing().has(post().id)} onClick={() => props.summarize()}>
        {reader.summarizing().has(post().id) ? t('Summarizing…') : t('Summarize with GPT')}</button></Show>
      <Show when={props.save}><SaveNote reader={reader} post={post()} source={props.source} save={props.save} openNote={props.openNote} /></Show>
      <Show when={post().data.comments}>{url => <a href={url()} onClick={event => { event.preventDefault(); props.open(url()) }}>{t('Discussion')} ↗</a>}</Show>
      <a href={post().url} onClick={link}>{t('Original')} ↗</a>
    </div>
    <header>
      <h1><a href={post().url} onClick={link}>{titleOf(post())}</a></h1>
      <p><Show when={props.source}>{source => <><button type="button" onClick={() => props.show(source().id)}>{source().name}</button> · </>}</Show>
        {moment.format(post().at)}<Show when={post().text.length > 200}> · {t('{0} min read', readingTime(post().text))}</Show></p>
    </header>
    <Show when={post().summary}>{summary => <section class="reader-summary" aria-label={t('Summary by GPT')}>
      <h2>✨ {t('Summary by GPT')}</h2>
      <p><Rich text={summary().text} /></p>
      <Show when={summary().points?.length}><ul><For each={summary().points}>{point => <li><Rich text={point} /></li>}</For></ul></Show>
    </section>}</Show>
    <div class="reader-prose" ref={page} />
    <Show when={reading()}><div class="daily-expected" role="status" aria-label={t('Reading the article…')}><i /><i /><i /><i /></div></Show>
    <Show when={thin(post()) && reader.closed().has(post().id) && !reading()}><p class="reader-whole"><span role="status">{t('The article could not be read here. Open the original.')}</span>
      <button type="button" onClick={() => void reader.readWhole(post())}>{t('Try again')}</button></p></Show>
  </article>
}

function AddFeed(props: { reader: Reader; done: (id?: string) => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  let field!: HTMLInputElement
  const [busy, setBusy] = createSignal('')
  const [issue, setIssue] = createSignal('')
  const [login, setLogin] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const [active, setActive] = createSignal(0)
  const have = (url: string) => reader.sources().some(row => row.url === url)
  /** Whom `@` offers, and the name as it was typed when it is nobody of them. */
  const offers = createMemo((): { id: string; address: string; row?: Source }[] => {
    if (busy()) return []
    const rows = mentions(typed(), reader.followed()) ?? []
    const handle = /^@(\w{1,15})$/.exec(typed().trim())?.[1]
    return [...rows.map(row => ({ id: row.id, address: '@' + row.handle, row })),
      ...(handle && !rows.some(row => row.handle!.toLowerCase() === handle.toLowerCase()) ? [{ id: 'typed', address: '@' + handle }] : [])]
  })
  const type = (text: string) => { setTyped(text); setActive(0); setIssue(''); setLogin('') }
  async function add(address: string) {
    if (busy() || !address.trim()) return
    setBusy(address)
    setIssue('')
    setLogin('')
    try {
      const feed = await reader.subscribe(address)
      props.done(feed.id)
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      if (signInSite(text)) setLogin(address)
      else setIssue(text === 'x-author' ? t('Could not find out who wrote this. Paste the author\'s @name instead.')
        : /\/\/mp\.weixin\.qq\.com\//i.test(address) ? t('WeChat articles do not lead to a feed, so their account cannot be subscribed to.')
          : text === 'no-feed' ? t('No feed found at this address. Try the address of the feed itself.')
            : text === 'X account unavailable' ? t('The posts of this account could not be read. It may be private, or the public service missed it. Try again.')
              : t('Could not read this address: {0}', text))
    } finally { setBusy('') }
  }
  const keys = (event: KeyboardEvent) => {
    const count = offers().length
    // Enter and the arrows belong to the input method while it composes.
    if (!count || event.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setActive((active() + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
    else if (event.key === 'Enter') void add(offers()[Math.min(active(), count - 1)].address)
    else return
    event.preventDefault()
  }
  return <section class="reader-add">
    <h2>{t('Add a subscription')}</h2>
    <p>{t('Paste an article you like to subscribe to its author, or type @ to choose from whom you follow on X. Blogs and RSS feeds work, too.')}</p>
    <form onSubmit={event => { event.preventDefault(); void add(field.value) }}>
      <input ref={field} type="text" spellcheck={false} autocomplete="off" autocapitalize="off" placeholder={t('Article address, @name, or RSS')} aria-label={t('Address or name')}
        role="combobox" aria-expanded={offers().length ? 'true' : 'false'} aria-controls="reader-mentions" aria-autocomplete="list"
        aria-activedescendant={offers().length ? `reader-mention-${active()}` : undefined}
        onInput={event => type(event.currentTarget.value)} onKeyDown={keys} />
      <button type="submit" class="ob-button ob-button-primary" disabled={!!busy()}>{busy() ? t('Looking it up…') : t('Subscribe')}</button>
      <button type="button" class="ob-button" onClick={() => props.done()}>{t('Cancel')}</button>
    </form>
    <Show when={offers().length}><ul class="reader-mentions" id="reader-mentions" role="listbox" aria-label={t('From whom you follow on X')}>
      <For each={offers()} keyed={offer => offer.id}>{(offer, index) =>
        <li id={`reader-mention-${index()}`} role="option" aria-selected={active() === index() ? 'true' : 'false'}
          onPointerMove={() => setActive(index())} onPointerDown={event => event.preventDefault()} onClick={() => void add(offer().address)}>
          <Show when={offer().row} fallback={<span>{t('Subscribe to {0}', offer().address)}</span>}>{row => <>
            <b class="x-score" data-level={level(row().score?.score)}>{row().score?.score ?? '–'}</b>
            <span><strong>{row().name}</strong> <small>@{row().handle}</small></span>
            <Show when={reader.sources().some(source => source.id === row().id)}><em>{t('Subscribed')}</em></Show>
          </>}</Show>
        </li>}</For>
    </ul></Show>
    <Show when={typed().trim().startsWith('@') && !reader.x.list() && !reader.x.work()}>
      <p class="daily-info">{t('Read your following list below once, and @ finds the people in it.')}</p>
    </Show>
    <Show when={login()}><SignInPrompt site="x" reason={t('X shows the author of this address only after signing in.')} onDone={() => void add(login())} /></Show>
    <Show when={issue()}><p role="alert" class="daily-info">{issue()}</p></Show>
    <h3>{t('Suggestions')}</h3>
    <ul class="reader-suggestions"><For each={suggestedFeeds}>{feed => <li><span>{feed.title}</span>
      <button type="button" class="ob-button" disabled={!!busy() || have(feed.url)} onClick={() => void add(feed.url)}>
        {have(feed.url) ? t('Subscribed') : busy() === feed.url ? t('Adding…') : t('Subscribe')}</button></li>}</For></ul>
    <Show when={reader.x.list()} fallback={<Connect reader={reader} />}>
      <h3>{t('From whom you follow on X')}</h3>
      <p>{t('Following is not subscribing. Choose the ones you want to read here.')}</p>
      <button type="button" class="ob-button" onClick={() => showFollowedOnX(reader, props.open)}>{t('Choose from {0} accounts…', number(reader.followed().length))}</button>
    </Show>
  </section>
}

function Connect(props: { reader: Reader }) {
  const x = untrack(() => props.reader.x)
  return <div class="x-connect">
    <h3>{t('From whom you follow on X')}</h3>
    <p>{t('Onebox can read whom you follow from your own X page, once and only when you ask, so that you can choose from the list. Posts come from a public service, without your account.')}</p>
    <Show when={x.work()} fallback={<button type="button" class="ob-button ob-button-primary" onClick={() => void x.sync()}>{t('Read my following list')}</button>}>
      {work => <p role="status">{t('Reading your following list: {0}', number(work().done))}</p>}
    </Show>
    <FollowingNotice reader={props.reader} />
  </div>
}

export default function ReaderPanel(props: Notes & { reader: Reader; back: () => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  let scroller!: HTMLDivElement
  let pane!: HTMLDivElement
  let menu!: HTMLDetailsElement
  /** The article that is open. X accounts are read as a stream instead. */
  const [opened, setOpened] = createSignal<number>()
  const [chosen, setChosen] = createSignal<string>()
  const [picked, setPicked] = createSignal(false)
  const [adding, setAdding] = createSignal(false)
  const [words, setWords] = createSignal('')
  const [order, setOrder] = createSignal<Order>(saved(orderKey) === 'latest' ? 'latest' : 'score')
  const [everyone, setEveryone] = createSignal(saved(allKey) === '1')
  const [posts, setPosts] = createSignal<ReaderPost[]>([])
  const [more, setMore] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  // What was new when it came on screen keeps its mark until another account is opened.
  const [fresh, setFresh] = createSignal<ReadonlySet<number>>(new Set())
  const names = createMemo(() => new Map(reader.sources().map(row => [row.id, row])))
  const current = () => chosen() === undefined ? undefined : names().get(chosen()!)
  const stream = () => !!current()?.handle
  const article = createMemo(() => stream() || adding() ? undefined : posts().find(post => post.id === opened()))
  const listed = createMemo(() => arrange(reader.sources(), order(), words(), !everyone(), chosen()))
  let task = 0

  async function load(source: string | undefined, count: number, first: boolean) {
    const id = ++task
    if (first) setLoading(true)
    try {
      const rows = (await reader.posts({ source, unread: false, limit: count })).filter(post => source || names().has(post.source))
      if (id !== task) return
      setPosts(rows)
      setMore(rows.length >= count && count < (source ? 100 : 200))
      const unread = rows.filter(post => !post.read)
      if (unread.length) setFresh(old => new Set([...old, ...unread.map(post => post.id)]))
      // Opening an account on X is reading it. Articles are read one by one.
      if (source?.startsWith('x:')) await reader.markRead(unread)
      if (source && first && reader.auto()) void write(rows)
    } catch { if (id === task) setNotice(t('Could not read the saved posts.')) }
    finally { if (id === task) setLoading(false) }
  }
  function show(source?: string) {
    setAdding(false)
    setChosen(source)
    setPicked(true)
    setFresh(new Set<number>())
    setNotice('')
    setPosts([])
    setOpened(undefined)
    scroller.scrollTop = 0
    void load(source, page, true)
    if (source) void reader.visit(source)
  }
  async function write(rows: readonly ReaderPost[]) {
    const result = await reader.summarize(rows.filter(reader.needsSummary))
    if (result) setNotice(result === 'signedOut' ? t('Sign in with ChatGPT in the AI sidebar first') : result === 'closed' ? t('None of these articles could be read here.') : t('GPT could not write the summaries. Try again later.'))
  }
  function choose(post: ReaderPost) {
    setOpened(post.id)
    pane.scrollTop = 0
    setPosts(rows => rows.map(row => row.id === post.id ? { ...row, read: true } : row))
    void reader.markRead([post])
    // One article the reader wants to read, from its own page. No GPT is involved.
    if (thin(post) && !reader.closed().has(post.id)) void reader.readWhole(post)
  }
  function step(by: number) {
    const rows = posts()
    const next = rows[Math.max(0, Math.min(rows.length - 1, rows.findIndex(post => post.id === opened()) + by))]
    if (!next || next.id === opened()) return
    choose(next)
    flush()
    scroller.querySelector(`[data-post="${next.id}"]`)?.scrollIntoView({ block: 'nearest' })
  }
  const keys = (event: KeyboardEvent) => {
    if (stream() || adding() || event.metaKey || event.ctrlKey || event.altKey || (event.target as HTMLElement).closest('input, select, textarea, dialog')) return
    const arrows = scroller.contains(event.target as Node)
    const by = event.key === 'j' || (arrows && event.key === 'ArrowDown') ? 1 : event.key === 'k' || (arrows && event.key === 'ArrowUp') ? -1 : 0
    if (!by) return
    event.preventDefault()
    step(by)
  }
  createEffect(() => reader.changes(), () => { void load(untrack(chosen), Math.max(page, untrack(posts).length), false) })
  const open = (url: string) => props.open(url)
  const waiting = () => posts().filter(reader.needsSummary).length
  const review = () => { reader.cleanupSeen(); showSubscriptionReview(reader, props.open) }
  const Tools = (tools: { source: Source }) => {
    const source = () => tools.source
    const busy = () => reader.refreshing().has(source().id)
    return <header class="reader-account">
      <div>
        <h2><a href={source().page} onClick={event => { event.preventDefault(); open(source().page) }}>{source().name}</a>
          <Show when={source().handle}><small>@{source().handle}</small></Show></h2>
        <p>
          <b class="x-score" data-level={level(source().score?.score)}>{source().score?.score ?? '–'}</b>{' '}
          {source().score?.reason || source().description || t('Not scored')}
        </p>
      </div>
      <div class="reader-tools">
        <button type="button" disabled={busy()} onClick={() => void reader.refresh(source().id)}>{busy() ? t('Updating…') : t('Refresh')}</button>
        <button type="button" aria-pressed={source().keep ? 'true' : 'false'} onClick={() => void reader.keep(source().id, !source().keep)}>{source().keep ? t('Undo keep') : t('Keep')}</button>
        <button type="button" onClick={() => { const { id } = source(); show(); void reader.unsubscribe([id]) }}>{t('Unsubscribe')}</button>
      </div>
    </header>
  }
  const pick = (run: () => void) => () => { menu.open = false; run() }
  const Heading = () => <header class="reader-entries-heading">
    <div><h2>{current()?.name ?? t('Latest from everyone')}</h2>
      <Show when={current()}>{source => <p title={source().score?.reason || source().description || undefined}><b class="x-score" data-level={level(source().score?.score)}>{source().score?.score ?? '–'}</b> {source().score?.reason || source().description || t('Not scored')}</p>}</Show></div>
    <button type="button" title={t('Mark all as read')} aria-label={t('Mark all as read')} disabled={!(current()?.unread ?? reader.unread())} onClick={() => { setPosts(rows => rows.map(row => ({ ...row, read: true }))); void reader.markAll(chosen()) }}>✓</button>
    <details ref={menu} class="reader-more" onFocusOut={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false }}>
      <summary aria-label={t('More')}>⋯</summary>
      <div>
        <Show when={current()}>{source => <>
          <button type="button" disabled={reader.refreshing().has(source().id)} onClick={pick(() => void reader.refresh(source().id))}>{t('Refresh')}</button>
          <button type="button" onClick={pick(() => open(source().page))}>{t('Open the website')} ↗</button>
          <button type="button" onClick={pick(() => void reader.keep(source().id, !source().keep))}>{source().keep ? t('Undo keep') : t('Keep')}</button>
          <button type="button" onClick={pick(() => { const { id } = source(); show(); void reader.unsubscribe([id]) })}>{t('Unsubscribe')}</button>
        </>}</Show>
        <Show when={waiting()}><button type="button" disabled={!!reader.summarizing().size} onClick={pick(() => { setNotice(''); void write(posts()) })}>{t('Summarize {0} posts with GPT', Math.min(12, waiting()))}</button></Show>
        <label><input type="checkbox" checked={reader.auto()} onChange={event => reader.setAuto(event.currentTarget.checked)} />{t('Always when I open an account')}</label>
      </div>
    </details>
  </header>
  return <section class="source-panel daily-news reader" onKeyDown={keys} data-view={adding() || !reader.sources().length ? 'add' : stream() ? 'stream' : 'articles'} data-reading={article() ? '' : undefined} aria-label={t('Subscriptions')} data-picked={picked() || adding() ? '' : undefined}>
    <header class="sources-heading">
      <button type="button" onClick={() => { if (article() && getComputedStyle(scroller).display === 'none') setOpened(undefined); else if ((picked() || adding()) && getComputedStyle(scroller.previousElementSibling!).display === 'none') { setPicked(false); setAdding(false) } else props.back() }} aria-label={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{t('Subscriptions')}</strong>
      <span class="reader-heading-tools">
        <button type="button" onClick={() => showSubscriptionReview(reader, props.open)}>{t('Scores and clean-up')}</button>
        <button type="button" onClick={() => setAdding(true)}>{t('＋ Subscribe')}</button>
      </span>
    </header>
    <div class="reader-columns">
      <nav class="reader-list" aria-label={t('Accounts')}>
        <input type="search" value={words()} placeholder={t('Find an account')} aria-label={t('Find an account')} onInput={event => setWords(event.currentTarget.value)} />
        <div class="reader-filter">
          <button type="button" aria-pressed={everyone() ? 'false' : 'true'} onClick={() => { setEveryone(false); remember(allKey, '0') }}>{t('Unread')}</button>
          <button type="button" aria-pressed={everyone() ? 'true' : 'false'} onClick={() => { setEveryone(true); remember(allKey, '1') }}>{t('All')}</button>
          <select aria-label={t('Order')} value={order()} onChange={event => { const next = event.currentTarget.value as Order; setOrder(next); remember(orderKey, next) }}>
            <option value="score">{t('By score')}</option><option value="latest">{t('By time')}</option>
          </select>
        </div>
        <div class="reader-accounts">
          <button type="button" class="reader-row" aria-current={!adding() && chosen() === undefined ? 'true' : undefined} onClick={() => show()}>
            <span><strong>{t('Latest from everyone')}</strong></span><Show when={reader.unread()}><em>{number(reader.unread())}</em></Show>
          </button>
          <For each={listed()} keyed={row => row.id}>{row => (
            <button type="button" class="reader-row" title={row().score?.reason || undefined} aria-current={!adding() && chosen() === row().id ? 'true' : undefined} data-unread={row().unread ? '' : undefined} onClick={() => show(row().id)}>
              <b class="x-score" data-level={level(row().score?.score)}>{row().score?.score ?? '–'}</b>
              <span><strong>{row().name}</strong><small>{row().handle ? '@' + row().handle : t('Feed')}</small></span>
              <Show when={row().unread}><em>{number(row().unread)}</em></Show>
            </button>
          )}</For>
          <Show when={!listed().length}><p class="daily-info">{words() ? t('No account with this name.') : reader.sources().length ? t('All read.') : t('No subscriptions yet.')}</p></Show>
        </div>
      </nav>
      <div class="daily-scroll reader-posts" ref={scroller}>
        <div class="daily-body">
          <Show when={reader.failed()}><p role="alert" class="daily-info">{t('Could not read the saved posts.')}</p></Show>
          <Show when={reader.cleanupDue()}>{count => <div class="reader-cleanup" role="status">
            <span>{t('{0} accounts brought you little: a low score, long silent, or never opened. Have a look?', count())}</span>
            <button type="button" class="ob-button ob-button-primary" onClick={review}>{t('Clean up')}</button>
            <button type="button" class="ob-button" onClick={() => reader.cleanupSeen()}>{t('Remind me next week')}</button>
          </div>}</Show>
          <Show when={!adding() && (reader.sources().length || loading())} fallback={<AddFeed reader={reader} open={props.open} done={id => { setAdding(false); if (id) show(id) }} />}>
            <Show when={stream()} fallback={<>
              <Heading />
              <Show when={notice()}><p role="status" class="daily-info">{notice()}</p></Show>
              <For each={posts()} keyed={post => post.id}>{post => <Row post={post()} source={chosen() ? undefined : names().get(post().source)} chosen={opened() === post().id} choose={() => choose(post())} />}</For>
            </>}>
            <Show when={current()}>{source => <Tools source={source()} />}</Show>
            <div class="reader-summaries">
              <Show when={waiting() || reader.summarizing().size}><button type="button" disabled={!!reader.summarizing().size} onClick={() => { setNotice(''); void write(posts()) }}>
                {reader.summarizing().size ? t('Summarizing…') : t('Summarize {0} posts with GPT', Math.min(12, waiting()))}</button></Show>
              <label><input type="checkbox" checked={reader.auto()} onChange={event => reader.setAuto(event.currentTarget.checked)} />{t('Always when I open an account')}</label>
            </div>
            <Show when={notice()}><p role="status" class="daily-info">{notice()}</p></Show>
            <For each={posts()} keyed={post => post.id}>{post => <Post reader={reader} save={props.save} openNote={props.openNote} source={names().get(post().source)} post={post()} author={chosen() ? undefined : names().get(post().source)} fresh={fresh().has(post().id)}
              busy={reader.summarizing().has(post().id)} show={show} open={open} />}</For>
            </Show>
            <Show when={!posts().length && !loading()}><p>{current()?.failed ? t('Could not be read lately. The account may be private, or the feed has moved.') : current()?.checked === 0 || !chosen() ? t('Posts are being fetched. They appear here one account after the other.') : t('No posts.')}</p></Show>
            <Show when={more()}><button type="button" class="ob-button" onClick={() => void load(chosen(), posts().length + page, false)}>{t('Show more')}</button></Show>
          </Show>
        </div>
      </div>
      <div class="reader-reading" ref={pane}>
        <Show when={article()} fallback={<p class="reader-empty">{t('Choose an article to read')}</p>}>{post =>
          <Article reader={reader} post={post()} source={names().get(post().source)} back={() => setOpened(undefined)} step={step} show={show} open={open}
            summarize={() => { setNotice(''); void write([post()]) }} save={props.save} openNote={props.openNote} />}</Show>
      </div>
    </div>
  </section>
}
