import { t } from '../i18n'
// Gallery mode: the open document as a photo grid. Every edit made here is a
// transaction on the same editor, so undo, autosave and conflict detection apply.
import type { Node } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'
import { bindGalleryPaste } from './galleryPaste'
import { bindGalleryDrag } from './galleryDrag'
import { Portal } from '@solidjs/web'
import { galleryItems, moveImage, setGallery, setImageAlt, type GalleryItem } from '../core/galleryModel'
import type { GalleryLayout } from '../core/markdown'
import type { ImageAsset, WatchImage } from '../core/imageAssetCache'
import { removeMediaReference } from '../core/editorCaret'
import { showExpandedPreview } from '../core/expandedPreview'
import { createDialog, dialogButton, dialogField } from './dialogKit'

type ImageItem = Extract<GalleryItem, { kind: 'image' }>
type HeadingItem = Extract<GalleryItem, { kind: 'heading' }>
type TextItem = Extract<GalleryItem, { kind: 'text' }>
type OtherItem = Extract<GalleryItem, { kind: 'other' }>
type Size = 'small' | 'medium' | 'large'
const sizeKey = 'onebox:gallery-size'
const tileSizes: Readonly<Record<Size, number>> = { small: 120, medium: 180, large: 240 }

function savedSize(): Size {
  try {
    const value = localStorage.getItem(sizeKey)
    return value === 'small' || value === 'large' ? value : 'medium'
  } catch { return 'medium' }
}

/** Resolves a document image to a displayable URL through the editor's image cache. */
function useImage(src: () => string, context: () => string | null | undefined, watch?: WatchImage) {
  const [asset, setAsset] = createSignal<ImageAsset>()
  createEffect(() => [src(), context()] as const, ([href, ctx]) => {
    if (!watch) return
    setAsset(undefined)
    return watch(href, ctx, next => setAsset(next))
  })
  return () => watch ? asset()?.url : src()
}

