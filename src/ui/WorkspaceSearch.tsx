import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { quotePlace } from '../core/noteQuote'
import { excerpt, markTerms, parseNoteQuery, placeOf, questionOf, type NotePlace, type SearchTerm } from '../core/noteSearch'
import { isSealed, plainName } from '../core/sealedNote'
import { locale, t } from '../i18n'
import { vault } from '../io/vault'
import { knowledge, type FoundNote, type FoundPassage, type NoteHit } from '../io/knowledge'
import { askNotes, type AskStage, type NoteAnswer, type NoteSource } from '../io/noteAnswer'
import { needsSearchPlan } from '../io/searchQueries'
import { Rich } from './RichText'
import WorkspaceEntryIcon from './WorkspaceEntryIcon'
import './workspaceSearch.css'

type Row = { ask: string } | { ask?: undefined; note: FoundNote; hit?: NoteHit; first: boolean }
/** A question to the AI, while it works and once it has answered. */
type Asked = { question: string; folder?: string; stage?: AskStage; sent?: FoundPassage[]; answer?: NoteAnswer; error?: string }

const nameOf = (path: string) => path.split(/[/\\]/u).filter(Boolean).at(-1) ?? path

/** The folders between the workspace and the note, starting with the workspace folder's name. */
function folderOf(note: Pick<FoundNote, 'path' | 'root'>) {
  const inside = note.path.slice(note.root.length).split(/[/\\]/u).filter(Boolean).slice(0, -1)
  return [nameOf(note.root), ...inside].join(' / ')
}

const edited = (time: number) => t('Edited {0}', new Date(time).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }))

const AskMark = () => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round">
    <path d="M7 2.2 8.5 6 12.3 7.5 8.5 9 7 12.8 5.5 9 1.7 7.5 5.5 6zM12.6 10.6l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" />
  </svg>
)

function Marked(props: { text: string; terms: SearchTerm[] }) {
  return <For each={markTerms(props.text, props.terms)}>{part => part.hit ? <mark>{part.text}</mark> : part.text}</For>
}

const AskHint = () => <>
  <header><strong>{t('Answers only from your notes')}</strong></header>
  <p class="note-ask-hint">{t('Onebox finds related passages on this Mac, then sends only those to GPT. Every part of the answer links to the original text.')}</p>
</>

/** The notes behind an answer, with how many of their passages GPT reads. */
function SentNotes(props: { sent: FoundPassage[] }) {
  const notes = () => {
    const groups = new Map<string, FoundPassage[]>()
    for (const passage of props.sent) groups.set(passage.path, [...groups.get(passage.path) ?? [], passage])
    return [...groups.values()]
  }
  return <ul class="note-sent"><For each={notes()}>{passages => (
    <li>
      <WorkspaceEntryIcon name={passages[0].name} directory={false} />
      <span><strong>{passages[0].name}</strong><small>{folderOf(passages[0])}</small></span>
      <small>{t('{0} passages', passages.length)}</small>
    </li>
  )}</For></ul>
}

// Reopening continues where the last search stopped, with the text selected for typing over.
let lastInput = ''
let lastAnswer: Asked | undefined

