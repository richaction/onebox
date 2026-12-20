import { createSignal, For, onCleanup, Show } from 'solid-js'
import { t } from '../i18n'
import { resolveSourceVideo, type SearchItem, type SourceMedia } from '../io/siteSearch'
import { translateSource } from '../io/translation'

export function Highlight(props: { text: string; query: string }) {
  const parts = () => {
    const terms = props.query.trim().split(/\s+/).filter(Boolean).slice(0, 10)
      .map(term => term.slice(0, 256).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    if (!terms.length || props.query.startsWith('https://')) return props.text
    return props.text.split(new RegExp('(' + terms.join('|') + ')', 'gi'))
      .map((piece, i) => i % 2 ? <mark>{piece}</mark> : piece)
  }
  return <>{parts()}</>
}

function PreviewVideo(props: { item: SearchItem; media: Extract<SourceMedia, { kind: 'video' }> }) {
  const [url, setUrl] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let disposed = false
  let player: HTMLVideoElement | undefined
  onCleanup(() => {
    disposed = true
    if (player) {
      player.pause()
      player.removeAttribute('src')
      player.load()
    }
  })
  const play = async () => {
    if (loading()) return
    setLoading(true)
    try {
      const src = await resolveSourceVideo(props.item, failed() ? { ...props.media, stream: undefined } : props.media)
      if (!src) throw new Error()
      if (!disposed) { setFailed(false); setUrl(src) }
    } catch { if (!disposed) setFailed(true) }
    finally { if (!disposed) setLoading(false) }
  }
  return <div class="source-video">
    <Show when={url()} fallback={
      <button type="button" disabled={loading()} aria-label={t('Play video')} onClick={play}>
        <Show when={props.media.poster}><img src={props.media.poster} alt="" referrerpolicy="no-referrer" /></Show>
        <span>{loading() ? '…' : failed() ? t('Retry') : '▶'}</span>
      </button>
    }>
      <video ref={element => { player = element }} src={url()} controls playsinline autoplay poster={props.media.poster}
        onError={() => { if (!disposed) { setFailed(true); setUrl('') } }} />
    </Show>
    <Show when={failed()}><small role="status">{t('Video unavailable. View the original.')}</small></Show>
  </div>
}

export function SourcePreview(props: { item: SearchItem }) {
  return <Show when={props.item.media?.length}>
    <section class="source-media" aria-label={t('Temporary preview')}>
      <small>{t('Temporary preview')}</small>
      <For each={props.item.media}>{media => media.kind === 'video'
        ? <PreviewVideo item={props.item} media={media} />
        : <img loading="lazy" referrerpolicy="no-referrer" src={media.url} alt={t('Image')} />
      }</For>
    </section>
  </Show>
}

export function SourceTranslation(props: { item: SearchItem; save: (text: string) => void }) {
  const [text, setText] = createSignal(props.item.translation)
  const [visible, setVisible] = createSignal(false)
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
      <Show when={visible()}><p lang="zh-CN">{text()}</p></Show>
    </div>
  </Show>
}