export default function GalleryView(props: {
  doc: Node
  layout: GalleryLayout
  view: EditorView
  editable: boolean
  context: () => string | null | undefined
  watchImage?: WatchImage
  /** Opens the insert-image dialog at the end of the document. */
  onAddImage?: () => void
  onPasteFiles?: (files: File[]) => void
  onPasteLink: (url: string) => boolean
  onCopyImage?: (src: string) => void
  /** Leaves gallery mode; with a position, selects that image in the editor. */
  onExit: (pos?: number) => void
  /** A slot in the document title bar for the gallery controls. */
  toolbarHost?: () => HTMLElement | undefined
}) {
  const items = createMemo(() => galleryItems(props.doc))
  const images = createMemo(() => items().filter((item): item is ImageItem => item.kind === 'image'))
  const [size, setSize] = createSignal<Size>(savedSize())
  let grid!: HTMLDivElement
  const [menu, setMenu] = createSignal<{ key: string; x: number; y: number }>()
  /** Natural aspect ratios as images load, for the 「原比例」 rows. */
  const [ratios, setRatios] = createSignal<Record<string, number>>({})
  const byKey = (key: string | undefined) => key === undefined ? undefined : images().find(item => item.key === key)

  const chooseSize = (value: Size) => {
    setSize(value)
    try { localStorage.setItem(sizeKey, value) } catch { /* Keep the session size. */ }
  }
  const dispatch = (tr: ReturnType<typeof setGallery> | undefined) => {
    if (tr && props.editable) props.view.dispatch(tr.scrollIntoView())
  }
  const remove = (item: ImageItem) => {
    if (!props.editable) return
    removeMediaReference(props.view, item.pos)
  }
  const editCaption = (item: ImageItem) => {
    if (!props.editable) return
    const { dialog, body, footer } = createDialog({ className: 'gallery-caption', title: t('Edit caption'), onClose: () => dialog.close() })
    const { field, input } = dialogField({ label: t('Image caption'), icon: 'type', placeholder: t('Describe this image'), hint: t('Save as Markdown alt text') })
    input.value = item.alt
    const save = () => {
      const current = byKey(item.key)
      if (current) dispatch(setImageAlt(props.view.state, current.pos, input.value.trim()))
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

  let closePreview: (() => void) | undefined
  onCleanup(() => closePreview?.())
  const tileOf = (key: string) => [...document.querySelectorAll<HTMLElement>('.gallery-tile')].find(tile => tile.dataset.key === key)
  /** Opens the editor's image preview on `key`, with ←/→ stepping through the gallery. */
  const openPreview = (key: string) => {
    const trigger = tileOf(key)
    const list = images()
    const start = list.findIndex(item => item.key === key)
    if (!trigger || start < 0 || closePreview) return
    let current = start
    closePreview = showExpandedPreview(trigger, 'image', () => {}, () => {
      closePreview = undefined
      // Return keyboard focus to the image the preview ended on; nothing stays selected.
      const last = list[current]?.key
      if (last) tileOf(last)?.focus({ preventScroll: false })
    }, {
      index: start,
      count: list.length,
      caption: index => list[index]?.alt ?? '',
      onIndex: index => { current = index },
      onCopy: props.onCopyImage ? index => props.onCopyImage?.(list[index].src) : undefined,
      show(index, target) {
        const item = list[index]
        const thumbnail = tileOf(item.key)?.querySelector('img')
        const image = new Image()
        image.src = thumbnail?.getAttribute('src') || item.src
        image.alt = item.alt
        image.draggable = false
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
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'c' && props.onCopyImage) {
      event.preventDefault()
      props.onCopyImage(item.src)
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && props.editable) {
      event.preventDefault()
      remove(item)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      props.onExit(item.pos)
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
  function ImageTile(tile: { item: () => ImageItem }) {
    const image = tile.item
    const url = useImage(() => image().src, props.context, props.watchImage)
    const ratio = () => ratios()[image().key] ?? 1
    return (
      <figure class="gallery-tile" data-key={image().key} tabindex={0} draggable={false}
        title={props.editable ? t('Click to view, drag to reorder') : t('Click to view')}
        style={{ '--ratio': ratio() }}
        aria-label={image().alt || t('Image')}
        // A click previews straight away; there is no selection state.
        onClick={() => openPreview(image().key)}
        onKeyDown={event => onKey(event, image())}
        onContextMenu={event => { event.preventDefault(); setMenu({ key: image().key, x: event.clientX, y: event.clientY }) }}>
        <Show when={url()}>
          <img src={url()} alt={image().alt} decoding="async" loading="lazy" draggable={false}
            onLoad={event => {
              const img = event.currentTarget
              if (img.naturalWidth && img.naturalHeight) {
                const value = img.naturalWidth / img.naturalHeight
                setRatios(current => current[image().key] === value ? current : { ...current, [image().key]: value })
              }
            }} />
        </Show>
        <Show when={image().alt}><figcaption>{image().alt}</figcaption></Show>
      </figure>
    )
  }

  /** The gallery controls; in the document title bar when a slot is given, else above the grid. */
  function Toolbar(bar: { inline?: boolean }) {
    return (
      <div class={['gallery-toolbar', { 'gallery-toolbar-inline': !!bar.inline }]} role="toolbar" aria-label={t('Gallery')}>
        <span class="gallery-count">{t('Gallery · {0}', images().length)}</span>
        <div class="gallery-segment" role="radiogroup" aria-label={t('Layout')}>
          <button type="button" role="radio" aria-checked={props.layout === 'portrait' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'portrait'))}>{t('Portrait')}</button>
          <button type="button" role="radio" aria-checked={props.layout === 'rows' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'rows'))}>{t('Original ratio')}</button>
        </div>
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
        <button type="button" class="gallery-action" title={t('Exit gallery mode (⌘⇧G)')} onClick={() => props.onExit()}>{t('Exit')}</button>
      </div>
    )
  }

  return (
    <section class="gallery-view" data-layout={props.layout} style={{ '--gallery-tile': tileSizes[size()] + 'px' }}
      aria-label={t('Gallery')}>
      <Show when={props.toolbarHost?.()} fallback={<Toolbar inline />}>{(host) => (
        <Portal mount={host()}><Toolbar /></Portal>
      )}</Show>
      <div class="gallery-grid" ref={grid} data-sortable={props.editable ? '' : undefined}>
        <For each={items()} keyed={item => item.key}>{(item) => (
          <Switch fallback={<ImageTile item={item as () => ImageItem} />}>
            <Match when={item().kind === 'heading'}>
              <h2 class="gallery-heading" data-level={(item() as HeadingItem).level}>{(item() as HeadingItem).text}</h2>
            </Match>
            <Match when={item().kind === 'text'}>
              <p class="gallery-text">{(item() as TextItem).text}</p>
            </Match>
            <Match when={item().kind === 'other'}>
              <button type="button" class="gallery-other" onClick={() => props.onExit(item().pos)}>
                {t('Contains 1 ')}{(item() as OtherItem).label} {t('· View in editor')}
              </button>
            </Match>
          </Switch>
        )}</For>
        <span class="gallery-row-end" aria-hidden="true" />
      </div>
      <Show when={menu()}>{(open) => {
        const item = () => byKey(open().key)
        const act = (run: (target: ImageItem) => void) => () => { const target = item(); setMenu(undefined); if (target) run(target) }
        return (
          <Portal>
            <div class="gallery-menu block-menu" role="menu" style={{ left: open().x + 'px', top: open().y + 'px' }}>
              <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => openPreview(target.key))}>{t('View item')}</button>
              <Show when={props.onCopyImage}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => props.onCopyImage?.(target.src))}>{t('Copy image')}</button>
              </Show>
              <Show when={props.editable}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(editCaption)}>{t('Edit caption')}</button>
              </Show>
              <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => props.onExit(target.pos))}>{t('Reveal in editor')}</button>
              <Show when={props.editable}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(remove)}>{t('Delete')}</button>
              </Show>
            </div>
          </Portal>
        )
      }}</Show>
    </section>
  )
}
