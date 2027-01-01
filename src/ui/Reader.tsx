import { bindGalleryDrag } from './galleryDrag'
import { open as openFile, save as saveFile } from '@tauri-apps/plugin-dialog'
import { createEffect, createMemo, createSignal, flush, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { arrange, mentions, moved, opening, readingTime, recognize, flatQuestion, isQuestion, isTopic, suggestedFeeds, thin, type Comment, type Comments, type Post as ReaderPost, type Source } from '../core/reader'
import { locale, t } from '../i18n'
import type { Reader } from '../io/reader'
import { noteName, noteTitle } from '../core/articleNote'
import { articleBody, plainBody } from './articleBody'
import ContextMenu, { type ContextAction } from './ContextMenu'
import { tauriFileSystem } from '../io/tauri'
import { askText, confirmUnsubscribe } from './readerDialogs'
import PanelDivider from './PanelDivider'
import { pictureShape, sawPicture } from './pictureShape'
import { Rich } from './RichText'
import { signIn, SignInPrompt, signInSite } from './SiteLogin'
import { FollowingNotice, showFollowedOnX, showSubscriptionReview } from './SubscriptionReview'
import './dailyNews.css'
import './reader.css'

const page = 30
/** The columns the reader can make wider or narrower, in pixels. */
const columns = {
  list: { key: 'onebox.reader.list-width', least: 150, most: 360 },
  entries: { key: 'onebox.reader.entries-width', least: 250, most: 560 },
}
type Column = keyof typeof columns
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
const drawings = {
  refresh: 'M13.200 8a5.200 5.200 0 1 1-1.600-3.750M13.200 2.400v2.800h-2.800',
  note: 'M4 2.6h8v11l-4-2.8-4 2.8Z',
  talk: 'M2.6 3.4h10.8v7.4H7.6l-3 2.6v-2.6h-2Z',
  spark: 'M7 2.6c.5 3 1.5 4 4.4 4.5C8.500 7.600 7.500 8.600 7 11.600 6.500 8.600 5.500 7.600 2.600 7.100 5.500 6.600 6.500 5.600 7 2.600ZM12.200 10.200c.2 1.100.6 1.500 1.700 1.700-1.100.2-1.500.6-1.700 1.700-.2-1.100-.6-1.500-1.700-1.700 1.100-.2 1.500-.6 1.700-1.700Z',
  person: 'M8 7.600a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5ZM3.400 13.200c.3-2.300 2-3.600 4.600-3.600s4.300 1.300 4.600 3.600Z',
  plus: 'M8 3.300v9.400M3.300 8h9.400',
  time: 'M8 13.800A5.800 5.800 0 1 0 8 2.200a5.800 5.800 0 0 0 0 11.600ZM8 4.900V8l2.100 1.400',
}
const Glyph = (props: { name: keyof typeof drawings; filled?: boolean }) =>
  <svg width="16" height="16" viewBox="0 0 16 16" fill={props.filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={drawings[props.name]} /></svg>

/** The picture of a source, or the first letter of its name. */
function Icon(props: { source: Source }) {
  const [broken, setBroken] = createSignal('')
  /** Sites whose color everyone knows, for when their icon cannot be had. */
  const known = () => /^(?:rsshub:\/\/zhihu\/|https?:\/\/(?:[\w-]+\.)*zhihu\.com\/)/.test(props.source.url) ? '#1772f6' : undefined
  const hue = () => [...props.source.id].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 360, 7)
  return <span class="reader-icon" aria-hidden="true">
    <Show when={props.source.icon && broken() !== props.source.icon ? props.source.icon : undefined}
      fallback={<i style={{ background: known() ?? `hsl(${hue()} 45% 48%)` }}>{[...props.source.name.trim()][0]?.toUpperCase() ?? '·'}</i>}>
      {icon => <img src={icon()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(icon())} />}
    </Show>
  </span>
}

const titleOf = (post: ReaderPost) => post.title.replace(/:[a-z][\w+-]*:/g, '').trim() || opening(post, 90)
const level = (score?: number) => score === undefined ? '' : score >= 60 ? 'high' : score < 40 ? 'low' : ''

/** One post as it was published, with a summary above it when there is one. */
type Notes = {
  /** Saves a post as a note. `pictures` resolves to how many could not be copied. */
  save?: (post: ReaderPost, source: Source | undefined, name: string) => Promise<{ path: string; pictures: Promise<number> }>
  /** Where notes go today, or nothing when no workspace is open. */
  noteFolder?: () => string | undefined
  /** Opens a saved note. Resolves to false when it is not there any more. */
  openNote?: (path: string) => Promise<boolean>
}

/** Asks what a note is to be called. */
const askName = (initial: string, folder: string) => askText({ title: t('Save as a note'), label: t('Name'), initial, check: text => {
  const name = noteName(text)
  return { value: name || undefined, hint: `${folder}/${name || '…'}.md` }
} })

function SaveNote(props: Notes & { icon?: boolean; /** Why there is nothing whole to save yet. */ wait?: string; reader: Reader; post: ReaderPost; source?: Source }) {
  const [saving, setSaving] = createSignal(false)
  const [issue, setIssue] = createSignal('')
  const label = () => saving() ? t('Saving…') : props.post.note ? t('Open the note') : t('Save as a note')
  async function save() {
    const post = props.post
    const folder = props.noteFolder?.()
    setIssue('')
    if (!folder) return setIssue(t('Open a workspace first'))
    const name = await askName(noteName(noteTitle(post, props.source?.name ?? '')), folder)
    if (!name) return
    setSaving(true)
    try {
      const { path, pictures } = await props.save!(post, props.source, name)
      await props.reader.noted(post.id, path)
      setSaving(false)
      setIssue(t('Saved. Copying the pictures…'))
      const missed = await pictures.catch(() => -1)
      setIssue(missed > 0 ? t('{0} pictures could not be copied and stay on the web.', missed) : missed < 0 ? t('The pictures could not be copied and stay on the web.') : '')
    } catch { setIssue(t('Could not save')) } finally { setSaving(false) }
  }
  async function open() {
    const { id, note } = props.post
    if (await props.openNote?.(note!)) return
    setIssue(t('The note is not there any more. You can save it again.'))
    await props.reader.noted(id, null)
  }
  return <>
    <button type="button" class={props.icon ? 'reader-tool' : 'daily-toggle'} title={!props.post.note && props.wait || (props.icon ? label() : undefined)} disabled={saving() || (!props.post.note && !!props.wait)} onClick={() => void (props.post.note ? open() : save())}>
      <Show when={props.icon}><Glyph name="note" filled={!!props.post.note} /></Show><span>{label()}</span></button>
    <Show when={issue()}><span role="status" class="reader-issue">{issue()}</span></Show>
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
        <Show when={props.save}><SaveNote reader={props.reader} post={post()} source={props.source} save={props.save} noteFolder={props.noteFolder} openNote={props.openNote} /></Show></div>
    </div>
  </article>
}

function Row(props: { post: ReaderPost; source?: Source; chosen: boolean; choose: () => void; menu: (event: MouseEvent) => void }) {
  const picture = () => props.post.data.media?.[0]?.image
  return <button type="button" class="reader-entry" data-post={props.post.id} data-read={props.post.read ? '' : undefined} aria-current={props.chosen ? 'true' : undefined} onClick={() => props.choose()} onContextMenu={event => { event.preventDefault(); props.menu(event) }}>
    <Show when={!props.post.read}><i class="reader-new" role="img" aria-label={t('New')} /></Show>
    <Show when={props.source}>{source => <Icon source={source()} />}</Show>
    <span class="reader-entry-text">
      <small><Show when={props.source}>{source => <b>{source().name}</b>}</Show><i>{props.source ? '\u00a0· ' : ''}{ago(props.post.at)}</i></small>
      <strong>{titleOf(props.post)}</strong>
    </span>
    <Show when={picture()}>{image => <img src={image()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" style={{ '--shape': pictureShape(props.post.source) }}
      onLoad={event => sawPicture(props.post.source, image(), event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)} onError={event => { event.currentTarget.hidden = true }} />}</Show>
  </button>
}

function Answer(props: { comment: Comment; brief?: boolean; to?: string; open: (url: string) => void }) {
  let page!: HTMLDivElement
  const [broken, setBroken] = createSignal(false)
  createEffect(() => props.comment.html, html => {
    const made = articleBody(html, '', url => props.open(url))
    page.replaceChildren(made.body)
    void made.highlight()
  })
  return <li id={`reader-comment-${props.comment.number}`}>
    <Show when={!props.brief}><span class="reader-icon" aria-hidden="true"><Show when={!broken() && props.comment.avatar} fallback={<i style={{ background: 'var(--ob-text-secondary)' }}>{[...props.comment.name][0]?.toUpperCase()}</i>}>
      {avatar => <img src={avatar()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(true)} />}</Show></span></Show>
    <div>
      <Show when={!props.brief}><p class="reader-comment-by"><b>{props.comment.name}</b><Show when={props.comment.at}>{at => <span>{ago(Date.parse(at()))}</span>}</Show>
        <Show when={props.to}>{to => <span>{t('to {0}', to())}</span>}</Show>
        <Show when={props.comment.likes}>{likes => <span>{t('{0} likes', number(likes()))}</span>}</Show></p></Show>
      <div class="reader-prose" ref={page} />
    </div>
  </li>
}

function Answers(props: { comments: Comments; label: string; question?: boolean; open: (url: string) => void }) {
  const names = createMemo(() => new Map(props.comments.rows.map(row => [row.number, row.name])))
  return <section class={['reader-comments', { 'reader-answers': !!props.question }]} aria-label={props.label}>
    <Show when={!props.question}><h2>{props.label} <small>{number(props.comments.total)}</small></h2></Show>
    <ol><For each={props.comments.rows} keyed={row => row.number}>{row => <Answer comment={row()} brief={props.question} to={row().to ? names().get(row().to!) : undefined} open={props.open} />}</For></ol>
    <Show when={props.comments.total > props.comments.rows.length}><p class="reader-end">{t('The first {0} are shown.', number(props.comments.rows.length))}</p></Show>
  </section>
}

/** Requests to read a question again that were met. */
const met = new WeakSet<object>()
/** The sign-in window for Zhihu comes up by itself once. After that there is the button. */
let offered = false

/** A question is mostly its answers, so what is done with it waits for them. */
const awaited = (reader: Reader, post: ReaderPost) => isQuestion(post.url) && reader.fetching().has(post.id) ? t('Available once the answers are here') : undefined

/** One article to read: as it was laid out by its author, and in the type of Onebox. */
function Article(props: { reader: Reader; post: ReaderPost; summarize: () => void; reload: () => void; again?: { id: number; count: number }; source?: Source; show: (id: string) => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  const post = () => props.post
  let page!: HTMLDivElement
  const reading = () => reader.fetching().has(post().id)
  const link = (event: MouseEvent) => { event.preventDefault(); props.open(post().url) }
  const [heads, setHeads] = createSignal<{ text: string; level: number; at: HTMLElement }[]>([])
  const [progress, setProgress] = createSignal<number>()
  const [active, setActive] = createSignal(-1)
  const pane = () => page.closest<HTMLElement>('.reader-reading')
  function measure() {
    const view = pane()
    if (!view) return
    const room = view.scrollHeight - view.clientHeight
    setProgress(room > 80 ? Math.min(100, Math.round(view.scrollTop / room * 100)) : undefined)
    const top = view.getBoundingClientRect().top + 110
    setActive(untrack(heads).findLastIndex(head => head.at.getBoundingClientRect().top <= top))
  }
  onSettled(() => {
    const view = pane()
    let frame = 0
    const later = () => { frame ||= requestAnimationFrame(() => { frame = 0; measure() }) }
    view?.addEventListener('scroll', later, { passive: true })
    // Pictures make the text longer as they arrive.
    const size = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(later)
    size?.observe(page)
    return () => { view?.removeEventListener('scroll', later); size?.disconnect(); cancelAnimationFrame(frame) }
  })
  const question = () => isQuestion(post().url)
  /** The question whose page was read, or waited for long enough. */
  const [settled, setSettled] = createSignal<number>()
  /** The feed has a description without its layout, which is only shown when the page cannot be read. */
  const pending = () => question() && !post().whole && settled() !== post().id
  /** What can be jumped to: the headings, and the answers. */
  function outline() {
    setHeads([...page.querySelectorAll<HTMLElement>('h2, h3'), ...page.closest('article')!.querySelectorAll<HTMLElement>('.reader-answers > ol > li')]
      .map(at => at.localName === 'li' ? { at, text: t('Answer {0}', [...at.parentElement!.children].indexOf(at) + 1), level: 2 } : { at, text: at.textContent!.trim(), level: Number(at.localName[1]) }).filter(head => head.text).slice(0, 30))
    measure()
  }
  createEffect(() => ({ id: post().id, text: post().text, title: post().title, wait: pending(), flat: flatQuestion(post()) }), ({ id, text, title, wait, flat }) => {
    let current = true
    if (wait) {
      page.replaceChildren()
      outline()
      return
    }
    void (flat ? Promise.resolve(flat) : reader.html(id)).then(html => {
      if (!current) return
      const made = html ? articleBody(html, title, url => props.open(url)) : undefined
      // Structure without words is worth less than the plain text.
      if (made && (made.body.textContent!.trim().length >= Math.min(80, text.length / 2) || !text)) {
        page.replaceChildren(made.body)
        void made.highlight()
      } else page.replaceChildren(plainBody(text))
      outline()
    })
    return () => { current = false }
  })
  const [comments, setComments] = createSignal<Comments>()
  const [asking, setAsking] = createSignal(false)
  // An effect runs with every update of the list, a memo only passes on another article.
  const opened = createMemo(() => post().id)
  createEffect(() => opened(), () => {
    let current = true
    setComments(undefined)
    setAsking(isTopic(untrack(post).url))
    void reader.comments(untrack(post), found => { if (current) { setComments(found); setAsking(false) } }).catch(() => {}).finally(() => { if (current) setAsking(false) })
    return () => { current = false }
  })
  createEffect(() => comments(), () => { if (untrack(question)) outline() })
  const [issue, setIssue] = createSignal<'' | 'login' | 'verify' | 'failed'>('')
  // Set once the reader has signed in, or passed the check, to read the question after all.
  const [cleared, setCleared] = createSignal({ id: 0, count: 0 })
  const clear = (id: number) => setCleared(last => ({ id, count: last.count + 1 }))
  // Whoever goes through the list quickly does not visit every question.
  const visit = createMemo(() => `${post().id} ${props.again?.id === post().id ? props.again.count : 0} ${cleared().id === post().id ? cleared().count : 0}`)
  createEffect(() => visit(), () => {
    setIssue('')
    const again = untrack(() => props.again)
    const { id } = untrack(post)
    if (!untrack(question)) return
    let current = true
    const wanted = [again, untrack(cleared)].filter(request => request?.id === id && !met.has(request))
    for (const request of wanted) met.add(request!)
    const settle = () => { if (current) setSettled(id) }
    const enough = setTimeout(settle, 10000)
    const timer = setTimeout(() => {
      reader.question(untrack(post), wanted.length > 0).then(found => { if (current && found) setComments(found); settle() }, error => {
        settle()
        if (!current) return
        const login = signInSite(error) === 'zhihu'
        setIssue(login ? 'login' : error instanceof Error && error.message === 'site-verify' ? 'verify' : 'failed')
        if (!login || offered) return
        offered = true
        void signIn('zhihu', { reason: t('Zhihu only shows answers after sign-in.') }).then(ok => { if (ok) clear(id) })
      })
    }, wanted.length ? 0 : 250)
    return () => { current = false; clearTimeout(timer); clearTimeout(enough) }
  })
  return <article class="reader-page" data-post={post().id}>
    <Show when={heads().length > 1 || progress() !== undefined}><aside class="reader-toc"><div>
      <Show when={heads().length > 1}><nav aria-label={t('Contents')}><For each={heads()}>{(head, index) =>
        <button type="button" data-level={head.level} aria-current={active() === index() ? 'true' : undefined} onClick={() => head.at.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })}><i /><span>{head.text}</span></button>}</For></nav></Show>
      <Show when={progress() !== undefined}><small>{progress()}%</small></Show>
    </div></aside></Show>
    <header>
      <h1><Show when={question()} fallback={titleOf(post())}><a href={post().url} title={post().url} onClick={link}>{titleOf(post())}</a></Show></h1>
      <Show when={!question()}><p>
        <Show when={props.source}>{source => <button type="button" onClick={() => props.show(source().id)}><Icon source={source()} />{source().name}</button>}</Show>
        <Show when={post().data.author}>{author => <span><Glyph name="person" />{author()}</span>}</Show>
        <span title={moment.format(post().at)}><Glyph name="time" />{ago(post().at)}<Show when={post().text.length > 200}> · {t('{0} min read', readingTime(post().text))}</Show></span>
      </p></Show>
    </header>
    <div class="reader-corner">
    <Show when={question() && issue() !== 'login' && issue() !== 'verify'}>
      <button type="button" class="reader-tool" aria-busy={reading() ? 'true' : undefined} disabled={reading()} onClick={() => props.reload()}><Glyph name="refresh" /><span>{t('Reload answers')}</span></button></Show>
    <Show when={!post().summary && !reader.summarizing().has(post().id) && (reader.needsSummary(post()) || post().text.length > 100 || (question() && (post().whole || reading())))}>
      <button type="button" class="reader-tool reader-summarize" disabled={!!awaited(reader, post())} title={awaited(reader, post())} onClick={() => props.summarize()}><Glyph name="spark" /><span>{t('Summarize with GPT')}</span></button></Show>
    </div>
    <Show when={post().summary || reader.summarizing().has(post().id)}><section class="reader-summary" aria-label={t('AI summary')}>
      <h2><Glyph name="spark" /><span>{t('AI summary')}</span></h2>
      <Show when={post().summary} fallback={<div class="daily-expected" role="status" aria-label={t('Summarizing…')}><i /><i /></div>}>{summary => <>
        <p><Rich text={summary().text} /></p>
        <Show when={summary().points?.length}><ul><For each={summary().points}>{point => <li><Rich text={point} /></li>}</For></ul></Show>
      </>}</Show>
    </section></Show>
    <div class="reader-prose" ref={page} />
    <Show when={reading() || pending()}><div role="status"><p class="reader-loading"><i class="reader-spin" />{question() ? t('Loading the question and its answers…') : t('Reading the article…')}</p>
      <div class="daily-expected" aria-hidden="true"><i /><i /><i /><i /></div></div></Show>
    <Show when={thin(post()) && reader.closed().has(post().id) && !reading()}><p class="reader-whole"><span role="status">{t('The article could not be read here.')}</span>
      <a href={post().url} onClick={link}>{t('Original')} ↗</a>
      <button type="button" onClick={() => void reader.readWhole(post())}>{t('Try again')}</button></p></Show>
    <Show when={issue() === 'failed'}><p class="reader-end" role="status">{t('The answers could not be read. They appear here when you open this again.')}</p></Show>
    <Show when={issue() === 'login'}><SignInPrompt site="zhihu" reason={t('Zhihu only shows answers after sign-in. Sign in once, and the top answers appear here.')} onDone={() => clear(post().id)} /></Show>
    <Show when={issue() === 'verify'}><SignInPrompt site="zhihu" verify={/\/question\/(\d+)/.exec(post().url)?.[1]} reason={t('Zhihu wants to check that you are a person. The answers appear here afterwards.')} action={t('Verify on Zhihu')} onDone={() => clear(post().id)} /></Show>
    <Show when={comments()?.rows.length ? comments() : undefined}>{found => <Answers comments={found()} question={question()} label={question() ? t('Top answers') : t('Comments')} open={props.open} />}</Show>
    <Show when={asking()}><p class="reader-end" role="status">{t('Reading the comments…')}</p></Show>
  </article>
}

function AddFeed(props: { reader: Reader; done: (id?: string) => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  let field!: HTMLInputElement
  let hub!: HTMLInputElement
  const [busy, setBusy] = createSignal('')
  const [issue, setIssue] = createSignal('')
  const [login, setLogin] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const [active, setActive] = createSignal(0)
  const kind = () => recognize(typed())
  const kinds = { x: t('X account'), post: t('The author of a post on X'), rsshub: 'RSSHub', web: t('Website or RSS: the feed is found by itself') }
  const [server, setServer] = createSignal(false)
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
          : text === 'no-rsshub' ? t('No RSSHub server gave this route just now. Check the route, try again later, or enter a server of your own below.')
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
    <p>{t('Paste any address: an X account or post, a website, an RSS feed or an RSSHub route. Onebox finds out which it is. Type @ to choose from whom you follow on X.')}</p>
    <form onSubmit={event => { event.preventDefault(); void add(field.value) }}>
      <input ref={field} type="text" spellcheck={false} autocomplete="off" autocapitalize="off" placeholder={t('Address, @name, or rsshub://…')} aria-label={t('Address or name')}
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
    <Show when={!offers().length && kind()}>{found => <p class="reader-kind"><b data-kind={found().kind}>{kinds[found().kind]}</b> {found().name}</p>}</Show>
    <Show when={typed().trim().startsWith('@') && !reader.x.list() && !reader.x.work()}>
      <p class="daily-info">{t('Read your following list below once, and @ finds the people in it.')}</p>
    </Show>
    <Show when={login()}><SignInPrompt site="x" reason={t('X shows the author of this address only after signing in.')} onDone={() => void add(login())} /></Show>
    <Show when={issue()}><p role="alert" class="daily-info">{issue()}</p></Show>
    <h3>{t('Suggestions')}</h3>
    <ul class="reader-suggestions"><For each={suggestedFeeds}>{feed => <li><span>{feed.title}<Show when={feed.url.startsWith('rsshub:')}><small class="reader-hub">RSSHub</small></Show></span>
      <button type="button" class="ob-button" disabled={!!busy() || have(feed.url)} onClick={() => void add(feed.url)}>
        {have(feed.url) ? t('Subscribed') : busy() === feed.url ? t('Adding…') : t('Subscribe')}</button></li>}</For></ul>
    <p class="reader-hubs"><a href="https://docs.rsshub.app/routes/popular" onClick={event => { event.preventDefault(); props.open('https://docs.rsshub.app/routes/popular') }}>{t('Find more on RSSHub')} ↗</a>
      <button type="button" aria-expanded={server() ? 'true' : 'false'} onClick={() => setServer(!server())}>{t('My RSSHub server')}</button></p>
    <Show when={server()}><form class="reader-server" onSubmit={event => { event.preventDefault(); const address = hub.value.trim().replace(/\/+$/, ''); if (address && !/^https:\/\/[^\s/]+\.[^\s/]+(?:\/\S*)?$/.test(address)) { setIssue(t('Enter an address that begins with https://')); return } reader.setHub(address); setServer(false) }}>
      <input ref={hub} type="text" inputmode="url" spellcheck={false} autocomplete="off" value={reader.hub()} placeholder="https://rsshub.example.com" aria-label={t('My RSSHub server')} />
      <button type="submit" class="ob-button">{t('Save')}</button>
      <p>{t('Asked first. Without one, Onebox asks public servers run by volunteers, who can see which routes are read.')}</p>
    </form></Show>
    <Transfer reader={reader} />
    <Show when={reader.x.list()} fallback={<Connect reader={reader} />}>
      <h3>{t('From whom you follow on X')}</h3>
      <p>{t('Following is not subscribing. Choose the ones you want to read here.')}</p>
      <button type="button" class="ob-button" onClick={() => showFollowedOnX(reader, props.open)}>{t('Choose from {0} accounts…', number(reader.followed().length))}</button>
    </Show>
  </section>
}

const listFilter = { name: 'OPML', extensions: ['opml', 'xml'] }
/** Takes the list of subscriptions to another computer, or from another reader. */
function Transfer(props: { reader: Reader }) {
  const reader = untrack(() => props.reader)
  const [busy, setBusy] = createSignal(false)
  const [done, setDone] = createSignal('')
  const run = (work: () => Promise<string | undefined>) => async () => {
    setBusy(true)
    setDone('')
    try { setDone(await work() ?? '') }
    catch (error) { setDone(error instanceof Error && error.message === 'no-opml' ? t('This file holds no list of subscriptions.') : t('That did not work. Try again.')) }
    finally { setBusy(false) }
  }
  const give = run(async () => {
    const path = await saveFile({ defaultPath: `Onebox-${t('Subscriptions')}-${new Date().toLocaleDateString('sv')}.opml`, filters: [{ name: 'OPML', extensions: ['opml'] }] })
    if (!path) return
    await tauriFileSystem.writeText(path, reader.list())
    return t('Exported {0} subscriptions. Import the file on the other computer.', number(reader.sources().length))
  })
  const take = run(async () => {
    const path = await openFile({ multiple: false, filters: [listFilter] })
    if (typeof path !== 'string') return
    const { added, all } = await reader.take(await tauriFileSystem.readText(path))
    return t('Added {0} of {1}. The others were here already.', number(added), number(all))
  })
  return <section class="reader-transfer">
    <h3>{t('Another computer')}</h3>
    <p>{t('Take the list along as an OPML file, which other readers understand, too. Articles are not in it, each computer fetches them itself.')}</p>
    <div><button type="button" class="ob-button" disabled={busy() || !reader.sources().length} onClick={give}>{t('Export subscriptions…')}</button>
      <button type="button" class="ob-button" disabled={busy()} onClick={take}>{t('Import subscriptions…')}</button></div>
    <Show when={done()}><p role="status" class="daily-info">{done()}</p></Show>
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

/** How wide the list and an article are when the window makes room for both. */
const comfortable = { list: 320, article: 620 }

export default function ReaderPanel(props: Notes & { reader: Reader; back: () => void; open: (url: string) => void
  /** Makes the window wider by so much. Resolves when it is. */
  widen?: (by: number) => Promise<void> }) {
  const reader = untrack(() => props.reader)
  let sidebar!: HTMLElement
  let scroller!: HTMLDivElement
  let pane!: HTMLDivElement
  /** The article that is open. X accounts are read as a stream instead. */
  const [opened, setOpened] = createSignal<number>()
  const [chosen, setChosen] = createSignal<string>()
  const [picked, setPicked] = createSignal(false)
  const [adding, setAdding] = createSignal(false)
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
  const listed = createMemo(() => arrange(reader.sources()))
  const [menuAt, setMenuAt] = createSignal<{ id: string; post?: ReaderPost; x: number; y: number }>()
  let accounts!: HTMLDivElement
  let ordering!: HTMLDivElement
  let drag: ReturnType<typeof bindGalleryDrag> | undefined
  onSettled(() => {
    drag = bindGalleryDrag(ordering, (from, to, after) => {
      const ids = arrange(untrack(reader.sources)).map(row => row.id)
      void reader.order(moved(untrack(reader.sources), from, after ? ids[ids.indexOf(to) + 1] : to))
    }, '.reader-row', '.reader-accounts')
    return () => drag?.destroy()
  })
  // Another computer's order, or a new subscription, may arrive in the middle of it.
  createEffect(() => listed().map(row => row.id).join('\n'), () => drag?.cancel())
  /** Moves a row by some places. */
  function shift(id: string, by: number) {
    const ids = arrange(reader.sources()).map(row => row.id)
    const at = ids.indexOf(id)
    const to = Math.max(0, Math.min(ids.length - 1, at + by))
    if (at >= 0 && to !== at) void reader.order(moved(reader.sources(), id, ids[to > at ? to + 1 : to]))
  }
  function nudge(event: KeyboardEvent, id: string) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    shift(id, event.key === 'ArrowUp' ? -1 : 1)
  }
  async function leave({ id, name }: Source) {
    if (!await confirmUnsubscribe(name)) return
    if (chosen() === id) show()
    await reader.unsubscribe([id])
  }
  async function rename({ id, name, title, alias }: Source) {
    const own = title || (alias ? '' : name)
    const answer = await askText({ title: t('Rename'), label: t('Name'), initial: name, placeholder: own,
      check: text => ({ value: text.trim().length <= 100 ? text.trim() : undefined, hint: own ? t('Leave it empty for its own name: {0}', own) : t('Leave it empty for its own name.') }) })
    if (answer !== undefined && answer !== name) await reader.rename(id, answer === own ? '' : answer).catch(() => { setNotice(t('Could not save')) })
  }
  const [discarded, setDiscarded] = createSignal<ReaderPost>()
  let undoing: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(undoing))
  function discard(post: ReaderPost) {
    if (untrack(opened) === post.id) setOpened(undefined)
    setPosts(rows => rows.filter(row => row.id !== post.id))
    setDiscarded(post)
    clearTimeout(undoing)
    undoing = setTimeout(() => { setDiscarded(undefined) }, 6000)
    void reader.discard(post.id).catch(() => { setDiscarded(undefined); setNotice(t('Could not delete')); void load(untrack(chosen), Math.max(page, untrack(posts).length), false) })
  }
  function undo() {
    const post = untrack(discarded)
    clearTimeout(undoing)
    setDiscarded(undefined)
    if (post) void reader.discard(post.id, false)
  }
  const postActions = (post: ReaderPost): ContextAction[] => [
    ...(isQuestion(post.url) ? [{ label: t('Reload answers'), run: () => reread(post) }] : []),
    { label: t('Refresh the list'), run: () => refresh(chosen()) },
    { label: t('Delete'), separator: true, run: () => discard(post) },
  ]
  /** For one source, or without a name for all of them. */
  const actions = (id: string): ContextAction[] => {
    if (!id) return [{ label: t('Refresh'), run: () => refresh() }, ...(reader.unread() ? [{ label: t('Mark all as read'), run: () => markAll() }] : []),
      ...(reader.sources().some(row => row.position != null) ? [{ label: t('Order by latest update'), separator: true, run: () => void reader.order([]) }] : [])]
    const source = names().get(id)
    if (!source) return []
    const at = listed().findIndex(row => row.id === id)
    const last = listed().length - 1
    return [
      ...(source.unread ? [{ label: t('Mark all as read'), run: () => markAll(id) }] : []),
      { label: t('Refresh'), run: () => refresh(id) },
      { label: t('Rename'), run: () => void rename(source) },
      ...(at > 0 ? [{ label: t('Move to top'), separator: true, run: () => shift(id, -at) }, { label: t('Move up'), run: () => shift(id, -1) }] : []),
      ...(at < last ? [{ label: t('Move down'), separator: at === 0, run: () => shift(id, 1) }] : []),
      { label: t('Unsubscribe'), separator: true, run: () => void leave(source) },
    ]
  }
  const width = (column: Column) => { const { key, least, most } = columns[column]; const value = Number(saved(key)); return value >= least && value <= most ? value : undefined }
  const [widths, setWidths] = createSignal<{ [column in Column]?: number }>({ list: width('list'), entries: width('entries') })
  let from = 0
  const resizing = (column: Column) => (on: boolean) => {
    if (on) from = (column === 'list' ? sidebar : scroller).getBoundingClientRect().width
    else { const value = untrack(widths)[column]; if (value) remember(columns[column].key, String(value)) }
  }
  const resize = (column: Column) => (delta: number) => {
    if (column === 'entries') setKept(undefined)
    const { least, most } = columns[column]
    setWidths(old => ({ ...old, [column]: Math.round(Math.max(least, Math.min(most, from - delta))) }))
    flush()
  }
  let task = 0
  /** How many new posts wait above the list. */
  const [newer, setNewer] = createSignal(0)

  async function load(source: string | undefined, count: number, first: boolean) {
    const id = ++task
    if (first) setLoading(true)
    try {
      const rows = (await reader.posts({ source, unread: false, limit: count })).filter(post => source || names().has(post.source))
      if (id !== task) return
      const shown = untrack(posts)
      const known = new Set(shown.map(post => post.id))
      // Whoever has scrolled down keeps the place. What is new waits above until it is asked for.
      const news = !first && shown.length && scroller.scrollTop > 80 ? rows.filter(post => !known.has(post.id) && post.at >= shown[0].at) : []
      setNewer(news.length)
      setPosts(news.length ? rows.filter(post => !news.includes(post)) : rows)
      setMore(rows.length >= count && count < 500)
      const unread = rows.filter(post => !post.read)
      if (unread.length) setFresh(old => new Set([...old, ...unread.map(post => post.id)]))
      // Opening an account on X is reading it. Articles are read one by one.
      if (source?.startsWith('x:')) await reader.markRead(unread)
    } catch { if (id === task) setNotice(t('Could not read the saved posts.')) }
    finally { if (id === task) setLoading(false) }
  }
  function showNewer() {
    scroller.scrollTop = 0
    setNewer(0)
    void load(untrack(chosen), Math.max(page, untrack(posts).length), false)
  }
  /** Shows older posts of the same source as the end of the list comes near. They are read from this computer, nothing is fetched. */
  let extending = false
  async function extend() {
    if (untrack(newer) && scroller.scrollTop < 8) return showNewer()
    if (extending || !untrack(more) || untrack(loading) || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 900) return
    extending = true
    try { await load(untrack(chosen), untrack(posts).length + page, false) } finally { extending = false }
  }
  function show(source?: string) {
    setAdding(false)
    setChosen(source)
    setPicked(true)
    setFresh(new Set<number>())
    setNotice('')
    setPosts([])
    setNewer(0)
    setOpened(undefined)
    scroller.scrollTop = 0
    void load(source, page, true)
    if (source) void reader.visit(source)
  }
  async function write(rows: readonly ReaderPost[], needed = true) {
    const result = await reader.summarize(needed ? rows.filter(reader.needsSummary) : rows)
    if (result) setNotice(result === 'signedOut' ? t('Sign in with ChatGPT in the AI sidebar first') : result === 'closed' ? t('None of these articles could be read here.') : t('GPT could not write the summaries. Try again later.'))
  }
  /** The width of the list beside the article that the window made room for. */
  const [kept, setKept] = createSignal<number>()
  const [widening, setWidening] = createSignal(false)
  /** Two columns: the article comes out on the right. The list gives it what it can spare, and the window adds the rest.
   *  Where the window cannot grow, the article takes the place of the list. */
  function makeRoom() {
    if (!props.widen || untrack(widening) || getComputedStyle(pane).display !== 'none' || getComputedStyle(scroller).display === 'none' || getComputedStyle(sidebar).display === 'none') return
    const own = scroller.getBoundingClientRect().width
    if (!own) return
    const list = untrack(widths).entries ?? comfortable.list
    setKept(list)
    setWidening(true)
    void props.widen(list + comfortable.article - own).catch(() => {}).finally(() => { if (getComputedStyle(pane).display === 'none') setKept(undefined); setWidening(false) })
  }
  function choose(post: ReaderPost) {
    makeRoom()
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
    const gone = arrows && (event.key === 'Backspace' || event.key === 'Delete') ? posts().find(post => post.id === opened()) : undefined
    if (gone) { event.preventDefault(); return discard(gone) }
    const by = event.key === 'j' || (arrows && event.key === 'ArrowDown') ? 1 : event.key === 'k' || (arrows && event.key === 'ArrowUp') ? -1 : 0
    if (!by) return
    event.preventDefault()
    step(by)
  }
  createEffect(() => reader.changes(), () => { void load(untrack(chosen), Math.max(page, untrack(posts).length), false) })
  const open = (url: string) => props.open(url)
  const waiting = () => posts().filter(reader.needsSummary).length
  const review = () => { reader.cleanupSeen(); showSubscriptionReview(reader, props.open) }
  const Outcome = () => <Show when={pulling() ? t('Updating…') : outcome()}>{text => <span class="reader-outcome" role="status">{text()}</span>}</Show>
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
        <Outcome />
        <button type="button" disabled={busy()} onClick={() => void refresh(source().id)}>{busy() ? t('Updating…') : t('Refresh')}</button>
        <button type="button" aria-pressed={source().keep ? 'true' : 'false'} onClick={() => void reader.keep(source().id, !source().keep)}>{source().keep ? t('Undo keep') : t('Keep')}</button>
        <button type="button" onClick={() => void leave(source())}>{t('Unsubscribe')}</button>
      </div>
    </header>
  }
  const [pulling, setPulling] = createSignal<{ source?: string }>()
  const [outcome, setOutcome] = createSignal('')
  const [again, setAgain] = createSignal<{ id: number; count: number }>()
  let telling: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(telling))
  /** Reads the page of a question again, when the reader asks for just that. */
  function reread(post: ReaderPost) {
    if (untrack(opened) !== post.id) choose(post)
    setAgain(last => ({ id: post.id, count: (last?.count ?? 0) + 1 }))
  }
  /** Looks for new posts by hand, and says what came of it. An open article stays as it is. */
  async function refresh(id?: string) {
    if (untrack(pulling)) return
    clearTimeout(telling)
    setOutcome('')
    setPulling({ source: id })
    // Quicker than that, nobody would see that something was done.
    const [found] = await Promise.all([(id ? reader.refresh(id) : reader.refreshAll()).catch(() => undefined), new Promise(resolve => setTimeout(resolve, 500))])
    setPulling(undefined)
    setOutcome(found === undefined ? t('Could not update') : found ? t('{0} new', number(found)) : t('Up to date'))
    telling = setTimeout(() => { setOutcome('') }, 4000)
  }
  const checked = () => { const times = (current() ? [current()!] : reader.sources()).map(row => row.checked).filter(at => at > 1); return times.length ? Math.max(...times) : undefined }
  function markAll(id?: string) {
    setPosts(rows => rows.map(row => !id || row.source === id ? { ...row, read: true } : row))
    void reader.markAll(id)
  }
  return <section class="source-panel daily-news reader" onKeyDown={keys}
    onContextMenu={event => { if (!(event.target as Element).closest('.reader-prose, .reader-summary, .x-post, input')) event.preventDefault() }} data-view={adding() || !reader.sources().length ? 'add' : stream() ? 'stream' : 'articles'} data-reading={article() && !widening() ? '' : undefined} aria-label={t('Subscriptions')} data-picked={picked() || adding() ? '' : undefined}>
    <header class="sources-heading">
      <button type="button" onClick={() => { if (article() && getComputedStyle(scroller).display === 'none') setOpened(undefined); else if ((picked() || adding()) && getComputedStyle(sidebar).display === 'none') { setPicked(false); setAdding(false) } else props.back() }} aria-label={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{t('Subscriptions')}</strong>
      <Show when={article()?.id} keyed>{id => {
        const post = () => article() ?? posts().find(row => row.id === id)!
        const wait = () => awaited(reader, post())
        return <span class="reader-article-tools">
          <Show when={props.save}><SaveNote icon wait={wait()} reader={reader} post={post()} source={names().get(post().source)} save={props.save} noteFolder={props.noteFolder} openNote={props.openNote} /></Show>
          <Show when={post().data.comments}>{url => <button type="button" class="reader-tool" title={t('Discussion')} onClick={() => props.open(url())}><Glyph name="talk" /><span>{t('Discussion')}</span></button>}</Show>
        </span>
      }}</Show>
    </header>
    <div class="reader-columns" style={{ '--reader-list': widths().list && `${widths().list}px`, '--reader-entries': (kept() ?? widths().entries) && `${kept() ?? widths().entries}px` }}>
      <nav class="reader-list" ref={sidebar} aria-label={t('Accounts')}>
        <div class="reader-list-add"><button type="button" class="reader-tool" aria-pressed={adding() ? 'true' : 'false'} onClick={() => setAdding(true)}><Glyph name="plus" /><span>{t('Add a subscription')}</span></button></div>
        <div class="reader-accounts" ref={accounts}>
          <button type="button" class="reader-row" aria-current={!adding() && chosen() === undefined ? 'true' : undefined} onClick={() => show()}
            onContextMenu={event => { event.preventDefault(); setMenuAt({ id: '', x: event.clientX, y: event.clientY }) }}>
            <span><strong>{t('Latest from everyone')}</strong></span><Show when={reader.unread()}><em>{number(reader.unread())}</em></Show>
          </button>
          <div class="reader-order" ref={ordering}><For each={listed()} keyed={row => row.id}>{row => (
            <button type="button" class="reader-row" data-source={row().id} data-key={row().id} onKeyDown={event => nudge(event, row().id)}
              onContextMenu={event => { event.preventDefault(); setMenuAt({ id: row().id, x: event.clientX, y: event.clientY }) }}
              title={[row().name, row().score?.score, row().score?.reason].filter(Boolean).join(' · ') + '\n' + t('Drag to reorder')} aria-current={!adding() && chosen() === row().id ? 'true' : undefined} data-unread={row().unread ? '' : undefined} onClick={() => show(row().id)}>
              <Icon source={row()} />
              <span><strong>{row().name}</strong></span>
              <Show when={pulling() && (!pulling()!.source || pulling()!.source === row().id) && reader.refreshing().has(row().id)} fallback={<Show when={row().unread}><em>{number(row().unread)}</em></Show>}><i class="reader-spin" role="status" aria-label={t('Updating…')} /></Show>
            </button>
          )}</For></div>
          <Show when={!listed().length}><p class="daily-info">{t('No subscriptions yet.')}</p></Show>
        </div>
      </nav>
      <div class="reader-divider"><PanelDivider label={t('Resize the list of subscriptions')} onResizing={resizing('list')} onResizeBy={resize('list')} /></div>
      <Show when={menuAt()} keyed>{at => <ContextMenu at={at} class="daily-menu" label={at.post ? titleOf(at.post) : names().get(at.id)?.name ?? t('Latest from everyone')} actions={untrack(() => at.post ? postActions(at.post) : actions(at.id))}
        close={restore => { setMenuAt(undefined); if (restore) (at.post ? scroller.querySelector<HTMLElement>(`[data-post="${at.post.id}"]`) : accounts.querySelector<HTMLElement>(`[data-source="${CSS.escape(at.id)}"]`))?.focus() }} />}</Show>
      <div class="daily-scroll reader-posts" ref={scroller} onScroll={() => void extend()}>
        <Show when={!stream() && !adding() && reader.sources().length}><header class="reader-list-head">
          <strong>{current()?.name ?? t('Latest from everyone')}</strong><Outcome />
          <button type="button" class="reader-tool reader-refresh" aria-label={t('Refresh the list')} aria-busy={pulling() ? 'true' : undefined} disabled={!!pulling()} title={[t('Refresh the list'), checked() && t('updated {0}', ago(checked()!))].filter(Boolean).join(' · ')} onClick={() => void refresh(chosen())}>
            <Glyph name="refresh" /></button>
        </header></Show>
        <Show when={newer()}>{count => <div class="reader-newer" role="status"><button type="button" onClick={showNewer}>{t('{0} new posts', number(count()))} ↑</button></div>}</Show>
        <div class="daily-body">
          <Show when={reader.failed()}><p role="alert" class="daily-info">{t('Could not read the saved posts.')}</p></Show>
          <Show when={reader.cleanupDue()}>{count => <div class="reader-cleanup" role="status">
            <span>{t('{0} accounts brought you little: a low score, long silent, or never opened. Have a look?', count())}</span>
            <button type="button" class="ob-button ob-button-primary" onClick={review}>{t('Clean up')}</button>
            <button type="button" class="ob-button" onClick={() => reader.cleanupSeen()}>{t('Remind me next week')}</button>
          </div>}</Show>
          <Show when={!adding() && (reader.sources().length || loading())} fallback={<AddFeed reader={reader} open={props.open} done={id => { setAdding(false); if (id) show(id) }} />}>
            <Show when={stream()} fallback={<>
              <Show when={notice()}><p role="status" class="daily-info">{notice()}</p></Show>
              <For each={posts()} keyed={post => post.id}>{post => <Row post={post()} source={names().get(post().source)} chosen={opened() === post().id} choose={() => choose(post())} menu={event => setMenuAt({ id: '', post: post(), x: event.clientX, y: event.clientY })} />}</For>
            </>}>
            <Show when={current()}>{source => <Tools source={source()} />}</Show>
            <div class="reader-summaries">
              <Show when={waiting() || reader.summarizing().size}><button type="button" disabled={!!reader.summarizing().size} onClick={() => { setNotice(''); void write(posts()) }}>
                {reader.summarizing().size ? t('Summarizing…') : t('Summarize {0} posts with GPT', Math.min(12, waiting()))}</button></Show>
            </div>
            <Show when={notice()}><p role="status" class="daily-info">{notice()}</p></Show>
            <For each={posts()} keyed={post => post.id}>{post => <Post reader={reader} save={props.save} noteFolder={props.noteFolder} openNote={props.openNote} source={names().get(post().source)} post={post()} author={chosen() ? undefined : names().get(post().source)} fresh={fresh().has(post().id)}
              busy={reader.summarizing().has(post().id)} show={show} open={open} />}</For>
            </Show>
            <Show when={!posts().length && !loading()}><p>{current()?.failed ? t('Could not be read lately. The account may be private, or the feed has moved.') : current()?.checked === 0 || !chosen() ? t('Posts are being fetched. They appear here one account after the other.') : t('No posts.')}</p></Show>
            <Show when={more()}><button type="button" class="ob-button" onClick={() => void load(chosen(), posts().length + page, false)}>{t('Show more')}</button></Show>
            <Show when={posts().length && !more() && !loading()}><p class="reader-end">{posts().length < 500 ? t('All {0} articles are shown. New ones are added as they appear.', number(posts().length)) : t('The newest {0} are shown.', number(posts().length))}</p></Show>
          </Show>
        </div>
      </div>
      <Show when={discarded()}><div class="reader-undo" role="status"><span>{t('Deleted')}</span><button type="button" onClick={undo}>{t('Undo')}</button></div></Show>
      <div class="reader-divider reader-divider-articles"><PanelDivider label={t('Resize the list of articles')} onResizing={resizing('entries')} onResizeBy={resize('entries')} /></div>
      <div class="reader-reading" ref={pane}>
        <Show when={article()} fallback={<p class="reader-empty">{t('Choose an article to read')}</p>}>{post =>
          <Article reader={reader} post={post()} summarize={() => { setNotice(''); void write([post()], false) }} reload={() => reread(post())} again={again()} source={names().get(post().source)} show={show} open={open} />}</Show>
      </div>
    </div>
  </section>
}
