import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { ImageAssetCache, type ImageAsset } from '../core/imageAssetCache'
import { t } from '../i18n'
import { desktopAttachments, type GalleryPictures } from '../io/tauri'

// Shared by all rows, and refreshed when a file behind a picture changes.
const pictures = new ImageAssetCache(
  (href, document) => document ? desktopAttachments.readThumbnail(document, href) : Promise.resolve(undefined),
  (href, document) => document ? desktopAttachments.imageVersion(document, href) : Promise.resolve(''), 24 * 1024 * 1024)

function Picture(props: { path: string; href: string }) {
  const [asset, setAsset] = createSignal<ImageAsset>()
  let release: (() => void) | undefined
  createEffect(() => [props.path, props.href] as const, ([path, href]) => {
    const previous = release
    release = pictures.watch(href, path, setAsset).release
    previous?.()
  })
  onCleanup(() => release?.())
  return <span class="workspace-gallery-picture"><Show when={asset()}>{found =>
    <img src={found().url} alt="" draggable={false} decoding="async" />}</Show></span>
}

/** The first pictures of a gallery, in the place of a summary. Read once its row is in sight, and again with every `revision`. */
export default function GalleryStrip(props: { path: string; revision: string }) {
  let strip!: HTMLSpanElement
  const [seen, setSeen] = createSignal(false)
  const [found, setFound] = createSignal<GalleryPictures>({ count: 0, pictures: [] },
    { equals: (a, b) => a.count === b.count && a.pictures.join('\n') === b.pictures.join('\n') })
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
  const more = () => found().count - found().pictures.length
  return <span class="workspace-gallery-strip" ref={strip} role={found().pictures.length ? 'img' : undefined}
    aria-label={found().pictures.length ? t('{0} pictures', found().count) : undefined}>
    <For each={found().pictures}>{href => <Picture path={props.path} href={href} />}</For>
    <Show when={found().pictures.length && more() > 0}><small>+{more()}</small></Show>
  </span>
}
