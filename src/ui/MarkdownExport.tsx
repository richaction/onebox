import { createSignal, Show } from 'solid-js'
import { save } from '@tauri-apps/plugin-dialog'
import { invoke } from '@tauri-apps/api/core'
import { desktopDir, join } from '@tauri-apps/api/path'
import type { Node } from '@tiptap/pm/model'
import { desktopAttachments } from '../io/tauri'

type Format = 'docx' | 'html' | 'pdf'
export default function MarkdownExport(props: { path: string; snapshot: () => Node | undefined; disabled: boolean; status: (text: string) => void }) {
  let menu!: HTMLDetailsElement
  const [working, setWorking] = createSignal(false)
  let exporting = false
  async function run(format: Format) {
    menu.open = false
    if (props.disabled || exporting) return
    const doc = props.snapshot()
    const source = props.path
    if (!doc || !/\.(md|markdown)$/i.test(source)) return
    exporting = true
    setWorking(true)
    props.status('')
    try {
      const title = source.split(/[\\/]/).pop()!.replace(/\.(md|markdown)$/i, '')
      let defaultPath = source.replace(/\.(md|markdown)$/i, '.' + format)
      if (format === 'html') {
        const desktop = await desktopDir().catch(() => undefined)
        defaultPath = desktop ? await join(desktop, title + '.html') : title + '.html'
      }
      const path = await save({ defaultPath,
        filters: [{ name: format.toUpperCase(), extensions: [format] }] })
      if (!path) return
      if (!path.toLowerCase().endsWith('.' + format)) throw new Error('文件名需要以 .' + format + ' 结尾')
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
      props.status('已导出 ' + path.split(/[\\/]/).pop())
    } catch (error) { props.status('导出失败 · ' + (error instanceof Error ? error.message : String(error))) }
    finally { exporting = false; setWorking(false) }
  }
  return <details class="markdown-export" ref={menu}
    onFocusOut={event => { if (!menu.contains(event.relatedTarget as globalThis.Node)) menu.open = false }}
    onKeyDown={event => { if (event.key === 'Escape') { menu.open = false; menu.querySelector('summary')?.focus() } }}>
    <summary aria-label="导出 Markdown" onClick={event => { if (props.disabled || exporting) event.preventDefault() }}>
      <Show when={working()} fallback="导出">正在导出…</Show>
    </summary>
    <div class="markdown-export-menu">{(['docx','html','pdf'] as const).map(format =>
      <button type="button" disabled={props.disabled || working()}
        onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
        onClick={() => void run(format)}>{format.toUpperCase()}</button>
    )}</div>
  </details>
}
