import type { Editor } from '@tiptap/core'
import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { findInDocument, findResults } from '../core/documentFind'
import { t } from '../i18n'

export default function DocumentFind(props: {
  editor: Editor
  /** Opened from a search over all notes: what to look for, and from where. */
  start?: { query: string; from: number }
  close: () => void
}) {
  let field!: HTMLInputElement
  // Closing the app tears the editor down while it still reports transactions.
  const [count, setCount] = createSignal('', { ownedWrite: true })
  const { editor, start } = untrack(() => ({ editor: props.editor, start: props.start }))
  const refresh = () => {
    const { hits, index, query } = findResults(editor.view)
    setCount(query ? (hits.length ? (index + 1) + ' / ' + hits.length : t('No matches')) : '')
  }
  const search = (step = 0) => findInDocument(editor.view, field.value, step)
  onSettled(() => {
    editor.on('transaction', refresh)
    field.focus()
    if (start) {
      field.value = start.query
      findInDocument(editor.view, start.query, 0, start.from)
    }
  })
  onCleanup(() => {
    editor.off('transaction', refresh)
    if (!editor.isDestroyed && findResults(editor.view).query) findInDocument(editor.view, '')
  })
  const close = () => { props.close(); editor.view.focus() }
  return <div class="md-find" role="search" aria-label={t('Find in document')} onKeyDown={event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.preventDefault(); close() }
    if (event.key === 'Enter' && event.target === field) { event.preventDefault(); search(event.shiftKey ? -1 : 1) }
  }}>
    <input ref={field} type="text" aria-label={t('Find in document')} placeholder={t('Find in document')}
      spellcheck={false} onInput={event => { if (!event.isComposing) search() }} onCompositionEnd={() => search()} />
    <span role="status">{count()}</span>
    <button type="button" aria-label={t('Previous match')} title={t('Previous match')} onClick={() => search(-1)}>↑</button>
    <button type="button" aria-label={t('Next match')} title={t('Next match')} onClick={() => search(1)}>↓</button>
    <button type="button" aria-label={t('Close')} title={t('Close')} onClick={close}>×</button>
  </div>
}
