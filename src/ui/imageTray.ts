import { signInReason, signInSite } from './SiteLogin'
import { nativeMessage } from '../i18n/native'
import { t } from '../i18n'
// The image picking tray: every candidate image downloads into a private staging
// folder and appears as a tile. The user ticks the ones to keep, may reorder them,
// and chooses how to insert them. Unpicked images are discarded by the caller.
import { desktopAttachments, type StageEvent } from '../io/tauri'
import { createDialog, dialogButton } from './dialogKit'

export interface TrayChoice {
  /** Staged image indexes to insert, in the order the user arranged them. */
  picks: number[]
  /** Insert all picks as one grid paragraph instead of one paragraph each. */
  grid: boolean
}

interface Tile {
  index: number
  state: 'loading' | 'ready' | 'failed'
  checked: boolean
  bytes: number
  path?: string
  error?: string
  el: HTMLButtonElement
}

const size = (bytes: number) => bytes === 0 ? '0 KB' : bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'

/** Opens the tray and resolves with the user's choice, or undefined when cancelled. */
export function openImageTray(options: { id: string; text: string; initialIndex: number | null }): Promise<TrayChoice | undefined> {
  return new Promise(resolve => {
    let settled = false
    let total = 0
    let tiles: Tile[] = []
    /** Display order, as staged indexes. */
    let order: number[] = []
    let grid = false
    let dragged: number | undefined
    let previewAt: number | undefined

    const done = (choice?: TrayChoice) => {
      if (settled) return
      settled = true
      tray.close()
      resolve(choice)
    }
    const { dialog: tray, body, footer } = createDialog({
      className: 'image-tray', title: t('Choose images'), description: t('Select images to insert. Unselected images will be discarded.'), onClose: () => done(),
    })

    const tools = document.createElement('div')
    tools.className = 'image-tray-tools'
    const status = document.createElement('span')
    status.className = 'image-tray-status'
    status.setAttribute('role', 'status')
    status.textContent = t('Loading image list…')
    const setAll = (pick: (tile: Tile) => boolean) => { for (const tile of tiles) tile.checked = pick(tile); render() }
    tools.append(
      dialogButton(t('Select all'), () => setAll(() => true)),
      dialogButton(t('Clear'), () => setAll(() => false)),
      dialogButton(t('Invert selection'), () => setAll(tile => !tile.checked)),
      status,
    )
    const list = document.createElement('div')
    list.className = 'image-tray-grid'
    list.setAttribute('role', 'group')
    list.setAttribute('aria-label', t('Candidate images'))
    const preview = document.createElement('div')
    preview.className = 'image-tray-preview'
    preview.hidden = true
    body.append(tools, list, preview)

    const mode = document.createElement('div')
    mode.className = 'image-tray-mode'
    mode.setAttribute('role', 'radiogroup')
    mode.setAttribute('aria-label', t('Insert as'))
    const modeButton = (label: string, value: boolean) => {
      const el = dialogButton(label, () => { grid = value; render() })
      el.setAttribute('role', 'radio')
      return el
    }
    const single = modeButton(t('Individual images'), false)
    const grouped = modeButton(t('Combine into grid'), true)
    mode.append(single, grouped)
    const confirm = dialogButton(t('Insert'), () => {
      const picks = order.filter(index => tiles[index].checked && tiles[index].state === 'ready')
      if (picks.length) done({ picks, grid })
    }, 'primary')
    const spacer = document.createElement('span')
    spacer.className = 'image-tray-spacer'
    footer.append(mode, spacer, dialogButton(t('Cancel'), () => done()), confirm)

    function render() {
      const picked = tiles.filter(tile => tile.checked)
      if (picked.length < 2) grid = false
      const loading = tiles.filter(tile => tile.state === 'loading').length
      const failed = tiles.filter(tile => tile.state === 'failed').length
      if (total) {
        status.textContent = t('Selected ') + picked.length + ' / ' + total + ' · ' + size(picked.reduce((sum, tile) => sum + tile.bytes, 0))
          + (loading ? t(' · ') + loading + t(' downloading') : '') + (failed ? ' · ' + failed + t(' failed') : '')
      }
      confirm.textContent = picked.length ? t('Insert ({0})', picked.length) : t('Insert')
      confirm.disabled = !picked.length || picked.some(tile => tile.state !== 'ready')
      single.setAttribute('aria-checked', String(!grid))
      grouped.setAttribute('aria-checked', String(grid))
      grouped.disabled = picked.length < 2
      for (const tile of tiles) {
        tile.el.dataset.state = tile.state
        tile.el.setAttribute('aria-pressed', String(tile.checked))
      }
    }

    function tileFor(index: number): Tile {
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'image-tray-tile'
      el.draggable = true
      const number = document.createElement('span')
      number.className = 'image-tray-number'
      number.textContent = String(index + 1)
      const check = document.createElement('span')
      check.className = 'image-tray-check'
      check.setAttribute('aria-hidden', 'true')
      el.append(check, number)
      el.setAttribute('aria-label', t('Image {0}', index + 1))
      const tile: Tile = { index, state: 'loading', checked: index === options.initialIndex, bytes: 0, el }
      el.onclick = () => { tile.checked = !tile.checked; render() }
      el.ondblclick = () => { if (tile.state === 'ready') showPreview(index) }
      el.onkeydown = event => {
        if (event.key === ' ' && tile.state === 'ready' && !event.repeat) { event.preventDefault(); showPreview(index) }
      }
      el.ondragstart = event => { dragged = index; event.dataTransfer?.setData('text/plain', String(index)) }
      el.ondragover = event => { if (dragged !== undefined && dragged !== index) event.preventDefault() }
      el.ondrop = event => {
        event.preventDefault()
        if (dragged === undefined || dragged === index) return
        const from = order.indexOf(dragged)
        order.splice(from, 1)
        order.splice(order.indexOf(index) + (from <= order.indexOf(index) ? 1 : 0), 0, dragged)
        dragged = undefined
        list.replaceChildren(...order.map(i => tiles[i].el))
      }
      el.ondragend = () => { dragged = undefined }
      return tile
    }

    function fill(tile: Tile, event: StageEvent) {
      tile.el.querySelector('img, .image-tray-error')?.remove()
      if (event.type === 'item') {
        tile.state = 'ready'
        tile.path = event.path
        tile.bytes = event.bytes
        const img = document.createElement('img')
        img.src = desktopAttachments.stagedUrl(event.path)
        img.alt = ''
        img.decoding = 'async'
        img.draggable = false
        img.onload = () => { tile.el.title = img.naturalWidth + '×' + img.naturalHeight + ' · ' + size(tile.bytes) }
        tile.el.prepend(img)
      } else if (event.type === 'failed') {
        tile.state = 'failed'
        tile.error = nativeMessage(event.error)
        tile.el.title = tile.error
        const retry = document.createElement('span')
        retry.className = 'image-tray-error'
        retry.textContent = t('Download failed · Click to retry')
        tile.el.prepend(retry)
      }
    }

    function onEvent(event: StageEvent) {
      if (settled) return
      if (event.type === 'total') {
        total = event.count
        tiles = Array.from({ length: total }, (_, index) => tileFor(index))
        order = tiles.map(tile => tile.index)
        list.replaceChildren(...tiles.map(tile => tile.el))
        grid = false
      } else {
        const tile = tiles[event.index]
        if (!tile) return
        fill(tile, event)
        if (event.type === 'failed') {
          tile.el.onclick = async () => {
            if (tile.state !== 'failed') { tile.checked = !tile.checked; render(); return }
            tile.state = 'loading'
            render()
            const result = await desktopAttachments.retryStaged(options.id, tile.index)
              .catch((error: unknown): StageEvent => ({ type: 'failed', index: tile.index, error: String(error) }))
            if (settled) return
            fill(tile, result)
            render()
            if (result.type === 'item') tile.el.onclick = () => { tile.checked = !tile.checked; render() }
          }
        }
      }
      render()
    }

    function showPreview(index: number) {
      const tile = tiles[index]
      if (!tile?.path) return
      previewAt = index
      const img = document.createElement('img')
      img.src = desktopAttachments.stagedUrl(tile.path)
      img.alt = t('Image {0}', index + 1)
      const caption = document.createElement('span')
      const shown = order.filter(i => tiles[i].state === 'ready')
      caption.textContent = (shown.indexOf(index) + 1) + ' / ' + shown.length + t(' · ←/→ to navigate, Esc to return')
      preview.replaceChildren(img, caption)
      preview.hidden = false
      preview.onclick = () => hidePreview()
    }
    function hidePreview() {
      const at = previewAt
      previewAt = undefined
      preview.hidden = true
      preview.replaceChildren()
      if (at !== undefined) tiles[at]?.el.focus()
    }
    tray.addEventListener('keydown', event => {
      if (previewAt === undefined) return
      const shown = order.filter(i => tiles[i].state === 'ready')
      const at = shown.indexOf(previewAt)
      if (event.key === 'ArrowRight' && at < shown.length - 1) showPreview(shown[at + 1])
      else if (event.key === 'ArrowLeft' && at > 0) showPreview(shown[at - 1])
      else if (event.key === 'Escape' || event.key === ' ') hidePreview()
      else return
      event.preventDefault()
    })
    tray.oncancel = event => {
      event.preventDefault()
      if (previewAt === undefined) done()
    }
    tray.onclose = () => { tray.remove(); done() }
    document.body.append(tray)
    tray.showModal()
    render()
    desktopAttachments.stageImages(options.text, options.id, true, onEvent).then(count => {
      if (!settled && !count) status.textContent = t('No downloadable images at this URL')
    }, error => {
      const site = signInSite(error)
      if (!settled) status.textContent = site ? signInReason(site) : String(error instanceof Error ? error.message : error)
    })
  })
}
