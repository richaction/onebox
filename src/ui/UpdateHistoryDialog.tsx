import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { locale, t } from '../i18n'
import { documentUpdates, type UpdateHistory } from '../io/documentUpdates'
import './updateHistory.css'

export default function UpdateHistoryDialog(props: {
  path: string
  name: string
  history: UpdateHistory
  restore: (id: number) => Promise<void>
  close: () => void
}) {
  let dialog!: HTMLDialogElement
  const [id, setId] = createSignal<number>()
  const [preview, setPreview] = createSignal<string>()
  const [issue, setIssue] = createSignal('')
  const [saving, setSaving] = createSignal(false)
  let disposed = false
  onCleanup(() => { disposed = true })
  async function select(value: number) {
    setId(value)
    setIssue('')
    setPreview(undefined)
    try {
      const text = await documentUpdates.preview(props.path, value)
      if (!disposed && id() === value) setPreview(text)
    } catch {
      if (!disposed && id() === value) setIssue(t('Could not load update history.'))
    }
  }
  onSettled(() => {
    dialog.showModal()
    if (props.history.rows.length) void select(props.history.rows[0].id)
  })
  async function restore() {
    const current = id()
    if (saving() || !current || preview() === undefined) return
    setSaving(true)
    try {
      await props.restore(current)
      props.close()
    } catch (error) {
      setIssue(error instanceof Error ? error.message : t('Could not save'))
      setSaving(false)
    }
  }
  return (
    <dialog ref={dialog} class="workspace-trash-dialog update-history" aria-label={t('Update history')}
      onCancel={event => { event.preventDefault(); if (!saving()) props.close() }}>
      <header><strong>{t('Update history')}</strong><span>{props.name}</span></header>
      <Show when={props.history.rows.length} fallback={<p>{t('No saved versions yet.')}</p>}>
        <select aria-label={t('Update history')} disabled={saving()} onChange={e => void select(Number(e.currentTarget.value))}>
          <For each={props.history.rows}>{row => (
            <option value={row.id}>{new Date(row.created).toLocaleString(locale)} · {row.restoring ? t('Before restore') : t('Before update')}</option>
          )}</For>
        </select>
        <pre>{preview()}</pre>
        <p>{t('The current Markdown will be saved to history before restoring.')}</p>
      </Show>
      <Show when={issue()}><p role="alert">{issue()}</p></Show>
      <footer>
        <button type="button" disabled={saving()} onClick={props.close}>{t('Close')}</button>
        <Show when={props.history.rows.length}>
          <button type="button" disabled={saving() || preview() === undefined} onClick={() => void restore()}>{t('Restore this version')}</button>
        </Show>
      </footer>
    </dialog>
  )
}
