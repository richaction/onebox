import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { ImageAssetCache, type ImageAsset } from '../core/imageAssetCache'
import { t } from '../i18n'
import { desktopAttachments, type GalleryPictures } from '../io/tauri'

// Shared by all rows, and refreshed when a file behind a picture changes.
const pictures = new ImageAssetCache(
  (href, document) => document ? desktopAttachments.readThumbnail(document, href, true) : Promise.resolve(undefined),
  (href, document) => document ? desktopAttachments.imageVersion(document, href) : Promise.resolve(''), 24 * 1024 * 1024)

/** All tiles are of one size, as in editor.css. */
const tile = 32, gap = 4, rest = 32

function Picture(props: { path: string; href: string; video: boolean }) {
  const [asset, setAsset] = createSignal<ImageAsset>()
  let release: (() => void) | undefined
  createEffect(() => [props.path, props.href] as const, ([path, href]) => {
    const previous = release
    release = pictures.watch(href, path, setAsset).release
    previous?.()
  })
  onCleanup(() => release?.())
  return <span class="workspace-gallery-picture"><Show when={asset()}>{found =>
    <img src={found().url} alt="" draggable={false} decoding="async" />}</Show>
    <Show when={props.video}><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="8" /><path d="M6.3 4.8v6.4L11.3 8z" /></svg></Show></span>
}

/** The first pictures of a gallery, in the place of a summary. Read once its row is in sight, and again with every `revision`. */
export default function GalleryStrip(props: { path: string; revision: string }) {
  let strip!: HTMLSpanElement
  const [seen, setSeen] = createSignal(false)
  const [found, setFound] = createSignal<GalleryPictures>({ count: 0, pictures: [] },
    { equals: (a, b) => a.count === b.count && JSON.stringify(a.pictures) === JSON.stringify(b.pictures) })
  const [fits, setFits] = createSignal(4)
  // A narrow sidebar shows fewer of them, not smaller ones.
  onSettled(() => {
    const label = strip.parentElement
    if (typeof ResizeObserver === 'undefined' || !label) return
    const observer = new ResizeObserver(() => { if (strip.clientWidth) setFits(Math.max(1, Math.min(4, Math.floor((strip.clientWidth - rest) / (tile + gap))))) })
    observer.observe(label)
    return () => observer.disconnect()
  })
  onSettled(() => {
    if (typeof IntersectionObserver === 'undefined') { setSeen(true); return }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      setSeen(true)
    })
    // The strip itself takes no room before its pictures are known.
    observer.observe(strip.closest('.workspace-row') ?? strip)
    return () => observer.disconnect()
  })
  createEffect(() => seen() ? [props.path, props.revision] as const : undefined, key => {
    if (!key) return
    let current = true
    void desktopAttachments.galleryPictures(key[0]).then(next => { if (current) setFound(next) }, () => { /* The title is enough. */ })
    return () => { current = false }
  })
  const shown = () => found().pictures.slice(0, fits())
  const more = () => found().count - shown().length
  return <span class="workspace-gallery-strip" ref={strip} role={found().pictures.length ? 'img' : undefined}
    aria-label={found().pictures.length ? t('{0} pictures and videos', found().count) : undefined}>
    <For each={shown()}>{picture => <Picture path={props.path} href={picture.href} video={picture.video} />}</For>
    <Show when={found().pictures.length && more() > 0}><small>+{more()}</small></Show>
  </span>
}
