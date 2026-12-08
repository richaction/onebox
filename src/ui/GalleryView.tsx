// Gallery mode: the open document as a photo grid. Every edit made here is a
// transaction on the same editor, so undo, autosave and conflict detection apply.
import type { Node } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'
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
  /** Leaves gallery mode; with a position, selects that image in the editor. */
  onExit: (pos?: number) => void
  /** A slot in the document title bar for the gallery controls. */
  toolbarHost?: () => HTMLElement | undefined
}) {
  const items = createMemo(() => galleryItems(props.doc))
  const images = createMemo(() => items().filter((item): item is ImageItem => item.kind === 'image'))
  const [size, setSize] = createSignal<Size>(savedSize())
  const [selected, setSelected] = createSignal<string>()
  const [dragging, setDragging] = createSignal<string>()
  const [dropAt, setDropAt] = createSignal<{ key: string; after: boolean }>()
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
    setSelected(undefined)
  }
  const editCaption = (item: ImageItem) => {
    if (!props.editable) return
    const { dialog, body, footer } = createDialog({ className: 'gallery-caption', title: '编辑说明', onClose: () => dialog.close() })
    const { field, input } = dialogField({ label: '图片说明', icon: 'type', placeholder: '描述这张图片', hint: '保存为 Markdown 图片的替代文字' })
    input.value = item.alt
    const save = () => {
      const current = byKey(item.key)
      if (current) dispatch(setImageAlt(props.view.state, current.pos, input.value.trim()))
      dialog.close()
    }
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) save() }
    body.append(field)
    footer.append(dialogButton('取消', () => dialog.close()), dialogButton('保存', save, 'primary'))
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
      const last = list[current]?.key
      setSelected(last)
      if (last) tileOf(last)?.focus({ preventScroll: false })
    }, {
      index: start,
      count: list.length,
      caption: index => list[index]?.alt ?? '',
      onIndex: index => { current = index },
      async show(index, target) {
        const item = list[index]
        const image = new Image()
        image.src = tileOf(item.key)?.querySelector('img')?.getAttribute('src') || item.src
        image.alt = item.alt
        image.draggable = false
        await image.decode().catch(() => {})
        if (image.naturalWidth) {
          image.width = image.naturalWidth
          image.height = image.naturalHeight
        }
        target.append(image)
      },
    })
  }

  const onKey = (event: KeyboardEvent, item: ImageItem) => {
    if ((event.key === 'Delete' || event.key === 'Backspace') && props.editable) {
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
  const onDragOver = (event: DragEvent, item: ImageItem) => {
    const source = dragging()
    if (!source || source === item.key || !props.editable) return
    event.preventDefault()
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
    setDropAt({ key: item.key, after: event.clientX > box.left + box.width / 2 })
  }
  const onDrop = (event: DragEvent) => {
    event.preventDefault()
    const source = byKey(dragging())
    const target = dropAt()
    const into = byKey(target?.key)
    setDragging(undefined)
    setDropAt(undefined)
    if (source && into && target) dispatch(moveImage(props.view.state, source.pos, into.pos, target.after))
  }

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
      <figure class="gallery-tile" data-key={image().key} tabindex={0} draggable={props.editable ? 'true' : 'false'}
        style={{ '--ratio': ratio() }}
        aria-label={image().alt || '图片'} aria-selected={selected() === image().key ? 'true' : 'false'}
        data-drop={dropAt()?.key === image().key ? (dropAt()!.after ? 'after' : 'before') : undefined}
        data-dragging={dragging() === image().key ? '' : undefined}
        // As in the editor: the first click selects, a click on the selected image previews it.
        onClick={() => selected() === image().key ? openPreview(image().key) : setSelected(image().key)}
        onKeyDown={event => onKey(event, image())}
        onContextMenu={event => { event.preventDefault(); setSelected(image().key); setMenu({ key: image().key, x: event.clientX, y: event.clientY }) }}
        onDragStart={event => { setDragging(image().key); event.dataTransfer?.setData('text/plain', image().src) }}
        onDragOver={event => onDragOver(event, image())}
        onDragEnd={() => { setDragging(undefined); setDropAt(undefined) }}>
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
      <div class={['gallery-toolbar', { 'gallery-toolbar-inline': !!bar.inline }]} role="toolbar" aria-label="画廊">
        <span class="gallery-count">画廊 · {images().length} 张</span>
        <div class="gallery-segment" role="radiogroup" aria-label="排法">
          <button type="button" role="radio" aria-checked={props.layout === 'portrait' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'portrait'))}>竖屏</button>
          <button type="button" role="radio" aria-checked={props.layout === 'rows' ? 'true' : 'false'} disabled={!props.editable}
            onClick={() => dispatch(setGallery(props.view.state, 'rows'))}>原比例</button>
        </div>
        <div class="gallery-segment" role="radiogroup" aria-label="大小">
          <For each={['small', 'medium', 'large'] as const}>{value => (
            <button type="button" role="radio" aria-checked={size() === value ? 'true' : 'false'} onClick={() => chooseSize(value)}>
              {{ small: '小', medium: '中', large: '大' }[value]}
            </button>
          )}</For>
        </div>
        <Show when={props.editable && props.onAddImage}>
          <button type="button" class="gallery-action" onClick={() => props.onAddImage?.()}>＋ 添加图片</button>
        </Show>
        <button type="button" class="gallery-action" title="退出画廊模式（⌘⇧G）" onClick={() => props.onExit()}>退出</button>
      </div>
    )
  }

  return (
    <section class="gallery-view" data-layout={props.layout} style={{ '--gallery-tile': tileSizes[size()] + 'px' }}
      aria-label="画廊">
      <Show when={props.toolbarHost?.()} fallback={<Toolbar inline />}>{(host) => (
        <Portal mount={host()}><Toolbar /></Portal>
      )}</Show>
      <div class="gallery-grid" onDrop={onDrop} onDragOver={event => { if (dragging()) event.preventDefault() }}>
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
                此处有 1 个{(item() as OtherItem).label} · 在编辑器中查看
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
              <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => openPreview(target.key))}>查看</button>
              <Show when={props.editable}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(editCaption)}>编辑说明</button>
              </Show>
              <button type="button" role="menuitem" class="block-menu-item" onClick={act(target => props.onExit(target.pos))}>在编辑器中定位</button>
              <Show when={props.editable}>
                <button type="button" role="menuitem" class="block-menu-item" onClick={act(remove)}>删除</button>
              </Show>
            </div>
          </Portal>
        )
      }}</Show>
    </section>
  )
}
