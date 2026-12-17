import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { AssetReport, AssetSource, desktopWorkspace, WorkspaceEntry } from '../io/tauri'
import { FileThumbnail } from './WorkspaceSelectionPreview'
import './assetCheck.css'

export interface AssetCheckActions {
  scan: typeof desktopWorkspace.checkAssets
  trash: typeof desktopWorkspace.trashUnused
  source: (source: AssetSource, replace: boolean) => Promise<boolean>
}

const labels = { all: '全部', unused: '未引用', missing: '失效引用', used: '正常引用' }
type Filter = keyof typeof labels
const empty = { all: '当前范围内没有附件', unused: '没有未引用的附件', missing: '没有失效引用', used: '没有被引用的附件' }
const filters = Object.keys(labels) as Filter[]
const nameOf = (path: string) => path.split(/[/\\]/u).at(-1) ?? path
const bytes = (size: number) => {
  const unit = Math.min(3, Math.floor(Math.log(Math.max(1, size)) / Math.log(1024)))
  return `${Number((size / 1024 ** unit).toFixed(1))} ${['B', 'KB', 'MB', 'GB'][unit]}`
}

export default function AssetCheckDialog(props: {
  actions: AssetCheckActions
  folder: string
  owner: (path: string) => string | undefined
  onOpen: (entry: WorkspaceEntry) => void
  onRemoved: (paths: string[]) => void
  onClose: () => void
}) {
  let dialog!: HTMLDialogElement
  let list!: HTMLDivElement
  const [report, setReport] = createSignal<AssetReport>()
  const [choice, setFilter] = createSignal<Filter>()
  const [selected, setSelected] = createSignal(new Set<string>())
  const [confirming, setConfirming] = createSignal(false)
  const [busy, setBusy] = createSignal('')
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [limit, setLimit] = createSignal(80)
  const rows = createMemo(() => Object.entries(report()?.assets ?? {}).flatMap(([path, asset]) => {
    if (props.folder && !path.startsWith(props.folder + (props.folder.startsWith('/') ? '/' : '\\'))) return []
    const entry = { path, name: nameOf(path), directory: false, markdown: false }
    const kind = !asset.version ? 'missing' : asset.sources.length ? 'used' : 'unused'
    return [{ ...asset, entry, kind }]
  }).sort((a, b) => b.size - a.size))
  const unused = createMemo(() => rows().filter(row => row.kind === 'unused'))
  const filter = createMemo(() => choice() ?? (unused().length ? 'unused' : rows().some(row => row.kind === 'missing') ? 'missing' : 'all'))
  const chosen = createMemo(() => unused().filter(row => selected().has(row.entry.path)))
  const total = (items: ReturnType<typeof rows>) => bytes(items.reduce((size, row) => size + row.size, 0))
  const visible = createMemo(() => filter() === 'all' ? rows() : rows().filter(row => row.kind === filter()))
  const displayed = createMemo(() => confirming() ? chosen() : visible())
  const canClean = () => !busy() && report()?.issues.length === 0
  const shortPath = (path: string) => {
    const root = props.owner(path)
    return root ? nameOf(root) + path.slice(root.length) : path
  }
  const reset = () => {
    setSelected(new Set<string>())
    setConfirming(false)
    setLimit(80)
    list.scrollTop = 0
  }
  const scan = async () => {
    setBusy('正在检查工作区中的 Markdown 文档…')
    reset()
    setReport(undefined)
    setReport(await props.actions.scan())
  }
  const run = async (action: () => Promise<void>) => {
    if (busy()) return
    setError('')
    setNotice('')
    try { await action() }
    catch (e) {
      setConfirming(false)
      setError(e instanceof Error ? e.message : String(e))
    } finally { setBusy('') }
  }
  onSettled(() => {
    dialog.showModal()
    void run(scan)
  })
  const clean = () => run(async () => {
    const current = report()
    if (!current || !canClean() || !confirming() || !chosen().length) return
    setBusy('正在复查引用并移到废纸篓…')
    const items = chosen().map(row => ({ path: row.entry.path, version: row.version! }))
    reset()
    setReport(undefined)
    const result = await props.actions.trash(current.roots, items)
    if (result.removed.length) {
      props.onRemoved(result.removed)
      setNotice(`已将 ${result.removed.length} 个附件移到废纸篓`)
    }
    if (result.error) setError(result.error)
    await scan()
  })
  const source = (ref: AssetSource, replace: boolean) => run(async () => {
    setBusy(replace ? '正在重新关联…' : '正在定位原文…')
    if (!await props.actions.source(ref, replace)) return
    if (!replace) return props.onClose()
    setNotice('已更新该文档中的引用')
    await scan()
  })
  const toggle = (path: string) => setSelected(previous => {
    const next = new Set(previous)
    if (!next.delete(path)) next.add(path)
    return next
  })
  const close = () => {
    if (busy()) return
    if (confirming()) setConfirming(false)
    else props.onClose()
  }

  return (
    <dialog class="workspace-trash-dialog asset-check" ref={dialog} aria-label="附件检查"
      onCancel={event => { event.preventDefault(); close() }}>
      <header>
        <strong>附件检查</strong>
        <span title={props.folder}>{props.folder ? shortPath(props.folder) : '整个工作区'}</span>
        <button type="button" autofocus disabled={!!busy()} onClick={close} aria-label="关闭">×</button>
      </header>
      <div class="asset-check-filters" role="group" aria-label="筛选附件">
        <For each={filters}>{kind => (
          <button type="button" disabled={!!busy() || confirming()} aria-pressed={filter() === kind ? 'true' : 'false'}
            onClick={() => { reset(); setFilter(kind) }}>
            {labels[kind]} <b>{String(kind === 'all' ? rows().length : rows().filter(row => row.kind === kind).length)}</b>
          </button>
        )}</For>
      </div>
      <Show when={report()}>{data => (
        <div class="asset-check-summary">
          已检查工作区内的 {data().documents} 篇文档，仅统计标准 Markdown 图片和链接。
          <Show when={data().issues.length}>
            <details class="workspace-move-error"><summary>扫描不完整，已禁用清理（{data().issues.length} 项）</summary>
              <For each={data().issues}>{issue => <div>{issue}</div>}</For>
            </details>
          </Show>
        </div>
      )}</Show>
      <Show when={error()}><div class="workspace-move-error" role="alert">{error()}</div></Show>
      <Show when={notice()}><div class="asset-check-notice" role="status">{notice()}</div></Show>
      <div class="asset-check-list" ref={list}>
        <Show when={!busy()} fallback={<p role="status">{busy()}</p>}>
          <Show when={report() && !visible().length}><p>{empty[filter()]}</p></Show>
          <For each={displayed().slice(0, limit())}>{row => (
            <div class="asset-check-row">
              <Show when={row.kind === 'unused' && !confirming()} fallback={<span />}>
                <input type="checkbox" aria-label={`选择 ${row.entry.name}`} checked={selected().has(row.entry.path)}
                  disabled={!canClean()} onChange={() => toggle(row.entry.path)} />
              </Show>
              <button class="asset-check-file" type="button" title={row.entry.path}
                disabled={row.kind === 'missing' || confirming()}
                onClick={() => { props.onClose(); props.onOpen(row.entry) }}>
                <Show when={row.version} fallback={<span class="selection-preview-thumbnail">?</span>}>
                  <FileThumbnail entry={row.entry} root={props.owner(row.entry.path)} />
                </Show>
                <span><strong>{row.entry.name}</strong><small>{shortPath(row.entry.path)}</small></span>
              </button>
              <span class="asset-check-size" data-kind={row.kind}>
                {row.version ? bytes(row.size) : '文件缺失'}
                <Show when={row.kind === 'unused'}><small>未引用</small></Show>
              </span>
              <Show when={row.sources.length}>
                <details open={row.kind === 'missing'}>
                  <summary>{row.sources.length} 个引用来源</summary>
                  <For each={row.sources}>{ref => (
                    <div>
                      <button type="button" title={ref.document + '\n' + ref.href}
                        onClick={() => void source(ref, false)}>{shortPath(ref.document)}</button>
                      <Show when={!row.version}>
                        <button type="button" title="选择本地文件，更新该文档中相同的链接" onClick={() => void source(ref, true)}>重新关联…</button>
                      </Show>
                    </div>
                  )}</For>
                </details>
              </Show>
            </div>
          )}</For>
          <Show when={displayed().length > limit()}>
            <button type="button" onClick={() => setLimit(n => n + 80)}>显示更多</button>
          </Show>
        </Show>
      </div>
      <footer>
        <Show when={confirming()} fallback={
          <>
            <Show when={unused().length && (filter() === 'all' || filter() === 'unused')}>
              <label><input type="checkbox" aria-label="全选未引用附件" disabled={!canClean()}
                checked={chosen().length === unused().length}
                onChange={event => setSelected(new Set(event.currentTarget.checked ? unused().map(row => row.entry.path) : []))} />
                全选未引用</label>
              <span>{chosen().length ? `已选 ${chosen().length} · ${total(chosen())}` : `共 ${total(unused())}`}</span>
            </Show>
            <button type="button" disabled={!!busy()} onClick={() => void run(scan)}>重新扫描</button>
            <button type="button" class="workspace-confirm workspace-trash-confirm" disabled={!canClean() || !chosen().length}
              onClick={() => { list.scrollTop = 0; setConfirming(true) }}>移到废纸篓…</button>
          </>
        }>
          <span>将这 {chosen().length} 个附件（{total(chosen())}）移到废纸篓？请确认其他应用、HTML、双链和工作区外的文档也未使用它们。</span>
          <button type="button" onClick={() => setConfirming(false)}>取消</button>
          <button type="button" class="workspace-confirm workspace-trash-confirm" onClick={() => void clean()}>确认移到废纸篓</button>
        </Show>
      </footer>
    </dialog>
  )
}
