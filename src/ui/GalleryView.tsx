import { t } from '../i18n'
// Gallery mode: the open document as a photo grid. Every edit made here is a
// transaction on the same editor, so undo, autosave and conflict detection apply.
import type { Node } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { bindGalleryPaste } from './galleryPaste'
import { bindGalleryDrag } from './galleryDrag'
import { fitRows } from './galleryRows'
import { Portal } from '@solidjs/web'
import { galleryItems, moveImage, moveVideo, setGallery, setImageAlt, type GalleryItem } from '../core/galleryModel'
import type { GalleryLayout } from '../core/markdown'
import type { ImageAsset, WatchImage } from '../core/imageAssetCache'
import type { JSONContent } from '@tiptap/core'
import { removeMediaNode, removeMediaReference } from '../core/editorCaret'
import { showExpandedPreview } from '../core/expandedPreview'
import type { MediaResource } from '../core/attachmentLinks'
import { animationElement, motionToggle, toggleAnimation, videoParagraph, videoPreview } from '../core/video'
import { createDialog, dialogButton, dialogField } from './dialogKit'
import { clock } from './mediaDetails'

type ImageItem = Extract<GalleryItem, { kind: 'image' }>
type VideoItem = Extract<GalleryItem, { kind: 'video' }>
type Size = 'small' | 'medium' | 'large'
const sizeKey = 'onebox:gallery-size'
const tileSizes: Readonly<Record<Size, number>> = { small: 120, medium: 180, large: 240 }
/** Row heights for videos, which need more room than photos to be readable. */
const videoHeights: Readonly<Record<Size, number>> = { small: 220, medium: 300, large: 400 }

type Space = { width: number; gap: number }
/** Follows a grid's inner width, which the rows are fitted to. */
function watchSpace(grid: HTMLElement, update: (next: Space) => void) {
  const observer = new ResizeObserver(() =>
    update({ width: grid.clientWidth, gap: parseFloat(getComputedStyle(grid).columnGap) || 0 }))
  observer.observe(grid)
  return () => observer.disconnect()
}
const sameSpace = { equals: (a: Space, b: Space) => a.width === b.width && a.gap === b.gap }

/** Reads a video's length and shape from its header, without keeping a player around. */
function readVideoInfo(url: string, done: (duration: number, ratio: number) => void) {
  const media = document.createElement('video')
  const release = () => {
    media.onloadedmetadata = media.onerror = null
    media.removeAttribute('src')
    media.load()
  }
  media.preload = 'metadata'
  media.muted = true
  media.onloadedmetadata = () => {
    const ratio = media.videoHeight ? media.videoWidth / media.videoHeight : 0
    const duration = media.duration
    release()
    done(duration, ratio)
  }
  media.onerror = release
  media.src = url
  return release
}

function savedSize(): Size {
  try {
    const value = localStorage.getItem(sizeKey)
    return value === 'small' || value === 'large' ? value : 'medium'
  } catch { return 'medium' }
}

/** Resolves a document image to a displayable URL through the editor's image cache. */
function useImage(src: () => string, context: () => string | null | undefined, watch?: WatchImage) {
  const [asset, setAsset] = createSignal<ImageAsset>()
  let release: (() => void) | undefined
  createEffect(() => [src(), context()] as const, ([href, ctx]) => {
    if (!watch) return
    // Subscribe first so even an over-budget thumbnail stays pinned across a rename.
    // watch synchronously supplies the cached asset or clears it for a new folder.
    const previous = release
    release = watch(href, ctx, next => setAsset(next))
    previous?.()
  })
  onCleanup(() => release?.())
  return () => watch ? asset()?.url : src()
}

