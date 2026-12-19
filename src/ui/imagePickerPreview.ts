import { t } from '../i18n'
import { nativeMessage } from '../i18n/native'
import { showExpandedPreview } from '../core/expandedPreview'
import { desktopAttachments } from '../io/tauri'

/** Keep a preview file private until discarded or handed off to the insertion job. */
function stageImage(url: string, show: (asset: string) => void, failed: (reason: string) => void) {
  const id = crypto.randomUUID()
  let active = true
  let ready = false
  const discard = () => { void desktopAttachments.discardStaged(id).catch(() => {}) }
  let discarded = false
  async function download() {
    try {
      await desktopAttachments.stageImages(url, id, false, event => {
        if (!active) return
        if (event.type === 'item') {
          ready = true
          show(desktopAttachments.stagedUrl(event.path))
        } else if (event.type === 'failed') failed(nativeMessage(event.error))
      })
    } catch (error) {
      if (active) failed(error instanceof Error ? error.message : String(error))
    } finally {
      // Cancellation may have arrived before the native stage was created.
      if (discarded) discard()
    }
  }
  void download()
  return {
    dispose() {
      if (!active) return
      active = false
      discarded = true
      discard()
    },
    takeReady() {
      if (!active || !ready) return
      active = false
      return id
    },
  }
}

export function imagePickerPreview(alt = t('Preview of image to insert')) {
  const element = document.createElement('div')
  element.className = 'image-picker-preview'
  element.setAttribute('role', 'status')
  let stage: ReturnType<typeof stageImage> | undefined
  let closeExpanded: (() => void) | undefined

  const clear = () => {
    closeExpanded?.()
    closeExpanded = undefined
    stage?.dispose()
    stage = undefined
    element.replaceChildren()
  }
  const unavailable = () => { element.textContent = t('Preview unavailable. You can still try inserting.') }
  const show = (url: string, largeUrl?: string, onError = unavailable) => {
    const trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.title = t('Enlarge preview')
    trigger.setAttribute('aria-label', t('Enlarge image preview'))
    trigger.setAttribute('aria-haspopup', 'dialog')
    const image = document.createElement('img')
    image.alt = alt
    image.onerror = () => { if (element.contains(image)) onError() }
    image.src = url
    trigger.append(image)
    trigger.onclick = () => {
      if (closeExpanded) return
      closeExpanded = showExpandedPreview(trigger, 'image', content => {
        const full = document.createElement('img')
        full.alt = image.alt
        if (image.naturalWidth && image.naturalHeight) {
          full.width = image.naturalWidth
          full.height = image.naturalHeight
          if (largeUrl) {
            // Both resolutions occupy the same fitted frame, including while zoomed.
            full.className = 'image-picker-expanded'
            full.style.setProperty('--preview-media-ratio', String(full.width / full.height))
          }
        }
        full.src = url
        full.draggable = false
        content.append(full)
        if (largeUrl) {
          const large = stageImage(largeUrl, asset => {
            const next = new Image()
            next.src = asset
            void next.decode().then(() => {
              if (full.isConnected) full.src = asset
            }, () => { /* Keep the thumbnail when the larger file cannot be decoded. */ })
          }, () => { /* The staged thumbnail is already visible. */ })
          return () => large.dispose()
        }
      }, () => { closeExpanded = undefined })
    }
    element.replaceChildren(trigger)
  }
  const load = (url: string, largeUrl?: string, failed: (step: 'download' | 'display', reason?: string) => void = unavailable) => {
    element.textContent = t('Loading preview…')
    stage = stageImage(url, asset => show(asset, largeUrl, () => failed('display')), reason => failed('download', reason))
  }
  return { element, clear, show, load, takeReady: () => stage?.takeReady(), unavailable }
}
