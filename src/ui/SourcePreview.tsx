import { createSignal, For, onCleanup, Show } from 'solid-js'
import { t } from '../i18n'
import { resolveSourceVideo, type SearchItem, type SourceMedia } from '../io/siteSearch'
import { translateSource } from '../io/translation'
import { showExpandedPreview } from '../core/expandedPreview'

function pattern(query: string) {
  if (query.startsWith('https://')) return
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 10)
    .map(term => term.slice(0, 256).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (terms.length) return new RegExp('(' + terms.join('|') + ')', 'i')
}

export function sourceSnippet(item: SearchItem, query: string) {
  const match = pattern(query)
  if (match) {
    for (const text of [item.excerpt, item.translation]) {
      if (!text) continue
      const index = text.search(match)
      if (index >= 0) return index > 40 ? '…' + text.slice(index - 32, index + 300) : text.slice(0, 500)
    }
  }
  return item.excerpt.slice(0, 500)
}

export function Highlight(props: { text: string; query: string }) {
  const parts = () => {
    const match = pattern(props.query)
    if (!match) return props.text
    return props.text.split(match)
      .map((piece, i) => i % 2 ? <mark>{piece}</mark> : piece)
  }
  return <>{parts()}</>
}

// Use the editor's typography without interpreting remote text as HTML or embedding media.
export function SourceBody(props: { text: string; query: string; open?: (url: string) => void }) {
  const paragraphs = () => props.text.trim().split(/\n(?:[ \t]*\n)+/).filter(Boolean).map(line => {
    const value = line.trim()
    const link = /^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i.test(value)
      ? (/^https?:\/\//i.test(value) ? value : 'https://' + value) : ''
    return <p>{link && props.open && URL.canParse(link)
      ? <a href={link} onClick={event => { event.preventDefault(); props.open?.(link) }}><Highlight text={line} query={props.query} /></a>
      : <Highlight text={line} query={props.query} />}</p>
  })
  return <div class="source-prose">{props.open ? paragraphs() : <blockquote lang="zh-CN">{paragraphs()}</blockquote>}</div>
}

type Media = NonNullable<SearchItem['media']>
type PreviewProps = { media: Media[number]; refresh: () => Promise<Media> }

function PreviewImage(props: PreviewProps & { index: number }) {
  const [url, setUrl] = createSignal(props.media.kind === 'image' ? props.media.url : '')
  const [failed, setFailed] = createSignal(false)
  let retried = false
  let close: (() => void) | undefined
  onCleanup(() => close?.())
  const recover = async () => {
    if (retried) return setFailed(true)
    retried = true
    const fresh = (await props.refresh())[props.index]
    if (fresh?.kind !== 'image') return setFailed(true)
    const next = new URL(fresh.url)
    if (next.href === url() && next.hostname === 'pbs.twimg.com') next.searchParams.set('name', 'medium')
    if (next.href === url()) setFailed(true)
    else setUrl(next.href)
  }
  const enlarge = (trigger: HTMLElement) => {
    if (close) return
    close = showExpandedPreview(trigger, 'image', content => {
      const image = new Image()
      image.referrerPolicy = 'no-referrer'
      image.alt = t('Image')
      image.draggable = false
      image.src = url()
      content.append(image)
    }, () => { close = undefined })
  }
  return <Show when={!failed()} fallback={
    <button onClick={() => { retried = false; setFailed(false) }}>{t('Retry image preview')}</button>
  }>
    <button class="source-photo" aria-label={t('Enlarge image preview')} onClick={e => enlarge(e.currentTarget)}>
      <img loading="lazy" referrerpolicy="no-referrer" src={url()} alt={t('Image')} onError={recover} />
    </button>
  </Show>
}

function PreviewVideo(props: { item: SearchItem; media: Extract<SourceMedia, { kind: 'video' }>; refresh: PreviewProps['refresh'] }) {
  const [url, setUrl] = createSignal('')
  const [poster, setPoster] = createSignal(props.media.poster)
  const [loading, setLoading] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let disposed = false
  let refreshed = false
  let direct = false
  let player: HTMLVideoElement | undefined
  onCleanup(() => {
    disposed = true
    if (player) {
      player.pause()
      player.removeAttribute('src')
      player.load()
    }
  })
  const cover = async () => {
    if (refreshed) return setPoster(undefined)
    refreshed = true
    const fresh = (await props.refresh()).find(m => m.kind === 'video' && m.index === props.media.index)
    if (!disposed) setPoster(fresh?.kind === 'video' && fresh.poster !== poster() ? fresh.poster : undefined)
  }
  if (!poster()) void cover()
  const play = async (renew: boolean) => {
    if (loading() || disposed) return
    setLoading(true)
    direct = !renew && !!props.media.stream
    try {
      const src = await resolveSourceVideo(props.item, renew ? { ...props.media, stream: undefined } : props.media)
      if (!src) throw new Error()
      if (!disposed) { setFailed(false); setUrl(src) }
    } catch { if (!disposed) setFailed(true) }
    finally { if (!disposed) setLoading(false) }
  }
  const playbackFailed = () => {
    if (disposed) return
    setUrl('')
    if (direct) void play(true)
    else setFailed(true)
  }
  return <div class="source-video">
    <Show when={url()} fallback={
      <button type="button" disabled={loading()} aria-label={t('Play video')} onClick={() => void play(failed())}>
        <Show when={poster()}><img src={poster()} alt="" referrerpolicy="no-referrer" onError={cover} /></Show>
        <span>{loading() ? '…' : failed() ? t('Retry') :
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M5 3a1 1 0 0 1 1.5-.86l11 7a1 1 0 0 1 0 1.72l-11 7A1 1 0 0 1 5 17Z" /></svg>}</span>
      </button>
    }>
      <video ref={element => { player = element }} src={url()} controls playsinline autoplay poster={poster()}
        onError={playbackFailed} />
    </Show>
    <Show when={failed()}><small role="status">{t('Video unavailable. View the original.')}</small></Show>
  </div>
}

export function SourcePreview(props: { item: SearchItem; refresh: () => Promise<Media> }) {
  return <Show when={props.item.media?.length}>
    <section class="source-media" aria-label={t('Temporary preview')}>
      <For each={props.item.media}>{(media, index) => media.kind === 'video'
        ? <PreviewVideo item={props.item} media={media} refresh={props.refresh} />
        : <PreviewImage media={media} index={index()} refresh={props.refresh} />
      }</For>
    </section>
  </Show>
}

export function SourceTranslation(props: { item: SearchItem; query: string; save: (text: string) => void }) {
  const [text, setText] = createSignal(props.item.translation)
  const match = pattern(props.query)
  const [visible, setVisible] = createSignal(!!(match && text() && match.test(text()!) && !match.test(props.item.excerpt)))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  let controller: AbortController | undefined
  onCleanup(() => controller?.abort())
  const toggle = async () => {
    if (busy()) { controller?.abort(); return }
    if (text()) { setVisible(!visible()); return }
    const request = controller = new AbortController()
    setBusy(true)
    setError('')
    try {
      const translated = await translateSource(props.item.excerpt, request.signal)
      if (request.signal.aborted) return
      setText(translated)
      setVisible(true)
      props.save(translated)
    } catch (reason) {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
    } finally { setBusy(false) }
  }
  return <Show when={/[a-z]{2}/i.test(props.item.excerpt.replace(/https?:\/\/\S+/g, ''))}>
    <div class="source-translation">
      <button onClick={toggle}>{busy() ? t('Cancel') : visible() ? t('Hide translation') :
        text() ? t('Show translation') : t('Translate to Chinese with GPT')}</button>
      <Show when={busy()}><small role="status">{t('Translating with GPT…')}</small></Show>
      <Show when={error()}><small role="alert">{error()}</small></Show>
      <Show when={visible()}><SourceBody text={text()!} query={props.query} /></Show>
    </div>
  </Show>
}
