import { createEffect, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import { isQuestion, thin, type NewPost } from '../core/reader'
import { t } from '../i18n'
import type { FeedFound } from '../io/reader'
import { articleBody, plainBody } from './articleBody'
import { createDialog } from './dialogKit'
import { ago, Glyph } from './readerParts'

export const words = (post: NewPost) => post.text.replace(/\s+/g, ' ').trim()
export const heading = (post: NewPost) => post.title.trim() || words(post).slice(0, 90)

type Options = {
  title: string
  /** The latest posts, which may have been read already. */
  feed: () => Promise<FeedFound>
  /** Reads an article from its own page. Nothing of it is stored. */
  article: (url: string) => Promise<{ text: string; html: string }>
  /** The post to begin with. Otherwise it is the first. */
  start?: string
  subscribed: () => boolean
  subscribe: () => Promise<unknown>
  /** Why something failed, in the words of the reader. */
  reason: (error: unknown) => string
  open: (url: string) => void
}

/** What a feed brings, before it is subscribed to: its latest posts, and the one that is chosen with its text. */
function Preview(props: Options) {
  const { feed, article, reason, subscribe } = untrack(() => props)
  let page!: HTMLDivElement
  let pane!: HTMLDivElement
  const [found, setFound] = createSignal<FeedFound>()
  const [issue, setIssue] = createSignal('')
  const [chosen, setChosen] = createSignal<NewPost>()
  const [reading, setReading] = createSignal(false)
  const [note, setNote] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  const whole = new Map<string, Promise<{ text: string; html: string }>>()
  let gone = false
  onCleanup(() => { gone = true })
  async function load() {
    setIssue('')
    try {
      const read = await feed()
      if (gone) return
      setFound(read)
      setChosen(read.posts.find(post => post.key === untrack(() => props.start)) ?? read.posts[0])
    } catch (error) { if (!gone) setIssue(reason(error)) }
  }
  onSettled(() => { void load() })
  function lay(text: string, html: string, post: NewPost) {
    const made = html ? articleBody(html, post.title, url => props.open(url)) : undefined
    if (made?.body.textContent!.trim() || made?.body.querySelector('img')) {
      page.replaceChildren(made.body)
      void made.highlight()
      return
    }
    page.replaceChildren(plainBody(text))
    // A post on X has its pictures beside the text.
    for (const { image } of post.data.media ?? []) {
      const figure = document.createElement('figure')
      const picture = Object.assign(document.createElement('img'), { src: image, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' })
      picture.onerror = () => figure.remove()
      figure.append(picture)
      page.append(figure)
    }
  }
  createEffect(() => chosen(), post => {
    if (!post) return
    let current = true
    pane.scrollTop = 0
    setNote('')
    setReading(false)
    lay(post.text, post.html ?? '', post)
    if (isQuestion(post.url)) setNote(t('The answers are read after subscribing.'))
    else if (thin({ ...post, id: 0, source: untrack(found)!.id, read: false })) {
      setReading(true)
      const known = whole.get(post.key) ?? article(post.url)
      whole.set(post.key, known)
      known.then(read => {
        // A sign-in page or a cookie notice says less than an article.
        if (read.text.trim().length < Math.max(200, post.text.length)) throw new Error('No article')
        if (current && !gone) lay(read.text, read.html, post)
      }).catch(() => { if (current && !gone) setNote(t('The article could not be read here.')) })
        .finally(() => { if (current && !gone) setReading(false) })
    }
    return () => { current = false }
  })
  const add = async () => {
    setAdding(true)
    try { await subscribe() } catch (error) { if (!gone) setIssue(reason(error)) } finally { if (!gone) setAdding(false) }
  }
  return <>
    <Show when={props.subscribed()} fallback={<button type="button" class="ob-button ob-button-primary feed-preview-add" disabled={adding()} onClick={() => void add()}>{adding() ? t('Adding…') : t('Subscribe')}</button>}>
      <span class="feed-preview-add feed-preview-have"><Glyph name="check" />{t('Subscribed')}</span></Show>
    <Show when={issue()}><p class="feed-preview-issue" role="alert">{issue()} <Show when={!found()}><button type="button" class="ob-button" onClick={() => void load()}>{t('Try again')}</button></Show></p></Show>
    <Show when={!found() && !issue()}><p class="reader-loading feed-preview-issue" role="status"><i class="reader-spin" />{t('Reading the latest posts…')}</p></Show>
    <div class="feed-preview-columns" hidden={!found()}>
      <nav aria-label={t('Latest posts')}><For each={found()?.posts.slice(0, 30) ?? []} keyed={post => post.key}>{post =>
        <button type="button" aria-current={chosen()?.key === post().key ? 'true' : undefined} onClick={() => setChosen(post())}>
          <strong>{heading(post())}</strong><small>{ago(post().at)}</small></button>}</For></nav>
      <div class="feed-preview-page" ref={pane}>
        <Show when={chosen()}>{post => <header><Show when={post().title}><h1>{post().title}</h1></Show>
          <p><Show when={post().data.author}>{author => <span>{author()}</span>}</Show><span>{ago(post().at)}</span>
            <a href={post().url} onClick={event => { event.preventDefault(); props.open(post().url) }}>{t('Original')} ↗</a></p></header>}</Show>
        <div class="reader-prose" ref={page} />
        <Show when={reading()}><p class="reader-loading" role="status"><i class="reader-spin" />{t('Reading the article…')}</p></Show>
        <Show when={note()}><p class="feed-preview-note" role="status">{note()}</p></Show>
      </div>
    </div>
  </>
}

export function showFeedPreview(options: Options) {
  const { dialog, body, footer } = createDialog({ className: 'feed-preview', title: options.title, onClose: () => dialog.close() })
  footer.remove()
  const dispose = render(() => <Preview {...options} />, body)
  dialog.onclose = () => { dispose(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
  return () => { if (dialog.open) dialog.close() }
}
