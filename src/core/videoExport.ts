import { Channel } from '@tauri-apps/api/core'
import { downloadDir, join } from '@tauri-apps/api/path'
import { save } from '@tauri-apps/plugin-dialog'
import { t } from '../i18n'
import { invoke } from '../io/invoke'
import type { VideoActions } from './attachmentLinks'
import './videoExport.css'

type Status = { state: 'active' | 'done' | 'failed' | 'cancelled'; text: string; fraction?: number }

// An export can outlive its card or be visible in both the document and the gallery.
const jobs = new Map<string, ReturnType<typeof exportJob>>()
export const videoExportInProgress = () => [...jobs.values()].some(job => job.busy())

function exportJob(key: string, document: string, href: string) {
  const listeners = new Set<(status?: Status) => void>()
  let status: Status | undefined
  let controller: AbortController | undefined
  function update(next?: Status) {
    status = next
    for (const fn of listeners) fn(status)
    if (!listeners.size && !controller) jobs.delete(key)
  }
  async function start() {
    if (controller) return
    controller = new AbortController()
    const { signal } = controller
    update({ state: 'active', text: t('Exporting…') })
    let result: Status | undefined
    try {
      const filename = decodeURIComponent(href.split(/[?#]/, 1)[0]).split(/[/\\]/).at(-1)!
      const extension = filename.split('.').at(-1)!.toLowerCase()
      const path = await save({
        defaultPath: await join(await downloadDir(), filename),
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
      })
      if (!path || signal.aborted) return
      const id = 'export:' + crypto.randomUUID()
      signal.addEventListener('abort', () => void invoke('cancel_media_import', { id }).catch(() => {}), { once: true })
      const updates = new Channel<number>(fraction => {
        if (controller?.signal !== signal || signal.aborted) return
        const text = fraction >= 1 ? t('Saving video…') : t('Exporting video · {0}%', Math.floor(fraction * 100))
        update({ state: 'active', text, fraction })
      })
      await invoke('export_video', { document, href, path, id, updates, cues: null })
      result = { state: 'done', text: t('Video exported') }
    } catch (error) {
      result = signal.aborted ? { state: 'cancelled', text: t('Cancelled') }
        : { state: 'failed', text: error instanceof Error ? error.message : String(error) }
    } finally {
      controller = undefined
      update(result)
    }
  }
  return {
    start, busy: () => !!controller, cancel: () => controller?.abort(),
    watch(fn: (status?: Status) => void) {
      listeners.add(fn)
      fn(controller ? status : undefined)
      return () => {
        listeners.delete(fn)
        if (!listeners.size && !controller) jobs.delete(key)
      }
    },
  }
}

export function attachVideoExport(card: HTMLElement, media: HTMLVideoElement, path: string, href: string,
  actions?: VideoActions) {
  const doc = card.ownerDocument
  const key = JSON.stringify([path, href])
  const job = jobs.get(key) ?? exportJob(key, path, href)
  jobs.set(key, job)
  const menu = doc.createElement('div')
  menu.className = 'video-preview-menu block-menu'
  const item = doc.createElement('button')
  item.type = 'button'
  item.className = 'block-menu-item'
  item.textContent = t('Export')
  menu.append(item)
  const start = () => {
    if (job.busy()) return
    media.pause()
    void job.start()
  }
  item.onclick = start
  const open = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || event.target.closest('button')) return
    event.preventDefault()
    event.stopPropagation()
    if (job.busy()) return
    card.append(menu)
    const rect = card.getBoundingClientRect()
    menu.style.left = Math.max(0, Math.min(event.clientX - rect.left, rect.width - menu.offsetWidth)) + 'px'
    menu.style.top = Math.max(0, Math.min(event.clientY - rect.top, rect.height - menu.offsetHeight)) + 'px'
    item.focus({ preventScroll: true })
  }
  const outside = (event: Event) => {
    if (menu.parentNode && !event.composedPath().includes(menu)) menu.remove()
  }
  menu.onkeydown = event => {
    if (event.key !== 'Escape' && event.key !== 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    menu.remove()
  }
  if (!actions) {
    card.addEventListener('contextmenu', open, true)
    doc.addEventListener('pointerdown', outside, true)
  }
  const row = doc.createElement('div')
  row.className = 'video-export-status'
  const label = doc.createElement('span')
  label.setAttribute('role', 'status')
  const stop = doc.createElement('button')
  stop.type = 'button'
  const meter = doc.createElement('progress')
  row.append(label, stop, meter)
  let timer: ReturnType<typeof setTimeout> | undefined
  stop.onclick = () => {
    if (!job.busy()) return row.remove()
    stop.disabled = true
    label.textContent = t('Cancelling export…')
    job.cancel()
  }
  const unsubscribe = job.watch(status => {
    if (actions) actions.exportVideo = job.busy() ? undefined : start
    clearTimeout(timer)
    menu.remove()
    if (!status) return row.remove()
    if (!row.parentNode) card.append(row)
    row.dataset.state = status.state
    label.textContent = status.text
    stop.disabled = false
    stop.textContent = job.busy() ? t('Cancel') : t('Close')
    meter.hidden = !job.busy()
    meter.setAttribute('aria-label', status.text)
    if (status.fraction === undefined) meter.removeAttribute('value')
    else meter.value = status.fraction
    if (status.state === 'done' || status.state === 'cancelled') timer = setTimeout(() => row.remove(), 3200)
  })
  return () => {
    unsubscribe()
    if (actions) actions.exportVideo = undefined
    clearTimeout(timer)
    card.removeEventListener('contextmenu', open, true)
    doc.removeEventListener('pointerdown', outside, true)
    row.remove()
    menu.remove()
  }
}
