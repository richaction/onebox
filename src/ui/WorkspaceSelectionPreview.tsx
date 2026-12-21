import { t } from '../i18n'
import { convertFileSrc } from '@tauri-apps/api/core'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { desktopWorkspace, type WorkspaceEntry } from '../io/tauri'
import { FilePreviewDialog } from './FilePreview'
import WorkspaceEntryIcon from './WorkspaceEntryIcon'
import { isImagePreview } from './previewImage'
import type { WorkspaceSelection } from './WorkspaceSidebar'

export function FileThumbnail(props: { entry: WorkspaceEntry; root?: string }) {
  let thumbnail!: HTMLSpanElement
  const [source, setSource] = createSignal<string>()
  const image = () => isImagePreview(props.entry.name)
  onSettled(() => {
    if (!image()) return
    let disposed = false
    const load = () => {
      void desktopWorkspace.preparePreview(props.root, props.entry.path).then((path) => {
        if (typeof path === 'string' && !disposed) setSource(convertFileSrc(path))
      }).catch(() => { /* The file icon also covers unavailable thumbnails. */ })
    }
    const observer = typeof IntersectionObserver === 'undefined' ? undefined
      : new IntersectionObserver(([entry]) => {
        if (disposed || !entry?.isIntersecting) return
        observer?.disconnect()
        load()
      })
    if (observer) observer.observe(thumbnail)
    else load()
    return () => {
      disposed = true
      observer?.disconnect()
    }
  })

  return (
    <span class="selection-preview-thumbnail" ref={thumbnail} aria-hidden="true">
      <Show when={source()} fallback={
        <WorkspaceEntryIcon name={props.entry.name} directory={props.entry.directory} />
      }>
        {(url) => <img src={url()} alt="" draggable={false} decoding="async" onError={() => setSource(undefined)} />}
      </Show>
    </span>
  )
}

function ItemPreview(props: {
  entry: WorkspaceEntry
  root?: string
  cut: boolean
  onRemove: () => void
  onOpen: (trigger: HTMLButtonElement) => void
}) {
  const image = () => isImagePreview(props.entry.name)
  const kind = () => {
    const dot = props.entry.name.lastIndexOf('.')
    const extension = dot > 0 ? props.entry.name.slice(dot + 1).toUpperCase() : ''
    return [extension, image() ? t('Image') : t('File')].filter(Boolean).join(' ')
  }

  const remove = (button: HTMLButtonElement) => {
    const item = button.parentElement
    const next = item?.nextElementSibling ?? item?.previousElementSibling
    next?.querySelector('button')?.focus({ preventScroll: true })
    props.onRemove()
  }

  return (
    <li>
      <button type="button" class={['selection-preview-item', { 'selection-preview-item-cut': props.cut }]}
        title={props.entry.path} aria-haspopup="dialog"
        onPointerDown={(event) => {
          // macOS may turn Ctrl-click into a context menu instead of dispatching click.
          if (!event.ctrlKey || (event.button !== 0 && event.button !== 2)) return
          event.preventDefault()
          remove(event.currentTarget)
        }}
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey) remove(event.currentTarget)
          else if (!event.shiftKey) props.onOpen(event.currentTarget)
        }}>
        <FileThumbnail entry={props.entry} root={props.root} />
        <span class="selection-preview-description">
          <strong>{props.entry.name}</strong>
          <small>{kind()}</small>
        </span>
      </button>
    </li>
  )
}

export default function WorkspaceSelectionPreview(props: {
  selection: WorkspaceSelection
  folderFor?: (path: string) => string | undefined
  root?: string
  onFilePreviewOpenChange: (open: boolean) => void
  onOpenExternal: (entry: WorkspaceEntry, application?: string) => void
  onSaveHint: () => void
  saveHint: string
}) {
  const [preview, setPreview] = createSignal<{ path: string; trigger: HTMLButtonElement }>()
  const entries = () => props.selection.entries()
  const previewEntry = createMemo(() => entries().find(({ path }) => path === preview()?.path))
  createEffect(() => !!preview() && !previewEntry(), (missing) => { if (missing) setPreview(undefined) })
  createEffect(() => !!previewEntry(), (open) => { props.onFilePreviewOpenChange(open) })
  onCleanup(() => props.onFilePreviewOpenChange(false))
  return (
    <section class="file-preview selection-preview" aria-label={t('Selection preview')}
      onKeyDown={(event) => { if (!previewEntry()) props.selection.onKeyDown(event) }}>
      <header class="file-preview-toolbar selection-preview-toolbar" data-activate-on-release inert={!!previewEntry()}>
        <strong role="status">{t('Files selected: {0}', entries().length)}</strong>
        <div class="selection-preview-message" role="status">{props.selection.message()}</div>
        <div class="file-preview-actions" role="group" aria-label={t('Selection options')}>
          <button type="button" disabled={!props.selection.canCopy()} onClick={() => props.selection.copy(true)}>{t('Cut')}</button>
          <button type="button" disabled={!props.selection.canCopy()} onClick={() => props.selection.copy(false)}>{t('Copy')}</button>
        </div>
      </header>
      <div class="preview-surface selection-preview-surface" inert={!!previewEntry()}
        onContextMenu={(event) => { if (event.ctrlKey) event.preventDefault() }}>
        <ul class="selection-preview-items" aria-label={t('Selected items')}>
          <For each={entries()}>{(entry) => (
            <ItemPreview entry={entry} root={props.folderFor?.(entry.path) ?? props.root} cut={props.selection.cutPaths().has(entry.path)}
              onRemove={() => props.selection.remove(entry.path)} onOpen={(trigger) => setPreview({ path: entry.path, trigger })} />
          )}</For>
        </ul>
      </div>
      <Show when={previewEntry()} keyed>{(entry) => (
        <FilePreviewDialog entry={entry} root={props.folderFor?.(entry.path) ?? props.root} trigger={preview()!.trigger} onClose={() => setPreview(undefined)}
          onOpenExternal={(application) => props.onOpenExternal(entry, application)}
          onSaveHint={props.onSaveHint} saveHint={props.saveHint} />
      )}</Show>
    </section>
  )
}
