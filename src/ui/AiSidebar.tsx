import { t } from '../i18n'
import type { Editor } from '@tiptap/core'
import { NodeSelection, type Transaction } from '@tiptap/pm/state'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, createStore, markRaw, untrack } from 'solid-js'
import { aiAnswerHtml, decodeAiAnswer, partialAiAnswer, partialAiRevision, continueAiAnswer, keepAiAnswer, type AiKept } from '../core/aiAnswer'
import { resolveSavedReasoningEffort, saveFast, savedFast, serviceTier } from '../core/aiReasoning'
import {
  aiCaretPlaced, applyAiRevision, captureAiInsertion, captureAiReference, clearAiAnchors, clearAiRevisionPreview,
  hasAiRevisionPreview, jumpToAiReference, keepAiSelection, selectedAiText, showAiDifferences, showAiRevisionPreview, undoAiRevision,
  aiDocumentPassage, captureAiDocument, leaveAiPlaces, releaseAiDocument, returnAiPlaces, showAiStream, showAiWork, readAiPlaces,
  type AiDocument, type AiPlaces, type AiReference, type AiRevision, type AiRevisionMethod, type AiUndo,
} from '../core/aiDocument'
import { aiFailure } from '../io/aiSession'
import { addStep, ai, type AiAccount, type AiEvent, type AiStep, type AiModel, type AiUsage } from '../io/ai'
import AiComposerControls from './AiComposerControls'
import AiProcess from './AiProcess'
import AiComposerMenu, { type ComposerMenu } from './AiComposerMenu'
import { aiUnfinished } from '../io/aiUnfinished'
import AiConversationMenu from './AiConversationMenu'
import PanelDivider from './PanelDivider'
import type { UpdateCheck } from './documentUpdateActions'
import './aiSidebar.css'

type Request = { text: string; references: readonly AiReference[]; insertion: number
  /** Goes along when nothing in the document is referenced. */
  document?: AiDocument }
type Message = {
  role: 'user' | 'assistant'
  text: string
  request: Request
  status?: 'working' | 'done' | 'stopped' | 'failed'
  steps?: AiStep[]
  started?: number
  ended?: number
  revision?: AiRevision
  /** The blocks of the document that the revision is about. */
  target?: AiReference
  undo?: AiUndo
  change?: 'applied' | 'dismissed' | 'undone'
  error?: string
  reviewing?: boolean
  /** Finished while another document was open. It is written when this one opens again. */
  unwritten?: AiPlaces
  previewHidden?: boolean
  /** What was written of an answer that did not get finished. */
  kept?: AiKept
  /** The check for updates that this message is about. */
  check?: number
}
type Conversation = { id: number; messages: Message[]; draft: string; references: AiReference[]; updatedAt?: number }
export type AiConversationHistory = { active: number; next: number; conversations: Conversation[]
  /** Where the answers are in the document, for when it is opened again. */
  places?: AiPlaces
  /** The last check for updates that was taken up. */
  check?: number }
type Job = {
  index: number
  editor: Editor
  thread?: string
  turn?: string
  stopping?: boolean
  items: Map<string, string>
  final?: string
  latest?: string
  /** The passage the text being written is about, or null when it cannot be found. */
  target?: AiReference | null
  /** The answer takes the place of that passage. */
  rewrites?: boolean
  drawn?: number
  noted?: number
  /** Sends a further request with the same model and settings. */
  start?: (input: string) => Promise<string>
  /** What was written before the connection broke. The turn being written goes on from there. */
  kept?: AiKept
  /** Waits for Codex to give up its own attempt, which would write everything again. */
  resuming?: boolean
  resumed?: number
}

const RESUME = `The connection broke while you were writing your last answer. Nobody cancelled it, and this is not a new request. "written" holds the part of revision.text that has arrived and is kept. Return the same answer, blocks, placement and reference as before, and put in revision.text ONLY what comes after the end of "written", starting exactly where it stops, in the same language, structure, numbering and style. Never repeat, summarize or rewrite any of it. Do not search or open pages again unless a fact you still need is missing. If nothing is missing, return an empty text.`

const CONTINUE = `Your last answer to the request below was cut off. "written" holds the part of revision.text that is kept. Put in revision.text ONLY what comes after the end of "written", starting exactly where it stops, in the same language, structure, numbering and style, until the request is fulfilled. Never repeat, summarize or rewrite any of it. Search or open pages again only for facts you still need. If nothing is missing, return an empty text.`
/** So soon after an interruption the reader still waits for the answer. Later it is offered. */
const stillWaiting = 5 * 60000

