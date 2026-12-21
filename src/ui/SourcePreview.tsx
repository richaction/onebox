import { createSignal, For, onCleanup, Show } from 'solid-js'
import { t } from '../i18n'
import { sourcePlayback, videoWatchPage, type SearchItem, type SourceMedia } from '../io/siteSearch'
import { searchEngine, translateSource } from '../io/translation'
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
export function SourceBody(props: { text: string; query: string; open: (url: string) => void; translated: boolean }) {
  const paragraphs = () => props.text.trim().split(/\n(?:[ \t]*\n)+/).filter(Boolean).map(line => {
    const value = line.trim()
    const link = /^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i.test(value)
      ? (/^https?:\/\//i.test(value) ? value : 'https://' + value) : ''
    return <p>{link && URL.canParse(link)
      ? <a href={link} onClick={event => { event.preventDefault(); props.open(link) }}><Highlight text={line} query={props.query} /></a>
      : <Highlight text={line} query={props.query} />}</p>
  })
  return <div class="source-prose" lang={props.translated ? 'zh-CN' : undefined}>{paragraphs()}</div>
}

type Media = NonNullable<SearchItem['media']>
type PreviewProps = { media: Media[number]; refresh: () => Promise<Media> }

function previewLink(media: SourceMedia) {
  if (media.kind === 'image') return media.url
  if (media.poster) return media.poster
  const id = media.page?.match(/^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/)?.[1]
  if (id) return 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg'
}

// Render a small strip from the cached links. Never request a stream in the list.
export function SourceThumbnails(props: { item: SearchItem }) {
  return <div class="source-thumbnails" aria-hidden="true">
    <For each={props.item.media?.slice(0, 3)}>{media => {
      const url = previewLink(media)
      return <Show when={url}>
        <div class={{ 'has-video': media.kind === 'video' }}>
          <img loading="lazy" decoding="async" src={url} alt="" referrerpolicy="no-referrer"
            onError={event => { event.currentTarget.parentElement!.hidden = true }} />
        </div>
      </Show>
    }}</For>
  </div>
}

function enlargeImage(trigger: HTMLElement, url: string, onClose: () => void) {
  return showExpandedPreview(trigger, 'image', content => {
    const image = new Image()
    image.referrerPolicy = 'no-referrer'
    image.alt = t('Image')
    image.draggable = false
    image.src = url
    content.append(image)
  }, onClose)
}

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
  return <Show when={!failed()} fallback={
    <button onClick={() => { retried = false; setFailed(false) }}>{t('Retry image preview')}</button>
  }>
    <button class="source-photo" aria-label={t('Enlarge image preview')} onClick={e => { close = enlargeImage(e.currentTarget, url(), () => { close = undefined }) }}>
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
  let remaining: string[] = []
  let closeStill: (() => void) | undefined
  const [still, setStill] = createSignal('')
  let player: HTMLVideoElement | undefined
  onCleanup(() => {
    disposed = true
    closeStill?.()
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
  let button: HTMLButtonElement | undefined
  const enlarge = () => {
    if (button && !closeStill) closeStill = enlargeImage(button, still(), () => { closeStill = undefined })
  }
  const play = async (renew: boolean) => {
    if (still()) return enlarge()
    if (loading() || disposed) return
    setLoading(true)
    try {
      const result = await sourcePlayback(props.item, renew ? { ...props.media, stream: undefined } : props.media)
      if (disposed) return
      remaining = result.urls
      setFailed(false)
      if (result.still) {
        setStill(result.still)
        setPoster(result.still)
        enlarge()
        return
      }
      const first = remaining.shift()
      if (!first) throw new Error()
      setUrl(first)
    } catch { if (!disposed) setFailed(true) }
    finally { if (!disposed) setLoading(false) }
  }
  const playbackFailed = () => {
    if (disposed) return
    const next = remaining.shift()
    if (next) { setUrl(next); return }
    setUrl('')
    if (props.item.site === 'zhihu' && props.media.stream && !refreshed) {
      refreshed = true
      void play(true)
    } else setFailed(true)
  }
  return <div class="source-video">
    <Show when={url()} fallback={
      <button ref={el => { button = el }} type="button" disabled={loading()} aria-label={still() ? t('Enlarge image preview') : t('Play video')} onClick={() => void play(failed())}>
        <Show when={poster()}><img loading="lazy" src={poster()} alt="" referrerpolicy="no-referrer" onError={() => { if (still()) { closeStill?.(); setStill(''); playbackFailed() } else void cover() }} /></Show>
        <Show when={!still()}><span>{loading() ? '…' : failed() ? t('Retry') :
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M5 3a1 1 0 0 1 1.5-.86l11 7a1 1 0 0 1 0 1.72l-11 7A1 1 0 0 1 5 17Z" /></svg>}</span></Show>
      </button>
    }>
      <video ref={element => { player = element }} src={url()} controls playsinline autoplay poster={poster()}
        onError={playbackFailed} />
    </Show>
    <Show when={failed()}><small role="status">{t('Video unavailable. View the original.')}</small></Show>
  </div>
}

export function SourcePreview(props: { item: SearchItem; refresh: () => Promise<Media>; open?: (url: string) => void }) {
  return <Show when={props.item.media?.length}>
    <section class="source-media" aria-label={t('Temporary preview')}>
      <For each={props.item.media}>{(media, index) => media.kind === 'image'
        ? <PreviewImage media={media} index={index()} refresh={props.refresh} />
        : videoWatchPage(media)
          ? <button class="source-external-video" onClick={() => props.open?.(media.page!)}>
              <Show when={previewLink(media)}>{url => <img loading="lazy" src={url()} alt="" referrerpolicy="no-referrer"
                onError={event => { event.currentTarget.hidden = true }} />}</Show>
              ▶ {media.title || t('View source video')} ↗
            </button>
          : <PreviewVideo item={props.item} media={media} refresh={props.refresh} />
      }</For>
    </section>
  </Show>
}

export function createSourceTranslation(item: SearchItem, save: (text: string) => void) {
  const [translated, setTranslated] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  let controller: AbortController | undefined
  onCleanup(() => controller?.abort())
  const toggle = async () => {
    if (busy()) {
      controller?.abort()
      controller = undefined
      setTranslated('')
      setBusy(false)
      return
    }
    if (translated()) { setTranslated(''); return }
    const engine = searchEngine()
    if (item.translation && (item.translationEngine ?? 'gpt') === engine) { setTranslated(item.translation); return }
    const request = controller = new AbortController()
    setBusy(true)
    setError('')
    try {
      const text = await translateSource(item.excerpt, request.signal, engine)
      if (!text || request.signal.aborted) return
      item.translationEngine = engine
      setTranslated(text)
      item.translation = text
      save(text)
    } catch (reason) {
      if (!request.signal.aborted) {
        setTranslated('')
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (controller === request) {
        controller = undefined
        setBusy(false)
      }
    }
  }
  return {
    available: !!item.translation || /[a-z]{2}/i.test(item.excerpt.replace(/https?:\/\/\S+/g, '')),
    busy, translated, error, toggle,
  }
}
