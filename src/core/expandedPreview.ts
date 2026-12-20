import { t } from '../i18n'
import { enableExpandedPreviewZoom } from './expandedPreviewZoom'

/** Lets one preview step through a series, such as the images of a gallery. */
export interface PreviewPager {
  index: number
  count: number
  /** Draws item `index` into the empty content area; may wait for the image to decode. */
  show: (index: number, target: HTMLElement) => Promise<void> | void
  caption?: (index: number) => string
  /** Called after the preview moved to `index`. */
  onIndex?: (index: number) => void
  onCopy?: (index: number) => void
}

export function showExpandedPreview(
  trigger: HTMLElement, kind: 'mermaid' | 'echarts' | 'image' | 'video',
  draw: (target: HTMLElement) => (() => void) | void, onClose: () => void, pager?: PreviewPager,
) {
  const document = trigger.ownerDocument
  const label = { image: t('Image preview'), video: t('Video'), mermaid: t('Mermaid diagram'), echarts: t('ECharts chart') }[kind]
  const dialog = document.createElement('dialog')
  dialog.className = 'rich-preview-dialog'
  dialog.setAttribute('aria-label', label)
  const bar = document.createElement('header')
  bar.className = 'rich-preview-dialog-bar'
  bar.setAttribute('data-tauri-drag-region', '')
  bar.tabIndex = -1
  bar.autofocus = true
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'rich-preview-close'
  close.dataset.activateOnRelease = ''
  close.setAttribute('aria-label', t('Close expanded preview'))
  close.title = t('Close (Esc)')
  close.onclick = () => dialog.close()
  bar.append(close)

  const viewport = document.createElement('div')
  viewport.className = 'rich-preview-dialog-viewport'
  viewport.tabIndex = 0
  viewport.setAttribute('role', 'region')
  viewport.setAttribute('aria-label', t('Expanded preview'))
  const content = document.createElement('div')
  content.className = 'rich-preview-dialog-content'
  content.dataset.kind = kind
  // Size the preview surface before chart initialization measures its canvas.
  if (kind !== 'video') {
    content.dataset.zoomable = ''
    viewport.dataset.navigable = ''
  }
  viewport.append(content)
  dialog.append(bar, viewport)

  let dispose: (() => void) | void
  let navigation: ReturnType<typeof enableExpandedPreviewZoom> | undefined
  const release = () => {
    navigation?.playback?.remove()
    navigation?.toolbar.remove()
    navigation?.destroy()
    navigation = undefined
    const cleanup = dispose
    dispose = undefined
    cleanup?.()
  }
  const destroy = () => {
    release()
    dialog.remove()
  }
  dialog.addEventListener('close', () => {
    if (!dialog.isConnected) return
    destroy()
    if (trigger.isConnected) trigger.focus({ preventScroll: true })
    onClose()
  })
  let pressedBackdrop = false
  dialog.addEventListener('pointerdown', (event) => { pressedBackdrop = event.target === dialog })
  dialog.addEventListener('click', (event) => {
    if (pressedBackdrop && event.target === dialog) dialog.close()
    pressedBackdrop = false
  })

  /** Enables zooming for whatever was just drawn into the content area. */
  const zoomable = () => {
    content.dataset.zoomable = ''
    viewport.dataset.navigable = ''
    const media = content.firstElementChild
    if (media instanceof SVGSVGElement || media instanceof HTMLElement) {
      navigation = enableExpandedPreviewZoom(viewport, content, media)
      if (navigation.playback) {
        navigation.playback.dataset.activateOnRelease = ''
        bar.insertBefore(navigation.playback, close)
      }
      bar.insertBefore(navigation.toolbar, close)
    }
    if (!navigation) {
      delete content.dataset.zoomable
      delete viewport.dataset.navigable
    }
  }
  const failed = (error: unknown) => {
    content.textContent = t('Preview failed · ') + (error instanceof Error ? error.message : String(error))
  }

  const host = trigger.closest('.app') ?? document.body
  host.append(dialog)
  dialog.showModal()
  if (!pager) {
    try {
      dispose = draw(content)
      if (kind !== 'video') zoomable()
    } catch (error) { failed(error) }
    return destroy
  }

  // A series: previous/next buttons and a counter in the bar; ←/→ page unless zoomed in.
  let index = pager.index
  let request = 0
  const status = document.createElement('span')
  status.className = 'rich-preview-pager'
  status.setAttribute('aria-live', 'polite')
  const arrow = (text: string, title: string, delta: number) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'rich-preview-step'
    button.textContent = text
    button.title = title
    button.setAttribute('aria-label', title)
    button.dataset.activateOnRelease = ''
    button.onclick = () => void go(index + delta)
    return button
  }
  const previous = arrow('‹', t('Previous image (←)'), -1)
  const next = arrow('›', t('Next image (→)'), 1)
  // On the right with the zoom controls: the bar's left side stays free for the
  // window buttons and for dragging the window.
  bar.insertBefore(status, close)
  bar.insertBefore(previous, close)
  bar.insertBefore(next, close)
  const describe = () => {
    const caption = pager.caption?.(index)
    status.textContent = `${index + 1} / ${pager.count}` + (caption ? ` · ${caption}` : '')
    previous.disabled = index <= 0
    next.disabled = index >= pager.count - 1
  }
  async function go(target: number) {
    if (target < 0 || target >= pager!.count || !dialog.isConnected) return
    const id = ++request
    index = target
    describe()
    const staging = document.createElement('div')
    try {
      const loading = pager!.show(target, staging)
      if (loading) await loading
    } catch (error) {
      if (id !== request) return
      release()
      content.replaceChildren()
      failed(error)
      return
    }
    if (id !== request || !dialog.isConnected) return
    release()
    content.replaceChildren(...staging.childNodes)
    zoomable()
    pager!.onIndex?.(target)
  }
  dialog.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'c' && pager?.onCopy) {
      event.preventDefault()
      pager.onCopy(index)
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === ' ' && navigation?.playback && !event.shiftKey && !event.isComposing) {
      if (event.target instanceof HTMLButtonElement && event.target !== navigation.playback) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) navigation.playback.click()
      return
    }
    if (navigation?.zoomed()) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    event.stopPropagation()
    void go(index + (event.key === 'ArrowRight' ? 1 : -1))
  }, true)
  void go(index)
  return destroy
}