/** The answer so far, with what an earlier connection delivered. Only joined when it is needed. */
const written = ({ kept, latest = '' }: Job) => kept ? continueAiAnswer(kept, latest) : latest

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
/** The beginning of a passage without its Markdown signs. */
const excerpt = (text: string) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gmu, '')
  .replace(/\*\*|__|~~|`/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 70)
const NEW_CONVERSATION_READY = t('You can start a new conversation.')

export default function AiSidebar(props: {
  /** False for a document in the background that the AI still works for. */
  active?: boolean
  onWorking?: (working: boolean, stop?: () => void) => void
  open: boolean
  loading: boolean
  title: string
  /** Where the document is. Unfinished answers are kept under it. */
  path?: string
  /** An answer from before the window was reloaded or closed is back. */
  onResumed?: () => void
  history: AiConversationHistory
  editor: () => Editor | undefined
  quote: AiReference | null | undefined
  pickReference: () => Promise<AiReference | undefined>
  /** A check for updates of this document, begun from its menu. */
  check?: UpdateCheck
  onStopCheck?: () => void
  onClose: () => void
  onQuoteConsumed: () => void
  /** Dragging the divider: started (true) or ended (false). */
  onResizing?: (resizing: boolean) => void
  /** CSS pixels the divider drag has widened the sidebar by since it started. */
  onResizeBy?: (delta: number) => void
}) {
  const initial = props.history.conversations.find(({ id }) => id === props.history.active)
  const [conversationId, setConversationId] = createSignal(props.history.active)
  const [conversationUpdatedAt, setConversationUpdatedAt] = createSignal(initial?.updatedAt)
  const [conversations, setConversations] = createSignal(props.history.conversations)
  const [account, setAccount] = createSignal<AiAccount | null>()
  const [usage, setUsage] = createSignal<AiUsage>()
  const [models, setModels] = createSignal<AiModel[]>([])
  const [preferredModel, setPreferredModel] = createSignal(localStorage.getItem('onebox.ai.model'))
  const selectedModel = createMemo(() => models().find((model) => model.model === preferredModel())
    ?? models().find((model) => model.isDefault) ?? models()[0])
  const [efforts, setEfforts] = createStore<Record<string, string | undefined>>({})
  const selectedEffort = createMemo(() => {
    const model = selectedModel()
    return model && resolveSavedReasoningEffort(model, efforts[model.model])
  })
  const [fast, setFast] = createSignal(savedFast())
  const [menu, setMenu] = createSignal<ComposerMenu | 'conversations'>()
  const [accountError, setAccountError] = createSignal('')
  const [modelError, setModelError] = createSignal('')
  const [usageError, setUsageError] = createSignal('')
  const [loadingAccount, setLoadingAccount] = createSignal(false)
  const [loadingModels, setLoadingModels] = createSignal(false)
  const [loadingUsage, setLoadingUsage] = createSignal(false)
  const [login, setLogin] = createSignal<string>()
  const [signingIn, setSigningIn] = createSignal(false)
  const [draft, setDraft] = createSignal(initial?.draft ?? '')
  const [references, setReferences] = createSignal<AiReference[]>(initial?.references ?? [])
  // The selection in the document while the sidebar is open. It is attached for as long as it is selected.
  const [followed, setFollowed] = createSignal<AiReference>()
  // A selection the reader took off again, by its position.
  let skipped: string | undefined
  // Quoted from the menu. The next selection replaces it.
  let sent: AiReference | undefined
  const attached = createMemo(() => {
    const live = followed()
    return live && !references().some(({ text }) => text === live.text) ? [...references(), live] : references()
  })
  const [sourcePreview, setSourcePreview] = createSignal<AiReference>()
  const previewOwner = Symbol('sidebar-ai-preview')
  const [activePreview, setActivePreview] = createSignal<{ index: number; method: AiRevisionMethod; editor: Editor }>()
  /** The message whose changes are drawn in the document. */
  const [comparing, setComparing] = createSignal<{ index: number; editor: Editor }>()
  const [notice, setNotice] = createSignal('')
  const [working, setWorking] = createSignal(false)
  const [stopping, setStopping] = createSignal(false)
  const [messages, setMessages] = createStore<Message[]>(initial?.messages.map((message) => ({ ...message })) ?? [])
  const updateMessage = (index: number, patch: Partial<Message>) => {
    setMessages((draft) => { if (draft[index]) Object.assign(draft[index], patch) })
  }
  const savedConversations = createMemo(() => conversations().filter(({ id }) => id !== conversationId()).map((conversation) => ({
    id: conversation.id,
    title: excerpt(conversation.messages[0]?.text || conversation.draft) || t('Unsent references'),
    updatedAt: conversation.updatedAt,
  })))
  const canSend = () => !working() && !!props.editor()
    && !!account() && !!selectedModel() && !!draft().trim()
  let composer: HTMLTextAreaElement | undefined
  let log: HTMLDivElement | undefined
  let initialized: Promise<void> | undefined
  let unlisten: (() => void) | undefined
  let disposed = false
  let places: AiPlaces | undefined
  let thread: string | undefined
  let job: Job | undefined
  let follow = true
  let scrollFrame = 0
  let streamFrame = 0
  let accountVersion = 0
  let accountRequest = 0
  let loginTimer: ReturnType<typeof setTimeout> | undefined

  function scrollLatest() {
    if (!follow) return
    cancelAnimationFrame(scrollFrame)
    scrollFrame = requestAnimationFrame(() => { if (log) log.scrollTop = log.scrollHeight })
  }

  async function readUsage() {
    if (loadingUsage() || !account()) return
    const version = accountVersion
    setLoadingUsage(true)
    setUsageError('')
    try {
      const next = await ai.usage()
      if (!disposed && version === accountVersion) setUsage(next)
    } catch (error) {
      if (!disposed && version === accountVersion) setUsageError(accountFailure(errorText(error)))
    } finally {
      if (version === accountVersion) setLoadingUsage(false)
    }
  }

  async function readModels() {
    if (loadingModels() || !account()) return
    const version = accountVersion
    setLoadingModels(true)
    setModelError('')
    try {
      const next = await ai.models()
      if (!disposed && version === accountVersion) {
        setEfforts((draft) => {
          for (const model of next) draft[model.model] = localStorage.getItem(`onebox.ai.effort.${model.model}`) ?? undefined
        })
        setModels(next)
      }
    } catch (error) {
      if (!disposed && version === accountVersion) setModelError(accountFailure(errorText(error)))
    } finally {
      if (version === accountVersion) setLoadingModels(false)
    }
  }

  function finishModelChoice() {
    setMenu(undefined)
    composer?.focus({ preventScroll: true })
  }

  function chooseModel(model: AiModel) {
    localStorage.setItem('onebox.ai.model', model.model)
    setPreferredModel(model.model)
    finishModelChoice()
  }

  function chooseEffort(effort: string) {
    const model = selectedModel()
    if (!model) return
    const key = `onebox.ai.effort.${model.model}`
    localStorage.setItem(key, effort)
    setEfforts((draft) => { draft[model.model] = effort })
    finishModelChoice()
  }

  function chooseFast(on: boolean) {
    saveFast(on)
    setFast(on)
    finishModelChoice()
  }

  function clearAccountData() {
    accountVersion++
    setModels([])
    setUsage(undefined)
    setLoadingModels(false)
    setLoadingUsage(false)
  }

  async function refreshAccount() {
    const id = ++accountRequest
    setLoadingAccount(true)
    setAccountError('')
    try {
      await (initialized ??= ai.events(receive).then((close) => {
        if (disposed) close()
        else unlisten = close
      }, (error: unknown) => {
        initialized = undefined
        throw error
      }))
      const next = await ai.account()
      if (disposed || id !== accountRequest) return
      if (!next || next.email !== account()?.email) {
        if (job) complete(job, 'stopped')
        disconnectThread()
        clearAccountData()
      }
      setAccount(next)
      if (next) queueMicrotask(() => {
        if (disposed) return
        void readModels()
        void readUsage()
      })
    } catch (error) {
      if (!disposed && id === accountRequest) invalidateAccount(errorText(error))
    } finally {
      if (!disposed && id === accountRequest) setLoadingAccount(false)
    }
  }

  function invalidateAccount(message: string) {
    accountRequest++
    clearAccountData()
    setLoadingAccount(false)
    setAccount(null)
    setAccountError(message)
    thread = undefined
    clearTimeout(loginTimer)
    setSigningIn(false)
    setLogin(undefined)
  }

  function accountFailure(error: string) {
    const reason = aiFailure(error)
    if (reason === 'limited') return t('ChatGPT usage limit reached. Try again later.')
    if (reason === 'expired' || reason === 'offline') {
      const message = reason === 'expired' ? t('ChatGPT sign-in expired. Sign in again.') : t('Codex disconnected. Try again.')
      invalidateAccount(message)
      return message
    }
    return error
  }

  async function signIn() {
    if (signingIn() || loadingAccount() || working()) return
    setSigningIn(true)
    setAccountError('')
    try {
      const id = await ai.login()
      if (!disposed && signingIn()) {
        setLogin(id)
        loginTimer = setTimeout(() => void cancelSignIn(), 180000)
      }
    } catch (error) { setAccountError(errorText(error)); setSigningIn(false) }
  }

  async function cancelSignIn() {
    const id = login()
    if (!id) return
    clearTimeout(loginTimer)
    setLogin(undefined)
    setSigningIn(false)
    try { await ai.cancelLogin(id) }
    catch (error) { setAccountError(errorText(error)) }
  }

  async function signOut() {
    try {
      await ai.logout()
      clearAccountData()
      setAccount(null)
      resetChat()
    } catch (error) { setAccountError(errorText(error)) }
  }

  function complete(current: Job, status: 'done' | 'stopped' | 'failed', error?: string) {
    if (job !== current) return
    job = undefined
    cancelAnimationFrame(streamFrame)
    streamFrame = 0
    setWorking(false)
    setStopping(false)
    const message = messages[current.index]
    if (!message) return
    const { references } = message.request
    clearAiRevisionPreview(current.editor, previewOwner)
    showAiWork(current.editor, null)
    if (current.resumed) setNotice('')
    const { answer, revision } = status === 'done'
      ? decodeAiAnswer(current.final ?? written(current), references.length)
      : { answer: partialAiAnswer(current.final ?? written(current)) }
    const editor = current.editor
    const ready = editor === props.editor() && !editor.isDestroyed
    const unwritten = revision && !ready && places ? markRaw(places) : undefined
    const raw = current.final ?? written(current)
    const kept = status === 'done' ? undefined : keepAiAnswer(raw) ?? current.kept
    if (status === 'stopped' || (status === 'done' && !revision)) forget()
    else note(current, status)
    const result = { text: answer, revision, unwritten, status, ended: Date.now(), kept: kept && markRaw(kept),
      error: error ?? (status === 'done' && !revision ? t('Invalid AI response. Nothing was written. Try again.') : undefined) }
    updateMessage(current.index, result)
    if (kept) { if (status === 'failed') queueMicrotask(showInterrupted) }
    else if (ready) write(current.index, editor, { ...message, ...result })
    else if (revision && !unwritten) setNotice(t('The insertion point changed. Send your request again.'))
    // Where the next answer goes, for whoever stays in the sidebar.
    queueMicrotask(() => { if (!disposed && panel?.contains(document.activeElement)) showPlace() })
    scrollLatest()
  }

  /** Shows in the document what the AI works on, and keeps others from changing just that. */
  function showWork(current: Job, editor: Editor, request = messages[current.index].request) {
    const passages = request.references.filter(item => item.anchor !== undefined && !item.page)
    // Beside passages, and in a document without a caret, only the AI knows where its text goes.
    const open = request.references.every(item => item.external) && (!request.document || !!request.document.cursor)
    const locked = passages.map(item => item.anchor!)
    if (current.rewrites && current.target?.anchor !== undefined) locked.push(current.target.anchor)
    showAiWork(editor, { locked, ...(open && { insertion: request.insertion }) })
  }

  /** Puts a finished answer into the document. */
  function write(index: number, editor: Editor, message: Message) {
    const { revision, request: { document: source } } = message
    const blocks = revision?.blocks
    if (revision) forget()
    const target = source && blocks ? aiDocumentPassage(editor, source, blocks.from, blocks.to) : undefined
    if (source) releaseAiDocument(editor, source)
    if (!revision) return
    const completed = { ...message, target: target && markRaw(target) }
    updateMessage(index, { target: completed.target, unwritten: undefined })
    if ((blocks && !target) || (revision.reference !== null && !changeReference(completed))) {
      setNotice(t('The insertion point changed. Send your request again.'))
    } else applyRevision(index, editor, completed, revision.placement ?? 'below')
  }

  /** Shows the answer in its place in the document while it is being written. */
  function draw(current: Job, paused = false) {
    const { editor } = current
    if (current.stopping || editor !== props.editor() || performance.now() - (current.drawn ?? -Infinity) < 80) return
    const revision = partialAiRevision(written(current))
    if (!revision) return
    const { request } = messages[current.index]
    if (current.target === undefined) {
      current.target = revision.blocks ? request.document && aiDocumentPassage(editor, request.document, revision.blocks.from, revision.blocks.to)
        : request.references[(revision.reference ?? 0) - 1]
      current.target ??= null
      if (current.target && revision.placement === 'replace' && !paused) {
        current.rewrites = true
        showWork(current, editor)
      }
    }
    if (!current.target && (revision.blocks || revision.reference !== null)) return
    showAiStream(editor, previewOwner, revision.markdown, revision.placement, current.target ?? undefined, request.insertion, paused)
    current.drawn = performance.now()
  }

  function receive(event: AiEvent) {
    if (disposed) return
    switch (event.method) {
      case 'disconnected':
        if (job) complete(job, 'failed', t('Codex disconnected. Try again.'))
        invalidateAccount(t('Codex disconnected. Try again.'))
        return
      case 'account/updated':
        void refreshAccount()
        return
      case 'account/login/completed':
        clearTimeout(loginTimer)
        setSigningIn(false)
        setLogin(undefined)
        if (!event.params.success && event.params.error) setAccountError(event.params.error)
        else void refreshAccount()
        return
      case 'account/rateLimits/updated':
        if (account() && (!event.params.rateLimits.limitId || event.params.rateLimits.limitId === 'codex')) {
          setUsage(event.params.rateLimits)
        }
        return
    }

    const current = job
    if (!current || current.thread !== event.params.threadId) return
    const currentTurn = 'turn' in event.params ? event.params.turn.id : event.params.turnId
    if (current.turn && currentTurn !== current.turn) return
    switch (event.method) {
      case 'turn/started':
        current.turn = event.params.turn.id
        if (current.stopping) void interrupt(current)
        return
      case 'error':
        if (event.params.willRetry && !current.stopping && !current.resuming) void resume(current)
        return
      case 'item/agentMessage/delta': {
        // Codex may already have begun to write again.
        if (current.resuming) return
        const { itemId, delta } = event.params
        const raw = (current.items.get(itemId) ?? '') + delta
        current.items.set(itemId, raw)
        current.latest = raw
        if (!streamFrame) streamFrame = requestAnimationFrame(() => {
          streamFrame = 0
          if (job !== current) return
          note(current)
          const next = partialAiAnswer(written(current))
          if (next) updateMessage(current.index, { text: next })
          draw(current)
          scrollLatest()
        })
        return
      }
      case 'item/step': {
        const { step } = event.params
        setMessages((draft) => { if (draft[current.index]) addStep(draft[current.index].steps ??= [], step) })
        scrollLatest()
        return
      }
      case 'item/completed':
        if (event.params.item.phase === 'final_answer' || !event.params.item.phase) {
          const { text } = event.params.item
          current.final = current.kept && !current.resuming ? continueAiAnswer(current.kept, text) : text
        }
        return
      case 'turn/completed': {
        const { status, error } = event.params.turn
        if (current.resuming && status === 'interrupted' && !current.stopping) { void goOn(current); return }
        if (status === 'completed' && !current.stopping) complete(current, 'done')
        else if (status === 'interrupted' || current.stopping) complete(current, 'stopped')
        else complete(current, 'failed', accountFailure(error?.message || t('Generation failed. Try again.')))
      }
    }
  }

  /** The connection broke. Codex would write the whole answer again, so ask only for the rest of it. */
  async function resume(current: Job) {
    const kept = (current.resumed ?? 0) < 3 ? keepAiAnswer(written(current)) : undefined
    setNotice(kept ? t('Connection dropped. Going on from where it stopped…') : t('Connection dropped. Reconnecting…'))
    current.resumed = (current.resumed ?? 0) + 1
    if (!kept || !current.thread || !current.turn || !current.start || new Blob([kept.text]).size > 100_000) return
    current.resuming = true
    try {
      await ai.stop(current.thread, current.turn)
    } catch {
      // Codex goes on by itself, from the beginning.
      current.resuming = false
    }
  }

  async function goOn(current: Job) {
    const kept = keepAiAnswer(written(current)) ?? current.kept
    if (!kept || !current.start) return complete(current, 'failed', t('Generation failed. Try again.'))
    current.kept = kept
    current.resuming = false
    current.turn = undefined
    current.final = undefined
    current.items.clear()
    current.latest = ''
    try {
      const turn = await current.start(JSON.stringify({ request: RESUME, written: kept.text }))
      if (job !== current) {
        if (disposed) void ai.stop(current.thread!, turn).catch(() => {})
        return
      }
      const hasStarted = !!current.turn
      current.turn = turn
      if (current.stopping && !hasStarted) void interrupt(current)
    } catch (error) {
      if (job === current) complete(current, current.stopping ? 'stopped' : 'failed', accountFailure(errorText(error)))
    }
  }

  async function interrupt(current: Job) {
    if (!current.thread || !current.turn) return
    try { await ai.stop(current.thread, current.turn) }
    catch (error) {
      if (job === current) {
        current.stopping = false
        setStopping(false)
        setNotice(errorText(error))
      }
    }
  }

  const checking = () => props.check?.status === 'working'
  function stop() {
    if (checking()) { props.onStopCheck?.(); return }
    if (!job || job.stopping) return
    job.stopping = true
    setStopping(true)
    void interrupt(job)
  }

  function replaceReference(reference: AiReference | null) {
    setNotice('')
    setSourcePreview(undefined)
    setReferences(reference ? [reference] : [])
    setConversationUpdatedAt(Date.now())
  }

  function quote(kind: 'selection' | 'block' | 'page') {
    const editor = props.editor()
    if (!editor) return
    const reference = captureAiReference(editor, kind, props.title)
    if (reference) replaceReference(reference)
    else setNotice(t('No text to reference here.'))
  }

  function jump(reference: AiReference) {
    if (reference.external) { setSourcePreview(reference); return }
    const editor = props.editor()
    if (editor && reference === followed()) { editor.view.focus(); return }
    if (!editor || !jumpToAiReference(editor, reference)) {
      setSourcePreview(reference)
      setNotice(t('The original has changed. Showing the saved excerpt.'))
    } else setNotice('')
  }

  // The thread remembers the document, so it is sent again only after a change.
  let known: { thread: string; text: string } | undefined
  const documentText = (source: AiDocument) => JSON.stringify([props.title, source.blocks])
  function documentInput(source: AiDocument | undefined, id: string) {
    if (!source) return
    if (known?.thread === id && known.text === documentText(source)) return 'unchanged'
    return { title: props.title, excerpt: source.total > source.blocks.length, blocks: source.blocks.map((markdown, index) => ({ number: index + 1, markdown })) }
  }

  /** Keeps the answer so far where a reload or a crash cannot reach it. */
  function note(current: Job, status?: 'done' | 'failed') {
    const now = Date.now()
    if (!props.path || (!status && now - (current.noted ?? 0) < 400)) return
    current.noted = now
    aiUnfinished.note(props.path, { at: now, raw: current.final ?? written(current), thread: current.thread, turn: current.turn, state: status })
  }
  function forget() { if (props.path) aiUnfinished.forget(props.path) }

  /** The last answer, when it is unfinished and can go on. */
  const interrupted = () => {
    const index = messages.length - 1
    return messages[index]?.kept && messages[index].status === 'failed' ? index : undefined
  }
  /** Leaves what was written in its place in the document, so that nobody takes it for lost. */
  function showInterrupted() {
    const editor = props.editor()
    const index = untrack(interrupted)
    if (disposed || job || !editor || index === undefined) return
    draw({ index, editor, items: new Map(), kept: messages[index].kept }, true)
  }

  function discardInterrupted(index: number) {
    const editor = props.editor()
    if (editor) clearAiRevisionPreview(editor, previewOwner)
    forget()
    updateMessage(index, { kept: undefined, error: undefined, status: 'stopped' })
  }

  function goOnWriting(index: number, tries = 0) {
    const message = messages[index]
    const editor = props.editor()
    if (!message || !editor || job || working() || !account() || !selectedModel()) return
    clearRevisionPreview()
    clearAiRevisionPreview(editor, previewOwner)
    const { request, kept } = message
    updateMessage(index, { status: 'working', ended: undefined, error: undefined, kept: undefined, target: undefined })
    void generate(request, index, kept, tries)
  }

  /** An answer that was being written when the window was reloaded or closed. */
  let restoring = false
  let waiting: { index: number; tries: number } | undefined
  function restore(editor: Editor) {
    const path = props.path
    const found = path && !job && !untrack(() => messages.some(message => message.status === 'working' || message.kept || message.unwritten)) ? aiUnfinished.load(path) : undefined
    if (!found || restoring) return
    restoring = true
    const { job: { text, references, insertion, document: source, doc, ranges, started, tries }, progress: { at, raw, thread: oldThread, turn, state } } = found
    const old = readAiPlaces(editor, doc, ranges)
    if (!old) { aiUnfinished.forget(path!); return }
    const soon = Date.now() - at < stillWaiting
    // The turn can still be running for a window that is not there any more.
    if (soon && oldThread) void (turn ? ai.stop(oldThread, turn).catch(() => {}) : Promise.resolve()).then(() => ai.closeThread(oldThread)).catch(() => {})
    const request: Request = { text, references, insertion, document: source }
    const finished = state === 'done' ? decodeAiAnswer(raw, references.length) : undefined
    const kept = finished ? undefined : keepAiAnswer(raw)
    const again = !finished && state !== 'failed' && soon && tries < 2
    if (!finished?.revision) returnAiPlaces(editor, old)
    const index = untrack(() => messages.length) + 1
    setMessages((draft) => {
      draft.push({ role: 'user', text, request }, finished?.revision
        ? { role: 'assistant', request, status: 'done', started, ended: at, text: finished.answer, revision: finished.revision, unwritten: markRaw(old) }
        : { role: 'assistant', request, status: 'failed', started, ended: at, text: partialAiAnswer(raw), kept: kept && markRaw(kept),
          error: kept ? t('The answer was interrupted. What is written so far is kept.') : t('The answer was interrupted.') })
    })
    setConversationUpdatedAt(at)
    if (again) waiting = { index, tries: tries + 1 }
    queueMicrotask(() => {
      if (disposed) return
      props.onResumed?.()
      showInterrupted()
    })
  }
  // As soon as the account and its models are known.
  createEffect(() => !!account() && !!selectedModel() && !working() && messages.length, (ready) => {
    const next = waiting
    if (!ready || !next || !props.editor()) return
    waiting = undefined
    queueMicrotask(() => {
      if (disposed || job) return
      goOnWriting(next.index, next.tries)
      setNotice(t('The answer was interrupted. Going on from where it stopped…'))
    })
  })

  async function generate(request: Request, index: number, kept?: AiKept, tries = 0) {
    const model = selectedModel()
    const editor = props.editor()
    if (!model || !editor) return
    const effort = selectedEffort() ?? model.defaultReasoningEffort
    const current: Job = { index, editor, items: new Map(), kept, ...(kept && { resumed: 1 }) }
    job = current
    if (props.path) {
      const { doc, ranges } = leaveAiPlaces(editor)
      aiUnfinished.begin(props.path, { ...request, doc: doc.toJSON(), ranges, started: Date.now(), tries })
      note(current)
    }
    // What is there already stays in sight.
    if (kept) queueMicrotask(() => { if (job === current) draw(current) })
    showWork(current, editor, request)
    setWorking(true)
    setStopping(false)
    setNotice('')
    follow = true
    scrollLatest()
    try {
      const recentConversation = thread ? undefined : messages.slice(0, index - 1)
        .filter((message) => message.text && (message.role === 'user' || message.status === 'done'))
        .slice(-6).map((message) => ({ role: message.role, text: message.text.slice(0, 900) }))
      if (!thread) {
        const opened = await ai.newThread()
        if (disposed || job !== current) { void ai.closeThread(opened).catch(() => {}); return }
        thread = opened
      }
      current.thread = thread
      if (current.stopping) { complete(current, 'stopped'); return }
      const input = JSON.stringify({
        request: kept ? `${CONTINUE}\n\nThe request: ${request.text}` : request.text,
        written: kept?.text,
        recentConversation: recentConversation?.length ? recentConversation : undefined,
        references: request.references.map((item, index) => ({
          number: index + 1, title: item.label, markdown: item.text, excerpt: !!item.shortened,
        })),
        document: documentInput(request.document, thread),
        cursor: request.document?.cursor,
      })
      const id = thread
      const options = { serviceTier: serviceTier(model, fast()) }
      current.start = text => ai.start(id, text, model.model, effort, options)
      const turn = await current.start(input)
      if (request.document) known = { thread: current.thread, text: documentText(request.document) }
      if (disposed || job !== current) {
        if (disposed) void ai.stop(current.thread, turn).catch(() => {})
        return
      }
      const hasStarted = !!current.turn
      current.turn = turn
      if (current.stopping && !hasStarted) void interrupt(current)
    } catch (error) {
      if (job === current) complete(current, current.stopping ? 'stopped' : 'failed', accountFailure(errorText(error)))
    }
  }

  function send() {
    const editor = props.editor()
    if (!editor || job || !canSend()) return
    clearRevisionPreview()
    clearAiRevisionPreview(editor, previewOwner)
    const text = draft().trim()
    // Only now does the followed selection need its place in the document.
    const quoted = attached().flatMap(item => {
      if (item !== followed()) return [item]
      const { selection } = editor.state
      return captureAiReference(editor, selection instanceof NodeSelection ? 'block' : 'selection', props.title, selection) ?? []
    })
    const request: Request = { text, references: quoted, insertion: captureAiInsertion(editor, !aiCaretPlaced(editor) && editor.state.selection.empty),
      // What is selected comes first. Without it, the request is about the whole document.
      document: quoted.some(item => !item.external) ? undefined : captureAiDocument(editor) }
    const index = messages.length
    setMessages((draft) => {
      draft.push({ role: 'user', text, request }, { role: 'assistant', text: '', request, status: 'working', started: Date.now() })
    })
    setDraft('')
    setConversationUpdatedAt(Date.now())
    setReferences([])
    // What was selected went along with this message. Only a new selection is attached to the next one.
    sent = undefined
    skipped = place(editor)
    setFollowed(undefined)
    keepAiSelection(editor, false)
    setSourcePreview(undefined)
    void generate(request, index + 1)
  }

  function retry(index: number) {
    const message = messages[index]
    if (!message || job || working() || !account() || !selectedModel()) return
    clearRevisionPreview()
    const editor = props.editor()
    if (!editor) return
    clearAiRevisionPreview(editor, previewOwner)
    const request = { ...message.request, insertion: captureAiInsertion(editor, !aiCaretPlaced(editor) && editor.state.selection.empty),
      document: message.request.references.some(item => !item.external) ? undefined : captureAiDocument(editor) }
    updateMessage(index, { text: '', status: 'working', request, target: undefined, steps: undefined, started: Date.now(), ended: undefined, revision: undefined, error: undefined, previewHidden: undefined, unwritten: undefined, kept: undefined })
    void generate(request, index)
  }

  function disconnectThread() {
    if (thread) void ai.closeThread(thread).catch(() => {})
    thread = undefined
  }

  function rememberConversation() {
    const id = conversationId()
    const other = conversations().filter((conversation) => conversation.id !== id)
    const draftText = draft()
    const quoted = references()
    if (messages.length || draftText.trim() || quoted.length) {
      const transcript = messages.map((message): Message => ({
        ...message, ...(message.status === 'working' && { status: 'stopped', kept: job && keepAiAnswer(written(job)) }),
      }))
      other.unshift({ id, messages: transcript, draft: draftText, references: quoted, updatedAt: conversationUpdatedAt() })
    }
    props.history.conversations = other
    props.history.active = id
    return other
  }

  function showConversation(id: number, conversation?: Conversation) {
    clearRevisionPreview()
    const editor = props.editor()
    if (editor) clearAiRevisionPreview(editor, previewOwner)
    queueMicrotask(showInterrupted)
    props.history.active = id
    setConversationId(id)
    setConversationUpdatedAt(conversation?.updatedAt)
    const next = conversation?.messages.map((message) => ({ ...message })) ?? []
    setMessages((draft) => { draft.splice(0, draft.length, ...next) })
    setReferences(conversation?.references ?? [])
    setDraft(conversation?.draft ?? '')
    setSourcePreview(undefined)
    setNotice('')
    setMenu(undefined)
    follow = true
    composer?.focus({ preventScroll: true })
    scrollLatest()
  }

  function switchConversation(id: number) {
    if (working() || conversationId() === id) return
    disconnectThread()
    const saved = rememberConversation()
    setConversations(saved)
    showConversation(id, saved.find((conversation) => conversation.id === id))
  }

  function startConversation() {
    if (working()) return
    if (messages.length || draft().trim() || references().length) switchConversation(++props.history.next)
    else {
      setMenu(undefined)
      composer?.focus({ preventScroll: true })
    }
    setNotice(NEW_CONVERSATION_READY)
  }

  function resetChat() {
    if (working()) return
    disconnectThread()
    const editor = props.editor()
    if (editor) clearAiAnchors(editor)
    props.history.conversations = []
    setConversations([])
    showConversation(++props.history.next)
  }

  function changeReference(message: Message) {
    if (message.revision?.blocks) return message.target
    const id = message.revision?.reference
    return id == null ? undefined : message.request.references[id - 1]
  }

  function closeDifferences() {
    const shown = comparing()
    if (!shown) return
    setComparing(undefined)
    clearAiRevisionPreview(shown.editor, previewOwner)
  }

  function viewDifferences(index: number) {
    const editor = props.editor()
    const change = messages[index]?.undo
    if (!editor || !change) return
    clearRevisionPreview()
    if (showAiDifferences(editor, previewOwner, change)) {
      setComparing({ index, editor })
      setNotice('')
    } else {
      // Undone or deleted by the reader: there is nothing left to compare or restore.
      updateMessage(index, { undo: undefined })
      setNotice('')
    }
  }

  function clearRevisionPreview() {
    closeDifferences()
    const preview = activePreview()
    if (!preview) return
    setActivePreview(undefined)
    clearAiRevisionPreview(preview.editor, previewOwner)
  }

  const usualMethod = (revision: AiRevision, reference?: AiReference): AiRevisionMethod =>
    // Blocks that changed in the meantime are not replaced, and nothing goes elsewhere instead.
    revision.placement !== 'below' && (revision.blocks || (reference?.anchor && !reference.shortened)) ? 'replace' : 'below'

  function previewRevision(index: number, requestedMethod?: AiRevisionMethod, message = messages[index]) {
    const editor = props.editor()
    if (!editor || !message?.revision || message.change) return
    const reference = changeReference(message)
    const method = requestedMethod ?? usualMethod(message.revision, reference)
    clearRevisionPreview()
    try {
      if (showAiRevisionPreview(editor, previewOwner, message.revision, method, reference, message.request.insertion,
        accepted => accepted ? confirmRevision(index) : dismissRevision(index))) {
        setActivePreview({ index, method, editor })
        setNotice('')
        updateMessage(index, { previewHidden: false })
        const marker = editor.view.dom.querySelector('.editor-ai-removed, .editor-ai-added, .editor-ai-draft')
        marker?.scrollIntoView?.({ block: 'nearest' })
        return
      }
      setNotice(method === 'replace' ? t('Cannot preview replacement. Check the original or edit the suggestion.') : t('Cannot preview insertion. Check the insertion point or edit the suggestion.'))
    } catch { setNotice(t('Cannot preview this Markdown suggestion.')) }
  }

  function hideRevisionPreview(index: number) {
    if (activePreview()?.index !== index) return
    clearRevisionPreview()
    updateMessage(index, { previewHidden: true })
  }

  function dismissRevision(index: number) {
    if (activePreview()?.index === index) clearRevisionPreview()
    updateMessage(index, { change: 'dismissed', reviewing: false })
  }

  function showLatestRevision() {
    const index = messages.findLastIndex((message) => message.revision && !message.change)
    if (index >= 0 && !messages[index]?.previewHidden && !activePreview()) previewRevision(index)
  }

  function reopenRevision(index: number) {
    const message = { ...messages[index], change: undefined, previewHidden: false }
    updateMessage(index, { change: undefined, previewHidden: false })
    previewRevision(index, undefined, message)
  }

  function confirmRevision(index: number) {
    const preview = activePreview()
    const message = messages[index]
    if (!preview || preview.index !== index || !message?.revision || message.change) return
    const { editor, method } = preview
    const valid = editor === props.editor() && hasAiRevisionPreview(editor, previewOwner)
    clearRevisionPreview()
    if (!valid) {
      setNotice(t('The original or preview changed. Preview again.'))
      return
    }
    applyRevision(index, editor, message, method)
  }

  function applyRevision(index: number, editor: Editor, message: Message, method: AiRevisionMethod) {
    if (!message.revision) return
    try {
      const undo = applyAiRevision(editor, message.revision, method, changeReference(message), message.request.insertion)
      if (!undo) {
        setNotice(method === 'replace' ? t('Cannot safely replace the original. It may have changed. Try inserting below.') : t('The insertion point changed. Send your request again.'))
        return
      }
      updateMessage(index, { undo: markRaw(undo), change: 'applied', reviewing: false })
      setNotice('')
    } catch { setNotice(t('Cannot apply this suggestion to Markdown.')) }
  }

  function undo(index: number) {
    const editor = props.editor()
    const change = messages[index]?.undo
    closeDifferences()
    if (!editor || !change || !undoAiRevision(editor, change)) {
      setNotice(t('The applied text has changed. This suggestion can no longer be undone separately.'))
      return
    }
    updateMessage(index, { undo: undefined, change: 'undone' })
    setNotice('')
  }

  createEffect(() => props.open, (open) => {
    // Only the sidebar can restore the original or close the differences.
    if (!open) { setMenu(undefined); untrack(closeDifferences); return }
    if (!initialized || untrack(accountError)) void untrack(refreshAccount)
    untrack(showLatestRevision)
    queueMicrotask(scrollLatest)
  })
  // It runs outside of the conversation and is shown in it like any other request.
  createEffect(() => props.check, (check) => {
    if (!check) return
    const fresh = check.id > (props.history.check ?? 0)
    if (fresh) {
      props.history.check = check.id
      const text = t('Look for new developments on the subject of this note. Add only what a public web page confirms, with its source, at the beginning of the note.')
      const request: Request = { text, references: [], insertion: 0 }
      setMessages((draft) => { draft.push({ role: 'user', text, request }, { role: 'assistant', text: '', request, check: check.id }) })
      setConversationUpdatedAt(Date.now())
      follow = true
    }
    const { id, steps, started, ended, status, text, error } = check
    setMessages((draft) => {
      const message = draft.findLast((message) => message.check === id)
      if (message) Object.assign(message, { steps, started, ended, status, text, error })
    })
    if (fresh || status !== 'working') setWorking(status === 'working')
    scrollLatest()
  })
  // A parent signal setter can return its new value. Solid treats effect returns as cleanup.
  createEffect(working, (working) => { props.onWorking?.(working, working ? stop : undefined) })
  // A check for updates reads the note as it is. An edit meanwhile would make its result useless.
  createEffect(() => [checking(), props.editor()] as const, ([busy, editor]) => {
    if (!busy || !editor) return
    showAiWork(editor, { locked: [] })
    return () => showAiWork(editor, null)
  })
  // The work goes on while another document is open. Its places are kept, and found again when this one is back.
  createEffect(() => props.editor(), (editor) => {
    if (!editor) return
    places ??= props.history.places
    props.history.places = undefined
    if (places) { returnAiPlaces(editor, places); places = undefined }
    untrack(() => { if (job?.editor === editor) showWork(job, editor); else restore(editor) })
    queueMicrotask(showInterrupted)
    let timer: ReturnType<typeof setTimeout> | undefined
    const deliver = () => {
      const index = untrack(() => messages.findIndex((message) => message.unwritten))
      if (index < 0 || editor.isDestroyed) return
      // A document that has just been opened can be edited a moment later.
      if (!editor.isEditable && tries++ < 20) { timer = setTimeout(deliver, 100); return }
      const message = untrack(() => ({ ...messages[index] }))
      returnAiPlaces(editor, message.unwritten!)
      untrack(() => write(index, editor, message))
    }
    let tries = 0
    deliver()
    // An answer that was just restored can be read a moment later.
    if (restoring) timer ??= setTimeout(deliver, 0)
    return () => {
      clearTimeout(timer)
      if (editor.isDestroyed) return
      const written = [...messages, ...props.history.conversations.flatMap(({ messages }) => messages)].flatMap(({ undo }) => undo ? [undo.anchor] : [])
      if (!job && !written.length) return
      const left = leaveAiPlaces(editor, written)
      if (job) places = left
      props.history.places = left
    }
  })
  createEffect(() => [props.editor(), activePreview()] as const, ([editor, preview]) => {
    if (preview && preview.editor !== editor) untrack(clearRevisionPreview)
  })
  createEffect(() => [props.editor(), comparing()] as const, ([editor, shown]) => {
    if (!shown) return
    if (shown.editor !== editor) { untrack(closeDifferences); return }
    // The reader went on writing in there. The differences can be opened again.
    const validate = () => { if (comparing() === shown && !hasAiRevisionPreview(editor, previewOwner)) closeDifferences() }
    editor.on('transaction', validate)
    return () => { editor.off('transaction', validate) }
  })
  createEffect(activePreview, (preview) => {
    if (!preview) return
    const validate = () => {
      if (activePreview() !== preview || hasAiRevisionPreview(preview.editor, previewOwner)) return
      clearRevisionPreview()
      setNotice(t('The original or preview changed. Preview again.'))
    }
    preview.editor.on('transaction', validate)
    return () => { preview.editor.off('transaction', validate) }
  })
  createEffect(() => props.open && !props.loading, (ready) => {
    if (ready) queueMicrotask(() => {
      if (props.open && !props.loading && !menu()) composer?.focus({ preventScroll: true })
    })
  })
  let panel: HTMLElement | undefined
  /** Marks what is selected, or where an answer goes, as long as the focus is not in the document. */
  function showPlace() {
    const editor = props.editor()
    if (editor && !working() && !(skipped && !editor.state.selection.empty)) keepAiSelection(editor, true)
  }
  const place = (editor: Editor) => editor.state.selection.from + ':' + editor.state.selection.to
  createEffect(() => props.open && !props.loading && props.editor(), (editor) => {
    if (!editor) { setFollowed(undefined); return }
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      if (editor.isDestroyed) return
      if (skipped !== place(editor)) skipped = undefined
      const next = skipped ? undefined : selectedAiText(editor)
      setFollowed((current) => current && next && current.text === next.text && current.label === next.label ? current : next)
      if (next && sent && sent.text !== next.text) {
        const old = sent
        sent = undefined
        setReferences((items) => items.filter((item) => item !== old))
      }
    }
    const changed = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.selectionSet && !transaction.docChanged) return
      // The answer or an edit moves the same selection. A new one starts over, also in the same place.
      if (skipped) skipped = transaction.selectionSet && skipped !== place(editor) ? undefined : place(editor)
      clearTimeout(timer)
      // Wait for a drag to settle.
      timer = setTimeout(read, 120)
    }
    const blurred = ({ event }: { event: FocusEvent }) => {
      if (event.relatedTarget instanceof Element && event.relatedTarget.closest('#onebox-ai-sidebar')) keepAiSelection(editor, true)
    }
    const focused = () => keepAiSelection(editor, false)
    read()
    editor.on('transaction', changed)
    editor.on('blur', blurred)
    editor.on('focus', focused)
    return () => {
      clearTimeout(timer)
      editor.off('transaction', changed)
      editor.off('blur', blurred)
      editor.off('focus', focused)
      focused()
    }
  })
  function detach(reference: AiReference) {
    const editor = props.editor()
    if (editor && followed()?.text === reference.text) {
      skipped = place(editor)
      setFollowed(undefined)
    }
    setReferences((items) => items.filter((item) => item !== reference))
  }
  createEffect(() => props.quote, (reference) => {
    if (reference === undefined) return
    skipped = undefined
    sent = reference ?? undefined
    replaceReference(reference)
    setMenu(undefined)
    props.onQuoteConsumed()
    queueMicrotask(() => composer?.focus({ preventScroll: true }))
  })
  onSettled(() => {
    const closeOutside = (event: PointerEvent) => {
      if (event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest('[data-ai-composer-menu] > button')) return
      const open = menu()
      if (open && !event.composedPath().some((node) => node instanceof HTMLElement && node.dataset.aiComposerMenu === open)) {
        setMenu(undefined)
      }
    }
    document.addEventListener('pointerdown', closeOutside, true)
    return () => document.removeEventListener('pointerdown', closeOutside, true)
  })
  onCleanup(() => {
    clearRevisionPreview()
    rememberConversation()
    disposed = true
    clearTimeout(loginTimer)
    unlisten?.()
    cancelAnimationFrame(scrollFrame)
    cancelAnimationFrame(streamFrame)
    if (job) { job.noted = 0; note(job); void interrupt(job) }
    disconnectThread()
  })

  return (
    <aside ref={element => { panel = element }} onFocusIn={showPlace} id={props.active === false ? undefined : 'onebox-ai-sidebar'} hidden={props.active === false} data-activate-on-release class="ai-sidebar"
      aria-label="Onebox AI" inert={!props.open}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
        event.preventDefault()
        const details = (event.target as HTMLElement).closest<HTMLDetailsElement>('details[open]')
        if (details) {
          details.open = false
          details.querySelector('summary')?.focus({ preventScroll: true })
        } else if (menu()) {
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-ai-composer-menu="${menu()}"] > button`)?.focus({ preventScroll: true })
          setMenu(undefined)
        } else if (sourcePreview()) setSourcePreview(undefined)
        else if (comparing()) closeDifferences()
        else if (activePreview()) hideRevisionPreview(activePreview()!.index)
        else props.onClose()
      }}>
      <Show when={props.open}>
        <PanelDivider label={t('Resize AI sidebar')} controls="onebox-ai-sidebar" onResizing={(resizing) => props.onResizing?.(resizing)}
          onResizeBy={(delta) => props.onResizeBy?.(delta)} />
      </Show>
      <header class="ai-sidebar-header">
        <AiConversationMenu current={{ id: conversationId(), title: excerpt(messages[0]?.text || '') || t('New conversation'), updatedAt: conversationUpdatedAt() }}
          history={savedConversations()} open={menu() === 'conversations'} disabled={working()}
          onToggle={() => setMenu(menu() === 'conversations' ? undefined : 'conversations')}
          onDismiss={() => { if (menu() === 'conversations') setMenu(undefined) }}
          onSelect={(id) => { setMenu(undefined); if (id === conversationId()) composer?.focus({ preventScroll: true }); else switchConversation(id) }} />
        <button class="ai-subtle" type="button" title={t('New conversation')} aria-label={t('New conversation')} disabled={working()} onClick={startConversation}>＋</button>
        <button class="ai-subtle ai-sidebar-collapse" type="button" title={t('Collapse AI sidebar')} aria-label={t('Collapse AI sidebar')}
          onClick={() => props.onClose()}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
            stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="m2.5 2.75 5.25 5.25-5.25 5.25m5.5-10.5L13.25 8 8 13.25" />
          </svg>
        </button>
      </header>

      <Show when={props.loading}><div class="ai-document-loading" role="status">{t('Loading document…')}</div></Show>

      <Show when={sourcePreview()} keyed>{(source) =>
        <div class="ai-source-preview">
          <header><strong>{source.label}</strong><button class="ai-subtle" type="button" aria-label={t('Close reference preview')} onClick={() => setSourcePreview(undefined)}>×</button></header>
          <pre>{source.text}</pre>
        </div>
      }</Show>

      <div class="ai-chat" ref={log} aria-label={t('AI chat')} inert={props.loading} onScroll={(event) => {
        const el = event.currentTarget
        follow = el.scrollHeight - el.scrollTop - el.clientHeight < 60
      }}>
        <For keyed={false} each={messages}>{(message, index) =>
          <article class={['ai-message', { 'ai-message-user': message().role === 'user' }]}>
            <Show when={message().role === 'user'} fallback={
              <>
                <Show when={message().started}>{started => <AiProcess steps={message().steps ?? []} working={message().status === 'working'}
                  writing={!!message().text} started={started()} ended={message().ended} />}</Show>
                <div class={message().revision ? 'ai-change' : undefined}>
                  <Show when={message().status === 'working'} fallback={
                    <Show when={message().text}>
                      <div class="ai-answer" innerHTML={aiAnswerHtml(message().text, message().request.references.length)}
                        onClick={(event) => {
                          const citation = (event.target as Element).closest<HTMLElement>('[data-reference]')
                          const value = citation && message().request.references[Number(citation.dataset.reference)]
                          if (value) jump(value)
                        }} />
                    </Show>
                  }>
                    <div class="ai-stream" aria-live="off">{message().text}</div>
                  </Show>
                  <Show when={message().status === 'stopped'}><div class="ai-message-status">{t('Stopped')}</div></Show>
                  <Show when={message().error}><div class="ai-message-status ai-error" role="status">{message().error}</div></Show>
                  <Show when={message().revision}>
                    {(patch) => <div class="ai-change-review">
                      <Show when={message().change}>
                        <div class="ai-change-title">
                          <span>{message().change === 'applied' ? t('Applied to document') : message().change === 'undone' ? t('Original restored') : t('Suggestion discarded')}</span>
                          <Show when={message().undo}>
                            <Show when={comparing()?.index === index}>
                              <button type="button" class="ai-subtle" onClick={() => undo(index)}>{t('Restore original')}</button>
                            </Show>
                            <button type="button" class="ai-subtle" aria-expanded={comparing()?.index === index ? 'true' : 'false'} disabled={working()}
                              onClick={() => comparing()?.index === index ? closeDifferences() : viewDifferences(index)}>
                              {comparing()?.index === index ? t('Hide changes') : t('View differences')}</button>
                          </Show>
                        </div>
                      </Show>
                      <Show when={!message().change}>
                        <Show when={message().reviewing}>
                          <textarea aria-label={t('Edit suggested Markdown')} rows={4} value={patch().markdown} maxlength={120_000}
                            onInput={(event) => {
                              if (activePreview()?.index === index) clearRevisionPreview()
                              updateMessage(index, { revision: { ...patch(), markdown: event.currentTarget.value } })
                            }} />
                        </Show>
                        <div class="ai-row ai-change-actions">
                          <Show when={activePreview()?.index === index}>
                            <button type="button" class="ai-change-confirm" onClick={() => confirmRevision(index)}>{t('✓ Confirm')}</button>
                            <button type="button" class="ai-subtle" onClick={() => hideRevisionPreview(index)}>{t('Hide changes')}</button>
                          </Show>
                          <Show when={activePreview()?.index !== index}>
                            <button type="button" class="ai-subtle" onClick={() => previewRevision(index)}>{t('Show changes')}</button>
                          </Show>
                          <Show when={changeReference(message())?.anchor &&
                            !(activePreview()?.index === index && activePreview()?.method === 'below')}>
                            <button type="button" class="ai-subtle" onClick={() => previewRevision(index, 'below')}>{t('Preview insertion')}</button>
                          </Show>
                          <Show when={changeReference(message())?.anchor && activePreview()?.index === index && activePreview()?.method === 'below'}>
                            <button type="button" class="ai-subtle" onClick={() => previewRevision(index, 'replace')}>{t('Preview replacement')}</button>
                          </Show>
                          <button type="button" class="ai-subtle" aria-expanded={message().reviewing ? 'true' : 'false'}
                            onClick={() => updateMessage(index, { reviewing: !message().reviewing })}>{message().reviewing ? t('Collapse editor') : t('Edit suggestion')}</button>
                          <button type="button" class="ai-subtle" onClick={() => dismissRevision(index)}>{t('Discard')}</button>
                        </div>
                      </Show>
                      <Show when={message().change === 'dismissed' || message().change === 'undone'}>
                        <button type="button" class="ai-subtle" onClick={() => reopenRevision(index)}>{t('View suggestion')}</button>
                      </Show>
                    </div>}
                  </Show>
                </div>
                <Show when={!message().check && message().status !== 'working' && (message().status === 'failed' || message().status === 'stopped' || message().error)}>
                  <div class="ai-row ai-reply-actions">
                    <Show when={message().kept}>
                      <button type="button" class="ai-change-confirm" disabled={working() || !selectedModel() || index !== messages.length - 1} onClick={() => goOnWriting(index)}>{t('Go on writing')}</button>
                    </Show>
                    <button type="button" class="ai-subtle" disabled={working() || !selectedModel() || index !== messages.length - 1} onClick={() => retry(index)}>{t('Retry')}</button>
                    <Show when={message().kept}>
                      <button type="button" class="ai-subtle" disabled={working()} onClick={() => discardInterrupted(index)}>{t('Discard')}</button>
                    </Show>
                  </div>
                </Show>
              </>
            }>
              <Show when={message().request.references.length}>
                <div class="ai-sent-references">
                  <For each={message().request.references}>{(ref, offset) =>
                    <button type="button" class="ai-source" onClick={() => jump(ref)} title={excerpt(ref.text)}>
                      {message().request.references.length > 1 ? `[${offset() + 1}] ` : ''}{ref.page || ref.external ? ref.label : excerpt(ref.text)}</button>
                  }</For>
                </div>
              </Show>
              <div>{message().text}</div>
            </Show>
          </article>
        }</For>
      </div>

      <form class="ai-compose" onSubmit={(event) => { event.preventDefault(); send() }}>
        <Show when={notice()}><div class="ai-notice" role="status">{notice()}</div></Show>
        <Show when={attached().length}>
          <div class="ai-references">
            <For each={attached()}>{(ref) =>
              <div class="ai-reference">
                <button type="button" class="ai-reference-link" title={excerpt(ref.text)} onClick={() => jump(ref)}>
                  <Show when={ref.page || ref.external}><strong>{ref.label}</strong></Show>
                  <span>{ref.shortened ? t(' (excerpt)').trim() + ' ' : ''}{excerpt(ref.text)}</span>
                </button>
                <button type="button" class="ai-subtle" aria-label={t('Remove reference {0}', ref.label)} onClick={() => detach(ref)}>×</button>
              </div>
            }</For>
          </div>
        </Show>
        <textarea ref={composer} aria-label={t('Ask AI')} placeholder={attached().some(item => !item.external) ? t('Ask Onebox AI…') : t('Ask about this document, or have it changed…')} rows={2} maxlength={4000}
          value={draft()} onInput={(event) => {
            setDraft(event.currentTarget.value)
            setConversationUpdatedAt(Date.now())
            if (notice() === NEW_CONVERSATION_READY) setNotice('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              send()
            }
          }} />
        <div class="ai-compose-actions">
          <AiComposerMenu kind="quote" label={t('Add reference')} open={menu() === 'quote'}
            onToggle={() => setMenu(menu() === 'quote' ? undefined : 'quote')}
            onDismiss={() => { if (menu() === 'quote') setMenu(undefined) }}
            trigger={<span class="ai-add-symbol" aria-hidden="true" />}>
            <div>
              <button class="ai-popup-option" type="button" disabled={!props.editor()} onClick={() => { quote('selection'); setMenu(undefined) }}>{t('Selected text')}</button>
              <button class="ai-popup-option" type="button" disabled={!props.editor()} onClick={() => { quote('block'); setMenu(undefined) }}>{t('Current block')}</button>
              <button class="ai-popup-option" type="button" disabled={!props.editor()} onClick={() => { quote('page'); setMenu(undefined) }}>{t('Current document')}</button>
              <button class="ai-popup-option" type="button" onClick={() => {
                setMenu(undefined)
                const current = references()
                const conversation = conversationId()
                void props.pickReference().then((reference) => {
                  if (!disposed && reference && conversationId() === conversation && references() === current) {
                    replaceReference(reference)
                  }
                }).catch((error) => { if (!disposed) setNotice(errorText(error)) })
              }}>{t('Choose Markdown file…')}</button>
            </div>
          </AiComposerMenu>
          <AiComposerControls account={account()} models={models()} model={selectedModel()} usage={usage()}
            effort={selectedEffort()} menu={menu()} onMenu={setMenu} onChooseEffort={chooseEffort}
            fast={fast()} onChooseFast={chooseFast}
            loadingAccount={loadingAccount()} loadingModels={loadingModels()} loadingUsage={loadingUsage()}
            working={working()} signingIn={signingIn()} canCancelLogin={!!login()}
            accountError={accountError()} modelError={modelError()} usageError={usageError()}
            onChooseModel={chooseModel}
            onSignIn={() => void signIn()} onCancelSignIn={() => void cancelSignIn()} onSignOut={() => void signOut()}
            onRefreshModels={() => void readModels()} onRefreshUsage={() => void readUsage()}
            onRefreshAccount={() => void refreshAccount()} />
          <Show when={working()} fallback={
            <button class="ai-composer-trigger ai-send" type="submit" aria-label={t('Send')} title={t('Send')} disabled={!canSend()}>
              <span class="ai-send-symbol" aria-hidden="true" />
            </button>
          }>
            <button class="ai-composer-trigger ai-send ai-send-stop" type="button" disabled={stopping()} onClick={stop}
              aria-label={stopping() ? t('Stopping') : t('Stop generating')} title={t('Stop generating')}><span aria-hidden="true" /></button>
          </Show>
        </div>
      </form>
    </aside>
  )
}
