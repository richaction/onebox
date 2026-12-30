import { t } from '../i18n'
import { createEffect, createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { desktopWorkspace, type FileApplications, type WorkspaceEntry } from '../io/tauri'
import ViewerFrame from './ViewerFrame'
import LocalPage from './LocalPage'
import FileName, { type FileBackAction, type TitleEdit } from './FileName'
import { isImagePreview, type ImagePreviewAction, type ImagePreviewState } from './previewImage'

const previewRequest = (entry: WorkspaceEntry, root?: string) => ({
  entry, root, ready: createSignal(false), image: createSignal<ImagePreviewState>(), outline: createSignal(false),
  /** Counts the times an HTML file was started. 0 is the safe preview. */
  run: createSignal(0),
})

function AppIcon(props: { src?: string | null }) {
  return (
    <span class="file-open-with-icon" aria-hidden="true">
      <Show when={props.src} fallback={<span class="file-open-with-generic" />}>
        {(src) => <img src={src()} alt="" draggable={false} />}
      </Show>
    </span>
  )
}

interface FilePreviewProps {
  root?: string
  entry?: WorkspaceEntry
  onOpenExternal: (application?: string) => void
  onSaveHint: () => void
  saveHint: string
  onClose: () => void
  back?: FileBackAction
  titleEdit?: TitleEdit
  /** HTML files can run here, with their scripts. */
  canRun?: boolean
}

export function FilePreviewDialog(props: FilePreviewProps & { trigger: HTMLButtonElement }) {
  let dialog!: HTMLDivElement
  const close = () => {
    const trigger = props.trigger
    props.onClose()
    trigger.focus({ preventScroll: true })
  }
  onSettled(() => {
    dialog.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        if (dialog.querySelector('[popover]:popover-open')) return
        event.preventDefault()
        close()
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        props.onSaveHint()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  return (
    <div class="file-preview-overlay">
      <div class="file-preview-dialog" ref={dialog} role="dialog" aria-modal="true" tabindex={-1}
        aria-label={t('Preview {0}', props.entry?.name ?? '')}>
        <FilePreview {...props} onClose={close} showClose />
      </div>
    </div>
  )
}

export default function FilePreview(props: FilePreviewProps & { showClose?: boolean }) {
  const menuId = createUniqueId()
  const [menuOpen, setMenuOpen] = createSignal(false)
  const [applications, setApplications] = createSignal<FileApplications>()
  const [applicationIcons, setApplicationIcons] = createSignal<Record<string, string>>({})
  const [imageCommand, setImageCommand] = createSignal<{ action: ImagePreviewAction }>()
  const requested = createMemo(() => {
    const { entry, root } = props
    return entry ? previewRequest(entry, root) : undefined
  })
  const imageState = () => requested()?.image[0]()
  const previewReady = () => requested()?.ready[0]() ?? false
  const pdfOutlineOpen = () => requested()?.outline[0]() ?? false
  const setPdfOutlineOpen = (open: boolean) => requested()?.outline[1](open)
  const runs = () => requested()?.run[0]() ?? 0
  const setRuns = (count: number) => requested()?.run[1](count)
  // Another one for every start, so that the page begins anew.
  const page = createMemo(() => runs() && requested() ? { path: requested()!.entry.path } : undefined)
  const imagePreview = () => isImagePreview(props.entry?.name ?? '')
  const pdfPreview = () => /\.pdf$/iu.test(props.entry?.name ?? '')
  let openWithButton!: HTMLButtonElement
  let openWithMenu!: HTMLDivElement
  let outlineButton: HTMLButtonElement | undefined
  createEffect(() => [props.root, props.entry?.path] as const, ([root, path]) => {
    if (!path) return
    let disposed = false
    void desktopWorkspace.fileApplications(root, path, (list) => {
      if (!disposed) setApplications(list)
    }).then((icons) => {
      if (!disposed) setApplicationIcons(icons)
    }).catch(() => {
      if (!disposed) setApplications((list) => list ?? { items: [], defaultIcon: null })
    })
    return () => { disposed = true }
  })

  const positionOpenWith = () => {
    const bounds = openWithButton.getBoundingClientRect()
    openWithMenu.style.top = `${bounds.bottom + 6}px`
    openWithMenu.style.right = `${Math.max(8, window.innerWidth - bounds.right)}px`
    openWithMenu.style.maxHeight = `${Math.max(48, window.innerHeight - bounds.bottom - 14)}px`
  }

  const focusMenuItem = () => openWithMenu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()

  const updateOpenWith = () => {
    const visible = openWithMenu.matches(':popover-open')
    setMenuOpen(visible)
    if (visible) focusMenuItem()
  }

  const dismissOpenWith = () => {
    if (openWithMenu.matches(':popover-open')) openWithMenu.hidePopover()
  }

  const openWith = (application?: string) => {
    if (openWithMenu.matches(':popover-open')) {
      openWithMenu.hidePopover()
      openWithButton.focus()
    }
    props.onOpenExternal(application)
  }

  const onMenuKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      openWithMenu.hidePopover()
      openWithButton.focus()
      return
    }
    const entries = Array.from(openWithMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    if (!entries.length) return
    const index = entries.indexOf(document.activeElement as HTMLButtonElement)
    let next: number
    switch (event.key) {
      case 'ArrowDown': next = (index + 1) % entries.length; break
      case 'ArrowUp': next = index <= 0 ? entries.length - 1 : index - 1; break
      case 'Home': next = 0; break
      case 'End': next = entries.length - 1; break
      default: return
    }
    event.preventDefault()
    entries[next]?.focus()
  }

  const defaultApp = () => applications()?.items.find((app) => app.default)
  const alternatives = () => applications()?.items.filter((app) => !app.default) ?? []
  const closePreview = () => {
    if (!pdfOutlineOpen()) {
      props.onClose()
      return
    }
    setPdfOutlineOpen(false)
    outlineButton?.focus()
  }

  return (
    <section class="file-preview" aria-label={t('File preview')}>
      <header class="file-preview-toolbar" data-activate-on-release>
        <FileName name={props.entry?.name ?? ''} edit={props.titleEdit} back={props.back} />
        <div class="file-save-hint" role="status">{props.saveHint}</div>
        <div class="file-preview-actions">
          <Show when={imagePreview()}>
            <div class="file-preview-image-tools" role="group" aria-label={t('Image toolbar')}>
              <Show when={imageState()?.pages}>{(pages) => <span class="file-preview-image-pages">{pages()}</span>}</Show>
              <button type="button" class="file-preview-image-rotate" title={t('Rotate clockwise')} aria-label={t('Rotate clockwise')}
                disabled={!imageState()} onClick={() => setImageCommand({ action: 'rotate' })}>↻</button>
              <button type="button" title={t('Zoom out image')} aria-label={t('Zoom out image')} disabled={!imageState()?.canZoomOut}
                onClick={() => setImageCommand({ action: 'zoom-out' })}>−</button>
              <button type="button" class="file-preview-image-fit" title={t('Fit to window')} aria-label={t('Fit to window, current zoom {0}', imageState()?.label ?? t('Unknown'))}
                disabled={!imageState()} onClick={() => setImageCommand({ action: 'fit' })}>{imageState()?.label ?? t('Fit')}</button>
              <button type="button" title={t('Zoom in image')} aria-label={t('Zoom in image')} disabled={!imageState()?.canZoomIn}
                onClick={() => setImageCommand({ action: 'zoom-in' })}>+</button>
            </div>
          </Show>
          <Show when={props.canRun && /\.(?:x?html|htm)$/iu.test(props.entry?.name ?? '')}>
            <Show when={runs()} fallback={<button type="button" class="file-preview-run" title={t('Runs the page with its scripts, apart from your notes and sign-ins')} onClick={() => setRuns(1)}>
              <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M4 2.6v10.8a.6.6 0 0 0 .92.5l8.400-5.400a.6.6 0 0 0 0-1L4.920 2.100A.6.6 0 0 0 4 2.600Z" /></svg>{t('Run')}</button>}>
              <button type="button" class="file-preview-run" title={t('Run again')} aria-label={t('Run again')} onClick={() => setRuns(runs() + 1)}>
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12.500 8a4.500 4.500 0 1 1-1.300-3.200M12.500 3v2.600H9.900" /></svg></button>
              <button type="button" class="file-preview-run" onClick={() => setRuns(0)}>{t('Stop running')}</button>
            </Show>
          </Show>
          <Show when={pdfPreview()}>
            <button type="button" ref={outlineButton} class="file-preview-outline-toggle" title={t('PDF outline')} aria-label={t('PDF outline')}
              aria-expanded={pdfOutlineOpen() ? 'true' : 'false'} disabled={!previewReady()} onClick={() => setPdfOutlineOpen(!pdfOutlineOpen())}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !pdfOutlineOpen()) return
                event.stopPropagation()
                closePreview()
              }}>
              <span class="sidebar-toggle-symbol" aria-hidden="true" />
            </button>
          </Show>
          <div class="file-open-with" role="group" aria-label={t('Open with')}>
            <button type="button" class="file-open-with-default"
              aria-label={t('Open with {0}', defaultApp()?.name ?? t('Default app'))}
              title={t('Open with {0}', defaultApp()?.name ?? t('Default app'))} onClick={() => openWith()}>
              <AppIcon src={applications()?.defaultIcon} />
            </button>
            <button type="button" class="file-open-with-toggle" ref={openWithButton} aria-label={t('Open with')}
              aria-haspopup="menu" aria-expanded={menuOpen() ? 'true' : 'false'} aria-controls={menuId}
              popovertarget={menuId} onClick={positionOpenWith}>
              <span aria-hidden="true" />
            </button>
          </div>
          <Show when={props.showClose}>
            <button type="button" class="file-preview-close" aria-label={t('Close preview')}
              title={t('Close preview (Esc)')} onClick={props.onClose} />
          </Show>
        </div>
        <div ref={openWithMenu} id={menuId} class="file-open-with-menu" popover="auto" role="menu" aria-label={t('Open with')}
          onToggle={updateOpenWith} onKeyDown={onMenuKey}>
          <button type="button" role="menuitem" aria-label={t('{0}, default', defaultApp()?.name ?? t('System apps'))} onClick={() => openWith()}>
            <AppIcon src={applications()?.defaultIcon} />
            <span class="file-open-with-name">{defaultApp()?.name ?? t('System apps')}</span>
            <span class="file-open-with-check" aria-hidden="true" />
          </button>
          <For each={alternatives()}>{(app) => (
            <button type="button" role="menuitem" onClick={() => openWith(app.path)}>
              <AppIcon src={applicationIcons()[app.path]} />
              <span class="file-open-with-name">{app.name}</span>
            </button>
          )}</For>
          <Show when={!applications()}><span class="file-open-with-loading" role="status">{t('Finding other apps…')}</span></Show>
        </div>
      </header>
      <Show when={page()} keyed>{started => <LocalPage path={started.path} />}</Show>
      <Show when={runs() ? undefined : requested()} keyed>{(frame) => (
          <ViewerFrame root={frame.root} entry={frame.entry} onClose={closePreview} onSaveHint={props.onSaveHint}
            onInteract={dismissOpenWith}
            onSettled={(ready) => {
              frame.ready[1](ready)
              if (!ready) frame.outline[1](false)
            }}
            imageCommand={imageCommand()} onImageState={frame.image[1]} pdfOutlineOpen={frame.outline[0]()} />
      )}</Show>
    </section>
  )
}
