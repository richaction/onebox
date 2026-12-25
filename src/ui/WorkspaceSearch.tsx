import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { excerpt, markTerms, parseNoteQuery, placeOf, type NotePlace, type SearchTerm } from '../core/noteSearch'
import { locale, t } from '../i18n'
import { knowledge, type FoundNote, type NoteHit } from '../io/knowledge'
import WorkspaceEntryIcon from './WorkspaceEntryIcon'
import './workspaceSearch.css'

interface Row { note: FoundNote; hit?: NoteHit; first: boolean }

const nameOf = (path: string) => path.split(/[/\\]/u).filter(Boolean).at(-1) ?? path

/** The folders between the workspace and the note, starting with the workspace folder's name. */
function folderOf(note: FoundNote) {
  const inside = note.path.slice(note.root.length).split(/[/\\]/u).filter(Boolean).slice(0, -1)
  return [nameOf(note.root), ...inside].join(' / ')
}

function Marked(props: { text: string; terms: SearchTerm[] }) {
  return <For each={markTerms(props.text, props.terms)}>{part => part.hit ? <mark>{part.text}</mark> : part.text}</For>
}

// Reopening continues where the last search stopped, with the text selected for typing over.
let lastInput = ''

export default function WorkspaceSearch(props: {
  folder?: string
  /** Saves the open note, so that its latest text can be found. */
  prepare: () => Promise<unknown>
  onOpen: (note: FoundNote, place?: NotePlace) => void
  close: () => void
}) {
  let dialog!: HTMLDialogElement
  let field!: HTMLInputElement
  let list!: HTMLDivElement
  const [folder, setFolder] = createSignal(untrack(() => props.folder))
  const [found, setFound] = createSignal<{ notes: FoundNote[]; terms: SearchTerm[] }>()
  const [active, setActive] = createSignal(0)
  const [scanning, setScanning] = createSignal(true)
  const [issue, setIssue] = createSignal('')
  const rows = createMemo(() => (found()?.notes ?? []).flatMap((note): Row[] => note.hits.length
    ? note.hits.map((hit, index) => ({ note, hit, first: !index })) : [{ note, first: true }]))
  const current = () => rows()[active()]
  const terms = () => found()?.terms ?? []
  let disposed = false
  let latest = 0

  async function search(scope: string | undefined, keep = false) {
    const id = ++latest
    const query = parseNoteQuery(field.value)
    try {
      const notes = await knowledge.search({ ...query, folder: scope })
      if (disposed || id !== latest) return
      setFound({ notes, terms: query.terms })
      if (!keep) setActive(0)
      setIssue('')
    } catch (error) {
      if (!disposed && id === latest) setIssue(t('Search failed: {0}', String(error)))
    }
  }

  let scans = 0
  async function refresh() {
    const id = ++scans
    setScanning(true)
    try {
      await props.prepare()
      if (await knowledge.scan() && !disposed) await search(folder(), true)
    } catch (error) {
      if (!disposed) setIssue(t('Could not read all notes: {0}', String(error)))
    } finally {
      if (!disposed && id === scans) setScanning(false)
    }
  }

  const typed = () => {
    lastInput = field.value
    void search(folder())
  }
  const everywhere = () => {
    setFolder(undefined)
    field.focus()
    void search(undefined)
  }
  const open = (row: Row | undefined) => {
    if (row) props.onOpen(row.note, row.hit && placeOf(row.hit, terms()))
  }
  const move = (step: number) => {
    const count = rows().length
    if (count) setActive(index => (index + step + count) % count)
  }

  onSettled(() => {
    dialog.showModal()
    field.value = lastInput
    field.focus()
    field.select()
    void search(folder())
    void refresh()
    const focused = () => void refresh()
    window.addEventListener('focus', focused)
    return () => window.removeEventListener('focus', focused)
  })
  onCleanup(() => { disposed = true })
  createEffect(() => [active(), rows()] as const, ([index]) => {
    list.querySelector(`[data-row="${index}"]`)?.scrollIntoView?.({ block: 'nearest' })
  })

  return (
    <dialog ref={dialog} class="note-search" aria-label={t('Search notes')}
      onCancel={event => { event.preventDefault(); props.close() }}
      onClick={event => { if (event.target === dialog) props.close() }}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          move(event.key === 'ArrowDown' ? 1 : -1)
        } else if (event.key === 'Enter' && event.target === field) {
          event.preventDefault()
          open(current())
        } else if (event.key === 'Backspace' && event.target === field && !field.value && folder()) everywhere()
      }}>
      <div class="note-search-bar">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
        </svg>
        <Show when={folder()}>{scope => (
          <button type="button" class="note-search-scope" title={t('Search the whole workspace')} onClick={everywhere}>
            {nameOf(scope())} <span aria-hidden="true">×</span>
          </button>
        )}</Show>
        <input ref={field} type="text" role="combobox" aria-expanded="true" aria-controls="note-search-results" spellcheck={false} autocomplete="off"
          aria-activedescendant={current() ? `note-search-${active()}` : undefined}
          aria-label={t('Search notes')} placeholder={t('Search names, headings and text')}
          onInput={event => { if (!event.isComposing) typed() }} onCompositionEnd={typed} />
        <span class="note-search-state" role="status">{scanning() ? t('Updating index…') : ''}</span>
      </div>
      <div class="note-search-body">
        <div class="note-search-results" id="note-search-results" role="listbox" aria-label={t('Search notes')} ref={list}>
          <Show when={issue()}><p class="note-search-empty" role="alert">{issue()}</p></Show>
          <Show when={found() && !terms().length && rows().length}><p class="note-search-label">{t('Recently edited')}</p></Show>
          <Show when={found() && !rows().length && !scanning() && !issue()}>
            <p class="note-search-empty">{terms().length ? t('No notes contain this. Try fewer or shorter words.') : t('No notes here yet')}</p>
          </Show>
          <For each={rows()}>{(row, index) => <>
            <Show when={row.first && row.hit}>
              <button type="button" tabindex={-1} class="note-search-note" title={row.note.path} onClick={() => props.onOpen(row.note)}>
                <WorkspaceEntryIcon name={row.note.name} directory={false} />
                <strong><Marked text={row.note.name} terms={terms()} /></strong>
                <span>{folderOf(row.note)}</span>
                <Show when={row.note.matches > row.note.hits.length}><small>{t('{0} matches', row.note.matches)}</small></Show>
              </button>
            </Show>
            <div role="option" id={`note-search-${index()}`} data-row={index()} aria-selected={active() === index() ? 'true' : 'false'}
              class={['note-search-row', { 'note-search-row-name': !row.hit }]}
              onMouseMove={() => { if (active() !== index()) setActive(index()) }} onClick={() => open(row)}>
              <Show when={row.hit} fallback={<>
                <WorkspaceEntryIcon name={row.note.name} directory={false} />
                <strong><Marked text={row.note.name} terms={terms()} /></strong>
                <span>{folderOf(row.note)}</span>
              </>}>{hit => <>
                <Show when={hit().heading}><b><Marked text={hit().heading} terms={terms()} /></b></Show>
                <Show when={hit().text}><span><Marked text={excerpt(hit().text, terms())} terms={terms()} /></span></Show>
              </>}</Show>
            </div>
          </>}</For>
        </div>
        <Show when={current()}>{row => (
          <section class="note-search-preview" aria-label={t('Preview')}>
            <header>
              <strong>{row().note.name}</strong>
              <span>{row().hit?.trail || folderOf(row().note)}</span>
              <time>{t('Edited {0}', new Date(row().note.modified).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }))}</time>
            </header>
            <p><Marked text={row().hit?.text ?? ''} terms={terms()} /></p>
          </section>
        )}</Show>
      </div>
      <footer class="note-search-help">
        <span><kbd>↑</kbd><kbd>↓</kbd> {t('Select')}</span><span><kbd>↵</kbd> {t('Open')}</span>
        <span>{t('Narrow with')} <code>"…"</code> <code>folder:</code> <code>after:2026-12</code> <code>before:</code></span>
      </footer>
    </dialog>
  )
}
