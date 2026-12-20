import { nativeMessage } from '../i18n/native'
import { t } from '../i18n'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { AssetReport, AssetSource, desktopWorkspace, WorkspaceEntry } from '../io/tauri'
import { FileThumbnail } from './WorkspaceSelectionPreview'
import './assetCheck.css'

export interface AssetCheckActions {
  scan: typeof desktopWorkspace.checkAssets
  trash: typeof desktopWorkspace.trashUnused
  source: (source: AssetSource, replace: boolean) => Promise<boolean>
}

const labels = { all: t('All'), unused: t('Unused'), missing: t('Broken links'), used: t('Referenced') }
type Filter = keyof typeof labels
const empty = { all: t('No assets in this scope'), unused: t('No unused assets'), missing: t('No broken links'), used: t('No referenced assets') }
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
    // Check references across roots, but list and clean only the selected root's assets.
    if (props.owner(path) !== props.folder) return []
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
    setBusy(t('Checking Markdown documents in the workspace…'))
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
    setBusy(t('Rechecking references and moving to Trash…'))
    const items = chosen().map(row => ({ path: row.entry.path, version: row.version! }))
    reset()
    setReport(undefined)
    const result = await props.actions.trash(current.roots, items)
    if (result.removed.length) {
      props.onRemoved(result.removed)
      setNotice(t('Moved {0} items to Trash', result.removed.length))
    }
    if (result.error) setError(nativeMessage(result.error))
    await scan()
  })
  const source = (ref: AssetSource, replace: boolean) => run(async () => {
    setBusy(replace ? t('Relinking…') : t('Locating source…'))
    if (!await props.actions.source(ref, replace)) return
    if (!replace) return props.onClose()
    setNotice(t('Updated references in this document'))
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
    <dialog class="workspace-trash-dialog asset-check" ref={dialog} aria-label={t('Asset check')}
      onCancel={event => { event.preventDefault(); close() }}>
      <header>
        <strong>{t('Asset check')}</strong>
        <span title={props.folder}>{shortPath(props.folder)}</span>
        <button type="button" autofocus disabled={!!busy()} onClick={close} aria-label={t('Close')}>×</button>
      </header>
      <div class="asset-check-filters" role="group" aria-label={t('Filter assets')}>
        <For each={filters}>{kind => (
          <button type="button" disabled={!!busy() || confirming()} aria-pressed={filter() === kind ? 'true' : 'false'}
            onClick={() => { reset(); setFilter(kind) }}>
            {labels[kind]} <b>{String(kind === 'all' ? rows().length : rows().filter(row => row.kind === kind).length)}</b>
          </button>
        )}</For>
      </div>
      <Show when={report()}>{data => (
        <div class="asset-check-summary">
          {t('Checked {0} documents across all workspace folders for standard Markdown images and links.', data().documents)}
          <Show when={data().issues.length}>
            <details class="workspace-move-error"><summary>{t('Incomplete scan. Cleanup disabled ({0} issues)', data().issues.length)}</summary>
              <For each={data().issues}>{issue => <div>{nativeMessage(issue)}</div>}</For>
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
                <input type="checkbox" aria-label={t('Select {0}', row.entry.name)} checked={selected().has(row.entry.path)}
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
                {row.version ? bytes(row.size) : t('Missing file')}
                <Show when={row.kind === 'unused'}><small>{t('Unused')}</small></Show>
              </span>
              <Show when={row.sources.length}>
                <details open={row.kind === 'missing'}>
                  <summary>{t('Sources: {0}', row.sources.length)}</summary>
                  <For each={row.sources}>{ref => (
                    <div>
                      <button type="button" title={ref.document + '\n' + ref.href}
                        onClick={() => void source(ref, false)}>{shortPath(ref.document)}</button>
                      <Show when={!row.version}>
                        <button type="button" title={t('Choose a local file to update matching links in this document')} onClick={() => void source(ref, true)}>{t('Relink…')}</button>
                      </Show>
                    </div>
                  )}</For>
                </details>
              </Show>
            </div>
          )}</For>
          <Show when={displayed().length > limit()}>
            <button type="button" onClick={() => setLimit(n => n + 80)}>{t('Show more')}</button>
          </Show>
        </Show>
      </div>
      <footer>
        <Show when={confirming()} fallback={
          <>
            <Show when={unused().length && (filter() === 'all' || filter() === 'unused')}>
              <label><input type="checkbox" aria-label={t('Select all unused assets')} disabled={!canClean()}
                checked={chosen().length === unused().length}
                onChange={event => setSelected(new Set(event.currentTarget.checked ? unused().map(row => row.entry.path) : []))} />
                {t('Select all unused')}</label>
              <span>{chosen().length ? t('Selected {0} · {1}', chosen().length, total(chosen())) : t('Total {0}', total(unused()))}</span>
            </Show>
            <button type="button" disabled={!!busy()} onClick={() => void run(scan)}>{t('Rescan')}</button>
            <button type="button" class="workspace-confirm workspace-trash-confirm" disabled={!canClean() || !chosen().length}
              onClick={() => { list.scrollTop = 0; setConfirming(true) }}>{t('Move to Trash…')}</button>
          </>
        }>
          <span>{t('Move {0} items ({1}) to Trash? Check that other apps, HTML, wiki links and documents outside the workspace do not use them.', chosen().length, total(chosen()))}</span>
          <button type="button" onClick={() => setConfirming(false)}>{t('Cancel')}</button>
          <button type="button" class="workspace-confirm workspace-trash-confirm" onClick={() => void clean()}>{t('Confirm move to Trash')}</button>
        </Show>
      </footer>
    </dialog>
  )
}