export default function GalleryView(props: {
  doc: Node
  layout: GalleryLayout
  view: EditorView
  editable: boolean
  context: () => string | null | undefined
  watchImage?: WatchImage
  /** Smaller versions for the tiles, so that scrolling does not decode whole photos. */
  watchThumbnail?: WatchImage
  /** Opens the insert-image dialog at the end of the document. */
  onAddImage?: () => void
  onAddVideo?: () => void
  resolveVideo?: (href: string) => Promise<string>
  onPasteFiles?: (files: File[]) => void
  onPasteLink: (url: string) => boolean
  onCopyMedia?: (media: MediaResource, node?: JSONContent) => Promise<boolean>
  onMediaDetails?: (media: MediaResource) => void
  /** Leaves gallery mode; with a position, selects that image in the editor. */
  onExit: (pos?: number) => void
  /** A slot in the document title bar for the gallery controls. */
  toolbarHost?: () => HTMLElement | undefined
}) {
  const items = createMemo(() => galleryItems(props.doc))
  const images = createMemo(() => items().filter((item): item is ImageItem => item.kind === 'image'))
  const videos = createMemo(() => items().filter((item): item is VideoItem => item.kind === 'video'))
  const [size, setSize] = createSignal<Size>(savedSize())
  let grid!: HTMLDivElement
  const [menu, setMenu] = createSignal<{ key: string; x: number; y: number }>()
  /** Natural aspect ratios as images load, for the 「原比例」 rows. */
  const [ratios, setRatios] = createSignal<Record<string, number>>({})
  const [space, setSpace] = createSignal<Space>({ width: 0, gap: 0 }, sameSpace)
  onSettled(() => watchSpace(grid, setSpace))
  /** Image widths for the 「原比例」 rows. */
  const rowWidths = createMemo(() => {
    const { width, gap } = space()
    if (props.layout !== 'rows' || !width) return []
    const known = ratios()
    // As tall as a 「竖屏」 tile, so switching layouts keeps the scale.
    return fitRows(images().map(item => known[item.key] ?? 1), width, tileSizes[size()] * 4 / 3, gap)
  })
  const byKey = (key: string | undefined) => key === undefined ? undefined : images().find(item => item.key === key)

  // The paragraph of a video or animation, or the image itself.
  const nodeOf = (item: ImageItem | VideoItem) =>
    props.view.state.doc.nodeAt(item.kind === 'image' && item.animation ? item.pos - 1 : item.pos) ?? undefined
  const resourceOf = (item: ImageItem | VideoItem): MediaResource => item.kind === 'video' ? { kind: 'video', href: item.asset.href }
    : { kind: item.animation ? 'video' : 'image', href: item.src }
  const copy = (item: ImageItem | VideoItem) => props.onCopyMedia?.(resourceOf(item), nodeOf(item)?.toJSON())
  const cut = (item: ImageItem | VideoItem) => {
    const node = nodeOf(item)
    if (props.editable && node) void copy(item)?.then(ok => { if (ok && props.editable) removeMediaNode(props.view, node) })
  }
  const chooseSize = (value: Size) => {
    setSize(value)
    try { localStorage.setItem(sizeKey, value) } catch { /* Keep the session size. */ }
  }
  const dispatch = (tr: ReturnType<typeof setGallery> | undefined) => {
    if (tr && props.editable) props.view.dispatch(tr.scrollIntoView())
  }
  const remove = (item: ImageItem) => {
    if (!props.editable) return
    removeMediaReference(props.view, item.animation ? item.pos - 1 : item.pos)
  }
  const captionOf = (item: ImageItem) => item.animation || !/\.(?:jpe?g|png|gif|webp|bmp|avif|svg|ico|apng)$/iu.test(item.alt) ? item.alt : ''
  const editCaption = (item: ImageItem | VideoItem) => {
    if (!props.editable) return
    const { dialog, body, footer } = createDialog({ className: 'gallery-caption', title: t('Edit caption'), onClose: () => dialog.close() })
    const asset = item.kind === 'video' ? item.asset : item.animation
    const { field, input } = dialogField({ label: t('Caption (optional)'), icon: 'type', placeholder: t('Leave blank to hide') })
    input.value = item.kind === 'image' ? captionOf(item) : item.asset.caption ? item.asset.name : ''
    const save = () => {
      const current = items().find(entry => entry.key === item.key)
      const text = input.value.trim()
      const state = props.view.state
      if (asset && current && text !== (asset.caption ? asset.name : '')) {
        const pos = current.kind === 'video' ? current.pos : current.pos - 1
        const block = state.doc.nodeAt(pos)
        if (block) {
          const next = videoParagraph({ ...asset, name: text, caption: !!text })
          dispatch(state.tr.replaceWith(pos, pos + block.nodeSize, state.schema.nodeFromJSON(next)))
        }
      } else if (!asset && current) dispatch(setImageAlt(state, current.pos, text))
      dialog.close()
    }
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) save() }
    body.append(field)
    footer.append(dialogButton(t('Cancel'), () => dialog.close()), dialogButton(t('Save'), save, 'primary'))
    dialog.onclose = () => dialog.remove()
    document.body.append(dialog)
    dialog.showModal()
    input.select()
  }

  const watchTile = untrack(() => props.watchThumbnail ?? props.watchImage)
  let closePreview: (() => void) | undefined
  onCleanup(() => closePreview?.())
  /** The photo in full size. Undefined when it cannot be read, or takes too long. */
  const original = (src: string, releases: (() => void)[]) => new Promise<string | undefined>(resolve => {
    const watch = props.watchThumbnail && props.watchImage
    if (!watch) return resolve(undefined)
    const timer = setTimeout(resolve, 3000)
    releases.push(watch(src, props.context(), asset => {
      if (!asset) return
      clearTimeout(timer)
      resolve(asset.url)
    }))
  })
  const tileOf = (key: string) => [...document.querySelectorAll<HTMLElement>('.gallery-tile')].find(tile => tile.dataset.key === key)
  /** Opens the editor's image preview on `key`, with ←/→ stepping through the gallery. */
  const openPreview = (key: string) => {
    const trigger = tileOf(key)
    const list = images()
    const start = list.findIndex(item => item.key === key)
    if (!trigger || start < 0 || closePreview) return
    let current = start
    const releases: (() => void)[] = []
    closePreview = showExpandedPreview(trigger, 'image', () => {}, () => {
      closePreview = undefined
      for (const release of releases) release()
      // Return keyboard focus to the image the preview ended on; nothing stays selected.
      const last = list[current]?.key
      if (last) tileOf(last)?.focus({ preventScroll: false })
    }, {
      index: start,
      count: list.length,
      caption: index => list[index] ? captionOf(list[index]) : '',
      onIndex: index => { current = index },
      onCopy: props.onCopyMedia ? index => copy(list[index]) : undefined,
      show(index, target) {
        const item = list[index]
        if (item.animation && props.resolveVideo) {
          const media = animationElement(target.ownerDocument, item.alt)
          return props.resolveVideo(item.src).then(url => {
            media.src = url
            target.append(media, motionToggle(media))
          })
        }
        const thumbnail = tileOf(item.key)?.querySelector('img')
        const image = new Image()
        image.alt = item.alt
        image.draggable = false
        const shown = thumbnail?.getAttribute('src') || item.src
        if (props.watchThumbnail && props.watchImage) {
          return original(item.src, releases).then(url => {
            image.src = url ?? shown
            return image.decode().catch(() => {})
          }).then(() => { target.append(image) })
        }
        image.src = shown
        if (thumbnail?.complete && thumbnail.naturalWidth) {
          image.width = thumbnail.naturalWidth
          image.height = thumbnail.naturalHeight
          target.append(image)
          return
        }
        return image.decode().catch(() => {}).then(() => { target.append(image) })
      },
    })
  }

  const onKey = (event: KeyboardEvent, item: ImageItem) => {
    if (event.target instanceof HTMLButtonElement) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'c' && props.onCopyMedia) {
      event.preventDefault()
      copy(item)
    } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'x' && props.onCopyMedia && props.editable) {
      event.preventDefault()
      cut(item)
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && props.editable) {
      event.preventDefault()
      remove(item)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      props.onExit(item.animation ? item.pos - 1 : item.pos)
    } else if (event.key === ' ') {
      event.preventDefault()
      openPreview(item.key)
    }
  }
  createEffect(() => props.editable && props.onPasteFiles, insert => {
    if (insert) return bindGalleryPaste(grid, () => props.toolbarHost?.(), insert, props.onPasteLink)
  })
  let drag: ReturnType<typeof bindGalleryDrag> | undefined
  createEffect(() => props.editable, editable => {
    if (!editable) return
    drag = bindGalleryDrag(grid, (from, to, after) => {
      const source = byKey(from)
      const target = byKey(to)
      if (!source || !target || !props.editable) return
      const tr = moveImage(props.view.state, source.pos, target.pos, after)
      if (tr && !tr.doc.eq(props.view.state.doc)) props.view.dispatch(tr)
    })
    return () => { drag?.destroy(); drag = undefined }
  })
  createEffect(() => [props.doc, props.layout, size()], () => drag?.cancel())

  createEffect(menu, (open) => {
    if (!open) return
    const close = (event: Event) => { if (!(event.target as Element).closest?.('.gallery-menu')) setMenu(undefined) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(undefined) }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('keydown', escape, true)
    }
  })

  /** One image tile; a component so each tile owns its image subscription. */
  function ImageTile(tile: { item: () => ImageItem; width?: number }) {
    const image = tile.item
    const url = useImage(() => image().animation?.poster ?? image().src, props.context,
      untrack(() => image().animation && !image().animation?.poster ? undefined : watchTile))
    function Motion() {
      const media = animationElement(document, untrack(() => image().alt))
      media.preload = 'metadata'
      media.onloadedmetadata = () => {
        if (media.videoHeight) setRatios(r => ({ ...r, [image().key]: media.videoWidth / media.videoHeight }))
      }
      createEffect(() => url(), poster => {
        if (poster && untrack(image).animation?.poster) media.poster = poster
      })
      createEffect(() => [image().src, props.context()] as const, ([src]) => {
        let alive = true
        void untrack(() => props.resolveVideo)?.(src).then(value => {
          if (alive) media.src = value
        }).catch(() => { if (alive) media.title = t('Video missing or unsupported on this system') })
        return () => {
          alive = false
          media.removeAttribute('src')
          media.load()
        }
      })
      return [media, motionToggle(media)]
    }
    const ratio = () => ratios()[image().key] ?? 1
    return (
      <figure class="gallery-tile" data-key={image().key} tabindex={0} draggable={false}
        title={props.editable ? t('Click to view, drag to reorder') : t('Click to view')}
        style={{ '--ratio': ratio(), '--row-width': tile.width ? tile.width + 'px' : undefined }}
        aria-label={image().alt || t('Image')}
        // A click previews straight away; there is no selection state.
        onClick={() => openPreview(image().key)}
        onKeyDown={event => onKey(event, image())}
        onContextMenu={event => { event.preventDefault(); setMenu({ key: image().key, x: event.clientX, y: event.clientY }) }}>
        <Show when={image().animation && props.resolveVideo}><Motion /></Show>
        <Show when={url() && !(image().animation && props.resolveVideo)}>
          {/* Thumbnails are in memory already. Loading them at once tells every shape before scrolling there. */}
          <img src={url()} alt={image().alt} decoding="async" loading={props.watchThumbnail ? 'eager' : 'lazy'} draggable={false}
            onLoad={event => {
              const img = event.currentTarget
              if (img.naturalWidth && img.naturalHeight) {
                const value = img.naturalWidth / img.naturalHeight
                setRatios(current => current[image().key] === value ? current : { ...current, [image().key]: value })
              }
            }} />
        </Show>
        <Show when={captionOf(image())}><figcaption>{captionOf(image())}</figcaption></Show>
      </figure>
    )
  }

  /** The videos, in rows like the images, and reordered by dragging in the same way. */
  function VideoGrid() {
    let list!: HTMLDivElement
    let videoDrag: ReturnType<typeof bindGalleryDrag> | undefined
    const [space, setSpace] = createSignal<Space>({ width: 0, gap: 0 }, sameSpace)
    onSettled(() => watchSpace(list, setSpace))
    const widths = createMemo(() => {
      const { width, gap } = space()
      const known = ratios()
      return width ? fitRows(videos().map(item => known[item.key] ?? 16 / 9), width, videoHeights[size()], gap) : []
    })
    createEffect(() => props.editable, editable => {
      if (!editable) return
      videoDrag = bindGalleryDrag(list, (from, to, after) => {
        const source = videos().find(item => item.key === from)
        const target = videos().find(item => item.key === to)
        if (!source || !target || !props.editable) return
        const tr = moveVideo(props.view.state, source.pos, target.pos, after)
        if (tr && !tr.doc.eq(props.view.state.doc)) props.view.dispatch(tr)
      }, '.gallery-video')
      return () => { videoDrag?.destroy(); videoDrag = undefined }
    })
    createEffect(() => [props.doc, size()], () => videoDrag?.cancel())
    return (
      <div class="gallery-videos" ref={list} data-sortable={props.editable ? '' : undefined}>
        <For each={videos()} keyed={item => item.key}>{(item, index) => <VideoTile item={item} width={widths()[index()]} />}</For>
      </div>
    )
  }

  function VideoTile(tile: { item: () => VideoItem; width?: number }) {
    const asset = () => tile.item().asset
    let cover!: HTMLSpanElement
    const [duration, setDuration] = createSignal('')
    createEffect(() => [asset().href, props.context()] as const, ([href]) => {
      const resolve = props.resolveVideo
      if (!resolve) return
      let alive = true
      let release: (() => void) | undefined
      const read = () => void resolve(href).then(url => {
        if (alive) release = readVideoInfo(url, (seconds, ratio) => {
          release = undefined
          setDuration(Number.isFinite(seconds) && seconds > 0 ? clock(seconds) : '')
          // The cover decides the shape; the video's own shape stands in when there is none.
          const key = tile.item().key
          if (ratio) setRatios(current => current[key] ? current : { ...current, [key]: ratio })
        })
      }).catch(() => { /* A missing file keeps its cover; opening it explains the problem. */ })
      const observer = typeof IntersectionObserver === 'undefined' ? undefined
        : new IntersectionObserver(entries => {
          if (!entries.some(entry => entry.isIntersecting)) return
          observer?.disconnect()
          read()
        })
      if (observer) observer.observe(cover)
      else read()
      return () => {
        alive = false
        observer?.disconnect()
        release?.()
      }
    })
    const open = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
      const resolve = props.resolveVideo
      if (!resolve) return props.onExit(tile.item().pos)
      if (closePreview) return
      const trigger = event.currentTarget
      closePreview = showExpandedPreview(trigger, 'video', content => {
        const player = videoPreview(content.ownerDocument, asset(), resolve, {
          document: props.context(), watchImage: props.watchImage,
        })
        content.append(player.dom)
        return player.destroy
      }, () => { closePreview = undefined })
    }
    function Poster() {
      const url = useImage(() => asset().poster!, props.context, watchTile)
      return <Show when={url()}><img src={url()} alt="" decoding="async" loading="lazy" draggable={false}
        onLoad={event => {
          const img = event.currentTarget
          const key = tile.item().key
          if (img.naturalWidth && img.naturalHeight) setRatios(current => ({ ...current, [key]: img.naturalWidth / img.naturalHeight }))
        }} /></Show>
    }
    return (
      <button type="button" class="gallery-video" onClick={open}
        data-key={tile.item().key} draggable={false}
        style={{ '--ratio': ratios()[tile.item().key] ?? 16 / 9, '--row-width': tile.width ? tile.width + 'px' : undefined }} aria-label={asset().caption ? asset().name : t('Video')}
        onContextMenu={event => {
          if (!props.editable && !props.onCopyMedia && !props.onMediaDetails) return
          event.preventDefault()
          setMenu({ key: tile.item().key, x: event.clientX, y: event.clientY })
        }}>
        <span class="gallery-video-cover" ref={cover}>
          <Show when={asset().poster}><Poster /></Show>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 5a1 1 0 0 1 1.5-.86l12 7a1 1 0 0 1 0 1.72l-12 7A1 1 0 0 1 7 19Z" /></svg>
          <Show when={duration()}><span class="gallery-video-duration">{duration()}</span></Show>
        </span>
        <Show when={asset().caption}><span class="gallery-video-title">{asset().name}</span></Show>
      </button>
    )
  }

  /** The gallery controls; in the document title bar when a slot is given, else above the grid. */
  function Toolbar(bar: { inline?: boolean }) {
    return (
      <div class={['gallery-toolbar', { 'gallery-toolbar-inline': !!bar.inline }]} role="toolbar" aria-label={t('Gallery')}>
        <span class="gallery-count">{videos().length ? t('Gallery') : t('Gallery · {0}', images().length)}</span>
        <Show when={images().length || !videos().length}>
        <div class="gallery-segment" role="radiogroup" aria-label={t('Layout')}>
          <button type="button" role="radio" aria-checked={props.layout === 'portrait' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'portrait'))}>{t('Portrait')}</button>
          <button type="button" role="radio" aria-checked={props.layout === 'rows' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'rows'))}>{t('Original ratio')}</button>
        </div>
        </Show>
        <div class="gallery-segment" role="radiogroup" aria-label={t('Size')}>
          <For each={['small', 'medium', 'large'] as const}>{value => (
            <button type="button" role="radio" aria-checked={size() === value ? 'true' : 'false'} onClick={() => chooseSize(value)}>
              {{ small: t('Small'), medium: t('Medium'), large: t('Large') }[value]}
            </button>
          )}</For>
        </div>
        <Show when={props.editable && props.onAddImage}>
          <button type="button" class="gallery-action" title={t('You can also paste images (⌘V / Ctrl+V)')} onClick={() => props.onAddImage?.()}>{t('＋ Add images')}</button>
        </Show>
        <Show when={props.editable && props.onAddVideo}>
          <button type="button" class="gallery-action" onClick={() => props.onAddVideo?.()}>{t('＋ Add video')}</button>
        </Show>
        <button type="button" class="gallery-action" title={t('Exit gallery mode (⌘⇧G)')} onClick={() => props.onExit()}>{t('Exit')}</button>
      </div>
    )
  }

  return (
    <section class="gallery-view" data-layout={props.layout} style={{ '--gallery-tile': tileSizes[size()] + 'px', '--gallery-video': videoHeights[size()] + 'px' }}
      aria-label={t('Gallery')}>
      <Show when={props.toolbarHost?.()} fallback={<Toolbar inline />}>{(host) => (
        <Portal mount={host()}><Toolbar /></Portal>
      )}</Show>
      <Show when={images().length && videos().length}>
        <h2 class="gallery-section-title">{t('Images')} <span>{images().length}</span></h2>
      </Show>
      <div class="gallery-grid" ref={grid} data-sortable={props.editable ? '' : undefined}>
        <For each={images()} keyed={item => item.key}>{(item, index) => <ImageTile item={item} width={rowWidths()[index()]} />}</For>
      </div>
      <Show when={videos().length}>
        <h2 class="gallery-section-title">{t('Videos')} <span>{videos().length}</span></h2>
        <VideoGrid />
      </Show>
      <Show when={menu()}>{(open) => {
        const item = () => byKey(open().key)
        const video = () => videos().find(entry => entry.key === open().key)
        const switchMode = () => {
          const target = item()
          const pos = target?.animation ? target.pos - 1 : video()?.pos
          setMenu(undefined)
          if (pos !== undefined && props.editable) toggleAnimation(props.view, pos)
        }
        const act = (run: (target: ImageItem) => void) => () => { const target = item(); setMenu(undefined); if (target) run(target) }
        return (
          <Portal>
            <div class="gallery-menu block-menu" role="menu" style={{ left: open().x + 'px', top: open().y + 'px' }}>
              <Show when={props.editable && (video() || item()?.animation)}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={switchMode}>
                  {video() ? t('Show as animated image') : t('Show as video')}
                </button>
              </Show>
              <Show when={props.editable && (video() || item()?.animation)}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={() => {
                  const target = video() ?? item()
                  setMenu(undefined)
                  if (target) editCaption(target)
                }}>{(video()?.asset ?? item()?.animation)?.caption ? t('Edit caption') : t('Add caption')}</button>
              </Show>
              <Show when={item()}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => openPreview(target.key))}>{t('View item')}</button>
                <Show when={props.onCopyMedia}>
                  <button type="button" role="menuitem" class="block-menu-item" onClick={act(copy)}>{item()?.animation ? t('Copy') : t('Copy image')}</button>
                  <Show when={props.editable}>
                    <button type="button" role="menuitem" class="block-menu-item" onClick={act(cut)}>{t('Cut')}</button>
                  </Show>
                </Show>
                <Show when={props.editable && !item()?.animation}>
                  <button type="button" role="menuitem" class="block-menu-item" onClick={act(editCaption)}>{t('Edit caption')}</button>
                </Show>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => props.onExit(target.animation ? target.pos - 1 : target.pos))}>{t('Reveal in editor')}</button>
                <Show when={props.onMediaDetails}><button type="button" role="menuitem" class="block-menu-item" onClick={act(target => props.onMediaDetails?.(resourceOf(target)))}>{t('Properties')}</button></Show>
                <Show when={props.editable}>
                  <button type="button" role="menuitem" class="block-menu-item" onClick={act(remove)}>{t('Delete')}</button>
                </Show>
              </Show>
              <Show when={video()}>{target => {
                const run = (action: (item: VideoItem) => void) => () => { const item = target(); setMenu(undefined); action(item) }
                return <>
                  <Show when={props.onCopyMedia}>
                    <button type="button" role="menuitem" class="block-menu-item" onClick={run(item => void copy(item))}>{t('Copy')}</button>
                    <Show when={props.editable}><button type="button" role="menuitem" class="block-menu-item" onClick={run(cut)}>{t('Cut')}</button></Show>
                  </Show>
                  <Show when={props.onMediaDetails}><button type="button" role="menuitem" class="block-menu-item" onClick={run(item => props.onMediaDetails?.(resourceOf(item)))}>{t('Properties')}</button></Show>
                  <Show when={props.editable}><button type="button" role="menuitem" class="block-menu-item" onClick={run(item => removeMediaReference(props.view, item.pos))}>{t('Delete')}</button></Show>
                </>
              }}</Show>
            </div>
          </Portal>
        )
      }}</Show>
    </section>
  )
}
