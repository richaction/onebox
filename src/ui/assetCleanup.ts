import { t } from '../i18n'
import { convertFileSrc } from '@tauri-apps/api/core'
import { desktopWorkspace, type UnusedAsset } from '../io/tauri'
import { createDialog, dialogButton, icon } from './dialogKit'
import './assetCleanup.css'

function size(bytes: number) {
  if (bytes < 1000) return bytes + ' B'
  if (bytes < 1e6) return Math.ceil(bytes / 1000) + ' KB'
  return bytes < 1e9 ? (bytes / 1e6).toFixed(1) + ' MB' : (bytes / 1e9).toFixed(2) + ' GB'
}

export function openAssetCleanup(root: string, folder: string, save: () => Promise<boolean>) {
  const file = (item: UnusedAsset) => folder + (folder.startsWith('/') ? '/' : '\\') + item.name
  return new Promise<string[]>(resolve => {
    let moving = false
    const close = (removed: UnusedAsset[] = []) => {
      if (moving) return
      dialog.close()
      dialog.remove()
      resolve(removed.map(file))
    }
    const { dialog, body, footer } = createDialog({
      className: 'asset-cleanup',
      title: t('Clean up unused attachments'),
      description: t('These Onebox attachments have no references in any open workspace. Check whether you use them elsewhere.'),
      onClose: () => close(),
    })
    const location = document.createElement('div')
    location.className = 'asset-location'
    location.textContent = folder.slice(root.replace(/[/\\]$/, '').lastIndexOf(folder.startsWith('/') ? '/' : '\\') + 1)
    location.title = folder
    const status = document.createElement('div')
    status.setAttribute('role', 'status')
    const cancel = dialogButton(t('Cancel'), () => close())
    cancel.autofocus = true
    dialog.oncancel = event => { event.preventDefault(); close() }

    function failed(error: unknown) {
      moving = false
      status.textContent = error instanceof Error ? error.message : String(error)
      body.replaceChildren(location, status)
      footer.replaceChildren(cancel, dialogButton(t('Rescan'), scan))
      cancel.disabled = false
    }

    async function scan() {
      status.textContent = t('Checking references across all open workspaces…')
      body.replaceChildren(location, status)
      footer.replaceChildren(cancel)
      try {
        const items = await desktopWorkspace.unusedAssets(folder)
        if (!dialog.open) return
        if (!items.length) {
          status.textContent = t('No attachments to clean up.')
          footer.replaceChildren(dialogButton(t('Done'), () => close()))
          return
        }
        show(items)
      } catch (error) {
        if (dialog.open) failed(error)
      }
    }

    function show(items: UnusedAsset[]) {
      const list = document.createElement('div')
      list.className = 'asset-list'
      const all = document.createElement('input')
      all.type = 'checkbox'
      const heading = document.createElement('label')
      heading.append(all, t('Select all'), status)
      const rows = items.map(item => {
        const row = document.createElement('label')
        const checkbox = document.createElement('input')
        checkbox.type = 'checkbox'
        const badge = document.createElement('span')
        badge.className = 'asset-thumb'
        const title = document.createElement('span')
        title.textContent = item.name
        const bytes = document.createElement('span')
        bytes.textContent = size(item.bytes)
        row.append(checkbox, badge, title, bytes)
        list.append(row)
        if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(item.name)) {
          badge.append(icon('image'))
          void desktopWorkspace.preparePreview(root, file(item)).then(path => {
            if (!row.isConnected) return
            const img = new Image()
            img.alt = ''
            img.loading = 'lazy'
            img.src = convertFileSrc(path)
            img.onerror = () => badge.replaceChildren(icon('image'))
            badge.replaceChildren(img)
          }).catch(() => {})
        } else {
          badge.append(icon(/\.(mov|mp4|webm|m4v)$/i.test(item.name) ? 'film' : 'link'))
        }
        checkbox.onchange = update
        return { item, checkbox }
      })
      const picked = () => rows.filter(row => row.checkbox.checked).map(row => row.item)
      const confirm = dialogButton(t('Move to Trash'), async () => {
        const selected = picked()
        if (!selected.length || moving) return
        moving = true
        cancel.disabled = confirm.disabled = all.disabled = true
        for (const row of rows) row.checkbox.disabled = true
        status.textContent = t('Rechecking references…')
        try {
          if (!await save()) throw new Error(t('Cleanup stopped because the current document could not be saved.'))
          const removed = await desktopWorkspace.unusedAssets(folder, selected)
          moving = false
          close(removed)
        } catch (error) {
          failed(error)
        }
      }, 'primary')
      function update() {
        const selected = picked()
        all.checked = selected.length === items.length
        all.indeterminate = !!selected.length && !all.checked
        confirm.disabled = !selected.length
        const summary = selected.length ? selected : items
        status.textContent = t(selected.length ? '{0} selected' : '{0} total', summary.length) + ' · ' +
          size(summary.reduce((sum, item) => sum + item.bytes, 0))
      }
      all.onchange = () => {
        for (const row of rows) row.checkbox.checked = all.checked
        update()
      }
      update()
      body.replaceChildren(location, heading, list)
      footer.replaceChildren(cancel, confirm)
    }

    document.body.append(dialog)
    dialog.showModal()
    void scan()
  })
}
