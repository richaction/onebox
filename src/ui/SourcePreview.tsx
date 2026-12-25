import { createEffect, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { t } from '../i18n'
import { isAnimation, postLink, sourcePlayback, videoWatchPage, type SearchItem, type SourceMedia } from '../io/siteSearch'
import { searchEngine, translateWithEngine } from '../io/translation'
import { animationElement, motionToggle } from '../core/video'
import { showExpandedPreview } from '../core/expandedPreview'

function pattern(query: string) {
  if (query.startsWith('https://')) return
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 10)
    .map(term => term.slice(0, 256).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (terms.length) return new RegExp('(' + terms.join('|') + ')', 'i')
}

// X can append a quoted post's share URL on its own line. Keep the cached
// original and any links within the article intact.
export function sourceText(item: SearchItem, text = item.excerpt) {
  if (item.site === 'zhihu' && item.truncated) return text.replace(/(?:展开)?阅读全文\s*$/, '').trimEnd()
  if (item.site !== 'x' || !text.includes('/status/')) return text
  let body = text.trimEnd()
  while (body) {
    const start = body.lastIndexOf('\n') + 1
    const line = body.slice(start).trim()
    if (/\s/.test(line) || !postLink(line)) break
    body = body.slice(0, start).trimEnd()
  }
  return body
}

export function sourceSnippet(item: SearchItem, query: string) {
  const excerpt = sourceText(item)
  const match = pattern(query)
  if (match) {
    for (const text of [excerpt, item.translation && sourceText(item, item.translation)]) {
      if (!text) continue
      const index = text.search(match)
      if (index >= 0) return index > 40 ? '…' + text.slice(index - 32, index + 300) : text.slice(0, 500)
    }
  }
  return excerpt.slice(0, 500)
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

// A DOM Range omits paragraph breaks in some WebViews. Measure each endpoint
// in the displayed text, including any keyword highlights and inline links.
export function selectedPassage(body: HTMLElement, range: Range) {
  const paragraphs = Array.from(body.querySelectorAll('p'))
  const lines = paragraphs.map(p => p.textContent ?? '')
  const text = lines.join('\n\n')
  function offset(container: Node, index: number) {
    if (container === body) return index ? lines.slice(0, index).join('\n\n').length + 2 : 0
    const row = paragraphs.findIndex(p => p.contains(container))
    if (row < 0) return
    const before = range.cloneRange()
    before.selectNodeContents(paragraphs[row])
    before.setEnd(container, index)
    return (row ? lines.slice(0, row).join('\n\n').length + 2 : 0) + before.toString().length
  }
  const start = offset(range.startContainer, range.startOffset)
  const end = offset(range.endContainer, range.endOffset)
  if (start === undefined || end === undefined) return
  const raw = text.slice(start, end)
  const excerpt = raw.trim()
  if (excerpt) return { excerpt, passage: { text, from: start + raw.length - raw.trimStart().length } }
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

// A background tab can remain intersecting even while nothing is visible.
function watchMotion(target: () => HTMLElement, update: (visible: boolean) => void) {
  onSettled(() => {
    let inside = typeof IntersectionObserver === 'undefined'
    const sync = () => update(inside && !document.hidden)
    const observer = inside ? undefined : new IntersectionObserver(entries => {
      inside = entries.at(-1)?.isIntersecting ?? false
      sync()
    })
    observer?.observe(target())
    document.addEventListener('visibilitychange', sync)
    if (inside) sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      observer?.disconnect()
    }
  })
}

// Native GIF/WebP images have no pause API. Unmount the image while keeping
// its footprint so a scroll never pulls the next animation into view.
function MotionPicture(props: { url: string; thumbnail?: boolean; onError: () => void }) {
  let frame!: HTMLSpanElement
  const [visible, setVisible] = createSignal(false)
  watchMotion(() => frame, shown => {
    if (!props.thumbnail && !shown && frame.offsetHeight) frame.style.height = frame.offsetHeight + 'px'
    setVisible(shown)
  })
  return <span ref={frame} class="source-motion-picture">
    <Show when={visible()}>
      <img src={props.url} decoding="async" referrerpolicy="no-referrer" alt={t('Animated image')}
        onLoad={() => { frame.style.height = '' }} onError={props.onError} />
    </Show>
  </span>
}

// Render a small strip from the cached links. Never request a stream in the list.
export function SourceThumbnails(props: { item: SearchItem }) {
  return <div class="source-thumbnails" aria-hidden="true">
    <For each={props.item.media?.slice(0, 3)}>{media => {
      const url = previewLink(media)
      const animated = isAnimation(media)
      const [failed, setFailed] = createSignal(false)
      return <Show when={animated || (url && !failed())}>
        <div class={{ 'has-video': !animated && media.kind === 'video', 'has-animation': animated }}>
          <Show when={!failed() && url}>{src => animated && media.kind === 'image'
            ? <MotionPicture url={src()} thumbnail onError={() => setFailed(true)} />
            : <img loading="lazy" decoding="async" src={src()} alt="" referrerpolicy="no-referrer" onError={() => setFailed(true)} />
          }</Show>
          <Show when={animated}><b>GIF</b></Show>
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
      {isAnimation(props.media) ? <MotionPicture url={url()} onError={recover} />
        : <img loading="lazy" referrerpolicy="no-referrer" src={url()} alt={t('Image')} onError={recover} />}
    </button>
  </Show>
}

function MotionPlayer(props: { url: string; visible: boolean; poster?: string; onError: () => void }) {
  const player = animationElement(document, '')
  player.autoplay = false
  player.preload = 'none'
  createEffect(() => props.poster, poster => { if (poster) player.poster = poster })
  player.onerror = () => props.onError()
  player.src = untrack(() => props.url)
  const toggle = motionToggle(player)
  let pausedByUser = false
  toggle.addEventListener('click', () => { pausedByUser = player.paused })
  createEffect(() => props.visible, active => {
    if (!active) player.pause()
    else if (!pausedByUser) void player.play().catch(() => {})
  })
  onCleanup(() => {
    player.onerror = null
    player.pause()
    player.removeAttribute('src')
    player.load()
  })
  return <div class="animation-frame">{player}{toggle}</div>
}

function PreviewVideo(props: { item: SearchItem; media: Extract<SourceMedia, { kind: 'video' }>; refresh: PreviewProps['refresh'] }) {
  const [url, setUrl] = createSignal('')
  const [poster, setPoster] = createSignal(props.media.poster)
  const animated = isAnimation(props.media)
  const [visible, setVisible] = createSignal(false)
  let frame!: HTMLDivElement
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
        if (!animated) enlarge()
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
  if (animated) watchMotion(() => frame, active => {
    setVisible(active)
    if (active && !url() && !failed() && !still()) void play(false)
  })
  return <div ref={frame} class="source-video">
    <Show when={url()} keyed fallback={
      <button ref={el => { button = el }} type="button" disabled={loading()} aria-label={still() ? t('Enlarge image preview') : t('Play video')} onClick={() => void play(failed())}>
        <Show when={poster()}><img loading="lazy" src={poster()} alt="" referrerpolicy="no-referrer" onError={() => { if (still()) { closeStill?.(); setStill(''); playbackFailed() } else void cover() }} /></Show>
        <Show when={!still()}><span>{loading() ? '…' : failed() ? t('Retry') :
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M5 3a1 1 0 0 1 1.5-.86l11 7a1 1 0 0 1 0 1.72l-11 7A1 1 0 0 1 5 17Z" /></svg>}</span></Show>
      </button>
    }>
      {src => animated
        ? <MotionPlayer url={src} visible={visible()} poster={poster()} onError={playbackFailed} />
        : <video ref={element => { player = element }} src={src} controls playsinline autoplay poster={poster()}
          onError={playbackFailed} />}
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
      const { text, engine: actual } = await translateWithEngine(sourceText(item), request.signal, engine,
        item.translationEngine === 'hymt' ? item.translation : undefined)
      if (!text || request.signal.aborted) return
      setTranslated(text)
      if (item.translationEngine === actual && item.translation === text) return
      item.translationEngine = actual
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
