import { t } from '../i18n'
import { createEffect, createSignal, createUniqueId, Show } from 'solid-js'
import { save } from '@tauri-apps/plugin-dialog'
import { invoke } from '../io/invoke'
import { downloadDir, join } from '@tauri-apps/api/path'
import type { Node } from '@tiptap/pm/model'
import { desktopAttachments } from '../io/tauri'

type Format = 'docx' | 'html' | 'pdf'
export default function MarkdownExport(props: { path: string; snapshot: () => Node | undefined; disabled: boolean; status: (text: string) => void; onWechat: () => void }) {
  const menuId = createUniqueId()
  let root!: HTMLDivElement
  let trigger!: HTMLButtonElement
  const [open, setOpen] = createSignal(false)
  createEffect(() => [props.path, props.disabled] as const, () => { setOpen(false) })
  createEffect(open, visible => {
    if (!visible) return
    const dismissOutside = (event: PointerEvent) => {
      if (!event.composedPath().includes(root)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    return () => document.removeEventListener('pointerdown', dismissOutside, true)
  })
  const [working, setWorking] = createSignal(false)
  let exporting = false
  async function run(format: Format) {
    setOpen(false)
    if (props.disabled || exporting) return
    const doc = props.snapshot()
    const source = props.path
    if (!doc || !/\.(md|markdown)$/i.test(source)) return
    exporting = true
    setWorking(true)
    props.status('')
    try {
      const title = source.split(/[\\/]/).pop()!.replace(/\.(md|markdown)$/i, '')
      const filename = title + '.' + format
      const downloads = await downloadDir().catch(() => undefined)
      const defaultPath = downloads ? await join(downloads, filename) : filename
      const path = await save({ defaultPath,
        filters: [{ name: format.toUpperCase(), extensions: [format] }] })
      if (!path) return
      if (!path.toLowerCase().endsWith('.' + format)) throw new Error(t('Filename must end in .{0}', format))
      const { prepareExport } = await import('../export/document')
      const prepared = await prepareExport(doc, title, href => desktopAttachments.readImage(source, href))
      let data: Uint8Array
      if (format === 'docx') {
        const { exportWord } = await import('../export/word')
        const file = await exportWord(doc, prepared)
        data = new Uint8Array(await file.arrayBuffer())
      } else {
        const { exportHtml } = await import('../export/html')
        data = new TextEncoder().encode(await exportHtml(prepared))
      }
      await invoke('export_markdown', data, { headers: { 'x-onebox-export-path': encodeURIComponent(path) } })
      props.status(t('Exported ') + path.split(/[\\/]/).pop())
    } catch (error) { props.status(t('Export failed · ') + (error instanceof Error ? error.message : String(error))) }
    finally { exporting = false; setWorking(false) }
  }
  return <div class="markdown-export" ref={root} data-activate-on-release
    onFocusOut={event => { if (!root.contains(event.relatedTarget as globalThis.Node)) setOpen(false) }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open()) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.focus({ preventScroll: true })
    }}>
    <button type="button" class="markdown-export-trigger" ref={trigger} aria-label={t('Export Markdown')}
      aria-expanded={open() ? 'true' : 'false'} aria-controls={menuId} disabled={props.disabled || working()}
      onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
      onClick={() => {
        trigger.focus({ preventScroll: true })
        setOpen(visible => !visible)
      }}>
      <Show when={working()} fallback={t('Export')}>{t('Exporting…')}</Show>
    </button>
    <Show when={open()}>
      <div id={menuId} class="markdown-export-menu" role="group" aria-label={t('Export options')}>
        {(['docx','html','pdf'] as const).map(format =>
          <button type="button" disabled={props.disabled || working()}
            onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
            onClick={() => void run(format)}>{format.toUpperCase()}</button>
        )}
        <div role="separator" />
        <button type="button" disabled={props.disabled || working()} onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
          onClick={() => { setOpen(false); props.onWechat() }}>{t('WeChat')}</button>
      </div>
    </Show>
  </div>
}