export default function WorkspaceSearch(props: {
  folder?: string
  /** Saves the open note, so that its latest text can be found. */
  prepare: () => Promise<unknown>
  onOpen: (note: Pick<FoundNote, 'path'>, place?: NotePlace) => void
  /** Asks for the password of encrypted notes. */
  unlock?: () => Promise<boolean>
  close: () => void
}) {
  let dialog!: HTMLDialogElement
  let field!: HTMLInputElement
  let list!: HTMLDivElement
  const [folder, setFolder] = createSignal(untrack(() => props.folder))
  const [found, setFound] = createSignal<{ notes: FoundNote[]; terms: SearchTerm[]; question: string }>()
  const [active, setActive] = createSignal(0)
  const [scanning, setScanning] = createSignal(true)
  const [issue, setIssue] = createSignal('')
  const [asked, setAsked] = createSignal<Asked | undefined>(undefined)
  const [source, setSource] = createSignal<NoteSource>()
  const rows = createMemo((): Row[] => {
    const notes = (found()?.notes ?? []).flatMap((note): Row[] => note.hits.length
      ? note.hits.map((hit, index) => ({ note, hit, first: !index })) : [{ note, first: true }])
    const question = found()?.question
    if (!question) return notes
    // Enter answers a question, and opens the best note for a word.
    return needsSearchPlan(question) ? [{ ask: question }, ...notes] : [...notes, { ask: question }]
  })
  const current = () => rows()[active()]
  const currentNote = () => { const row = current(); return row?.ask === undefined ? row : undefined }
  /** The cited passages, numbered in the order the answer uses them. */
  const sources = createMemo(() => [...new Set((asked()?.answer?.paragraphs ?? []).flatMap(paragraph => paragraph.sources))])
  const terms = () => found()?.terms ?? []
  /** There are encrypted notes, of which only the names can be searched now. */
  const [closed, setClosed] = createSignal(false)
  const lookForVault = async () => {
    if (!vault.enabled() || !untrack(() => props.unlock)) return
    const state = await vault.status().catch(() => undefined)
    if (!disposed) setClosed(!!state?.exists && !state.open)
  }
  const unlock = async () => {
    if (!await props.unlock?.() || disposed) return
    setClosed(false)
    field.focus()
    await search(folder())
  }
  let disposed = false
  let latest = 0

  async function search(scope: string | undefined, keep = false) {
    const id = ++latest
    const query = parseNoteQuery(field.value)
    const question = query.terms.length ? questionOf(field.value) : ''
    try {
      const notes = await knowledge.search({ ...query, folder: scope })
      if (disposed || id !== latest) return
      setFound({ notes, terms: query.terms, question })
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

  let asking: AbortController | undefined
  const leaveAnswer = () => {
    asking?.abort()
    lastAnswer = undefined
    setAsked(undefined)
    setSource(undefined)
  }
  async function ask(question: string) {
    asking?.abort()
    const task = asking = new AbortController()
    const scope = { ...parseNoteQuery(field.value), folder: folder() }
    const state: Asked = { question, folder: scope.folder }
    // The whole question is not a search term, and neither are its single words when it is a sentence.
    if (needsSearchPlan(question)) scope.terms = scope.terms.filter(term => term.exact)
    const show = (next: Partial<Asked>) => { if (!disposed && asking === task) setAsked({ ...state, ...next }) }
    setSource(undefined)
    show({ stage: 'terms' })
    try {
      const answer = await askNotes(question, scope, task.signal, (stage, sent) => show({ stage, sent }))
      if (answer === 'signedOut') return show({ error: t('Sign in with ChatGPT in the AI sidebar first') })
      show({ answer })
      if (!disposed && asking === task) lastAnswer = { ...state, answer }
    } catch (error) {
      if (!task.signal.aborted) show({ error: t('Could not answer: {0}', error instanceof Error ? error.message : String(error)) })
    }
  }
  /** Points out in the list where a statement comes from. */
  const showSource = (item: NoteSource) => {
    setSource(item)
    list.querySelector(`[data-source="${sources().indexOf(item)}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }
  const openSource = (chosen: NoteSource) => props.onOpen(chosen.passage, quotePlace(chosen.passage.hit, chosen))

  const typed = () => {
    if (asked()) leaveAnswer()
    lastInput = field.value
    void search(folder())
  }
  const everywhere = () => {
    leaveAnswer()
    setFolder(undefined)
    field.focus()
    void search(undefined)
  }
  const open = (row: Row | undefined) => {
    if (row?.ask) void ask(row.ask)
    else if (row?.ask === undefined && row) props.onOpen(row.note, row.hit && placeOf(row.hit, terms()))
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
    if (lastAnswer && lastAnswer.question === questionOf(lastInput) && lastAnswer.folder === folder()) {
      setAsked(lastAnswer)
    }
    void search(folder())
    void refresh()
    void lookForVault()
    const focused = () => void refresh()
    window.addEventListener('focus', focused)
    return () => window.removeEventListener('focus', focused)
  })
  onCleanup(() => { disposed = true; asking?.abort() })
  createEffect(() => [active(), rows()] as const, ([index]) => {
    list.querySelector(`[data-row="${index}"]`)?.scrollIntoView?.({ block: 'nearest' })
  })

  return (
    <dialog ref={dialog} class="note-search" aria-label={t('Search notes')}
      onCancel={event => { event.preventDefault(); if (asked()) leaveAnswer(); else props.close() }}
      onClick={event => { if (event.target === dialog) props.close() }}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) return
        if (asked()) return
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
          aria-activedescendant={current() && !asked() ? `note-search-${active()}` : undefined}
          aria-label={t('Search notes')} placeholder={t('Search notes, or ask a question')}
          onInput={event => { if (!event.isComposing) typed() }} onCompositionEnd={typed} />
        <span class="note-search-state" role="status">{scanning() ? t('Updating index…') : ''}</span>
      </div>
      {/* The list stays on the left and the answer appears on the right, where previews are. */}
      <div class={['note-search-body', { 'note-search-answering': !!asked() }]}>
        <div class="note-search-results" id="note-search-results" role="listbox" aria-label={t('Search notes')} ref={list}>
          <Show when={!asked()} fallback={<Show when={asked()}>{state => <>
            <div class="note-search-row note-search-row-name note-search-ask note-search-asked"><AskMark /><strong>{state().question}</strong></div>
            <Show when={sources().length}>
              <p class="note-search-label">{t('Quoted in the answer')}</p>
              <For each={sources()}>{(item, index) => (
                <button type="button" class="note-search-row note-source" data-source={index()} aria-pressed={source() === item ? 'true' : 'false'}
                  title={t('Open in {0}', item.passage.name)} onMouseEnter={() => setSource(item)} onMouseLeave={() => setSource(undefined)}
                  onFocus={() => setSource(item)} onBlur={() => setSource(undefined)} onClick={() => openSource(item)}>
                  <i>{index() + 1}</i>
                  <span><strong>{item.passage.name}</strong><small>{item.passage.hit.heading}</small><q>{item.passage.hit.text.slice(item.from, item.to).replace(/\s+/g, ' ')}</q></span>
                </button>
              )}</For>
            </Show>
            <Show when={(state().answer?.sent ?? state().sent)?.length}>
              <p class="note-search-label">{state().answer ? t('Sent to GPT') : t('Reading these notes')}</p>
              <SentNotes sent={state().answer?.sent ?? state().sent ?? []} />
            </Show>
            <Show when={state().answer?.withheld}>{count => <p class="note-search-label">{t('{0} matching notes were not sent, because they are kept from the AI.', count())}</p>}</Show>
          </>}</Show>}>
          <Show when={issue()}><p class="note-search-empty" role="alert">{issue()}</p></Show>
          <Show when={found() && !terms().length && found()!.notes.length}><p class="note-search-label">{t('Recently edited')}</p></Show>
          <For each={rows()}>{(row, index) => row.ask !== undefined ? (
            <div role="option" id={`note-search-${index()}`} data-row={index()} aria-selected={active() === index() ? 'true' : 'false'}
              class="note-search-row note-search-row-name note-search-ask"
              onMouseMove={() => { if (active() !== index()) setActive(index()) }} onClick={() => open(row)}>
              <AskMark /><strong>{t('Ask AI: {0}', row.ask)}</strong><span>{t('Sends matching passages to GPT')}</span>
            </div>
          ) : <>
            <Show when={row.first && row.hit}>
              <button type="button" tabindex={-1} class="note-search-note" title={row.note.path} onClick={() => props.onOpen(row.note)}>
                <WorkspaceEntryIcon name={row.note.name} directory={false} />
                <strong><Marked text={plainName(row.note.name)} terms={terms()} /></strong>
                <Show when={isSealed(row.note.name)}><WorkspaceEntryIcon lock /></Show>
                <span>{folderOf(row.note)}</span>
                <Show when={row.note.matches > row.note.hits.length}><small>{t('{0} matches', row.note.matches)}</small></Show>
              </button>
            </Show>
            <div role="option" id={`note-search-${index()}`} data-row={index()} aria-selected={active() === index() ? 'true' : 'false'}
              class={['note-search-row', { 'note-search-row-name': !row.hit }]}
              onMouseMove={() => { if (active() !== index()) setActive(index()) }} onClick={() => open(row)}>
              <Show when={row.hit} fallback={<>
                <WorkspaceEntryIcon name={row.note.name} directory={false} />
                <strong><Marked text={plainName(row.note.name)} terms={terms()} /></strong>
                <Show when={isSealed(row.note.name)}><WorkspaceEntryIcon lock /></Show>
                <span>{folderOf(row.note)}</span>
              </>}>{hit => <>
                <Show when={hit().heading}><b><Marked text={hit().heading} terms={terms()} /></b></Show>
                <Show when={hit().text}><span><Marked text={excerpt(hit().text, terms())} terms={terms()} /></span></Show>
              </>}</Show>
            </div>
          </>}</For>
          <Show when={closed() && terms().length}>
            <button type="button" class="note-search-row note-search-row-name note-search-unlock" onClick={() => void unlock()}>
              <WorkspaceEntryIcon lock /><strong>{t('Unlock to search the text of encrypted notes')}</strong>
            </button>
          </Show>
          {/* Below the offer to ask, which keeps its place once chosen. A question needs no word matches. */}
          <Show when={found() && !found()!.notes.length && !scanning() && !issue() && !needsSearchPlan(found()!.question)}>
            <p class="note-search-empty">{terms().length ? t('No notes contain this. Try fewer or shorter words.') : t('No notes here yet')}</p>
          </Show>
          </Show>
        </div>
        <section class="note-search-preview" aria-label={asked() ? t('Answer') : t('Preview')}>
          <Show when={asked()} fallback={
            <Show when={currentNote()} fallback={<Show when={current()?.ask}><AskHint /></Show>}>{row => <>
              <header>
                <strong>{plainName(row().note.name)}</strong>
                <span>{row().hit?.trail || folderOf(row().note)}</span>
                <time>{edited(row().note.modified)}</time>
              </header>
              <p><Marked text={row().hit?.text ?? ''} terms={terms()} /></p>
            </>}</Show>
          }>{state => (
            <article class="note-answer" aria-live="polite">
              <Show when={!state().answer && !state().error}>
                <div class="note-answer-wait">
                  <p class="note-answer-stage" role="status">
                    {state().stage === 'reading' ? t('Reading {0} passages…', state().sent?.length)
                      : state().stage === 'again' ? t('Searched again. Reading {0} passages…', state().sent?.length) : t('Finding search words…')}
                    <button type="button" onClick={() => { leaveAnswer(); field.focus() }}>{t('Stop')}</button>
                  </p>
                  <div class="note-answer-lines" aria-hidden="true"><i /><i /><i /></div>
                </div>
              </Show>
              <Show when={state().error}><p role="alert">{state().error}</p></Show>
              <Show when={state().answer}>{answer => <div class="note-answer-text">
                <Show when={!answer().paragraphs.length}><p>{t('Your notes do not answer this.')}</p></Show>
                <For each={answer().paragraphs}>{paragraph => (
                  <p><Rich text={paragraph.text} /><For each={paragraph.sources}>{item => (
                    <button type="button" class="note-answer-ref" aria-pressed={source() === item ? 'true' : 'false'}
                      title={t('Open in {0}', item.passage.name)} aria-label={t('Open in {0}', item.passage.name)}
                      onMouseEnter={() => showSource(item)} onMouseLeave={() => setSource(undefined)}
                      onFocus={() => showSource(item)} onBlur={() => setSource(undefined)} onClick={() => openSource(item)}>{sources().indexOf(item) + 1}</button>
                  )}</For></p>
                )}</For>
                <Show when={answer().missing}><p class="note-answer-aside">{answer().missing}</p></Show>
                <Show when={answer().dropped}><p class="note-answer-aside">{t('{0} statements were hidden because their quotes are not in your notes.', answer().dropped)}</p></Show>
              </div>}</Show>
              <Show when={state().answer || state().error}>
                <button type="button" class="note-answer-back" onClick={() => { leaveAnswer(); field.focus() }}>← {t('Back to search results')}</button>
              </Show>
            </article>
          )}</Show>
        </section>
      </div>
      <footer class="note-search-help">
        <span><kbd>↑</kbd><kbd>↓</kbd> {t('Select')}</span><span><kbd>↵</kbd> {t('Open')}</span>
        <span>{t('Narrow with')} <code>"…"</code> <code>folder:</code> <code>after:2026-12</code> <code>before:</code></span>
      </footer>
    </dialog>
  )
}
