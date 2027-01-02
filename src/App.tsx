import { locale, t } from './i18n'
import { IMAGE_EXTENSIONS } from './core/mediaLinks'
import { isVideoFile, markedVideo, videoParagraph, type VideoAttachment } from './core/video'
import { copiedMedia, folderOf, mayBeCopied, rememberMedia, type CopiedMedia } from './core/mediaClipboard'
import { isTauri } from '@tauri-apps/api/core'
import { invoke } from './io/invoke'
import { listen } from '@tauri-apps/api/event'
import { desktopDir } from '@tauri-apps/api/path'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { createWindowGrowth, within } from './core/windowGrowth'
import { enableWindowDrag } from './core/windowDrag'
import { moveWorkspaceMemory } from './core/workspaceMemory'
import { dragAi, dragDocument, dragFirst, savedDocumentWidth, savedSideWidth, saveDocumentWidth, saveSideWidth, share, wechatWidth, type Columns, type Side } from './core/columns'
import type { ResearchActivity } from './ui/Research'
import './ui/research.css'
import DocumentFind from './ui/DocumentFind'
import WorkspaceSearch from './ui/WorkspaceSearch'
import { knowledge, type FoundNote } from './io/knowledge'
import { locate, type NotePlace } from './core/noteSearch'
import { createDocumentUpdateActions, UpdateConflict } from './ui/documentUpdateActions'
import { documentUpdates } from './io/documentUpdates'
import { createResearchNavigation, dailyNews, research } from './ui/researchNavigation'
import './ui/titleBarPanels.css'
import { createDailyNews } from './io/dailyNews'
import { createAiSession } from './io/aiSession'
import { createXBriefs } from './io/xBrief'
import { createReader } from './io/reader'
import type { Post, Source } from './core/reader'
import { inbox, saveArticle } from './io/articleNotes'
import { quickNotes } from './io/quickNotes'
import { downloadSourceBlocks, prepareSourceNote, sourceBlocks, type SourceDownload } from './core/sourceNotes'
import { insertSourceClip, type SourceClip } from './core/sourceClips'
import BrowserPanel, { type BrowserRequest } from './ui/BrowserPanel'
import { browserSource, linkRangeAt, revealBrowserSource, setBrowserSource } from './core/browserSource'
import type { LinkOpening } from './core/footnoteNavigation'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { message as showMessage, open, save } from '@tauri-apps/plugin-dialog'
import type { JSONContent, Range } from '@tiptap/core'
import type { Node, Slice } from '@tiptap/pm/model'
import { replacePastedImageSources } from './core/pastedImages'
import { createEffect, createSignal, flush as flushSolid, For, lazy, Loading, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import { documentImageReferences, isRelativeResource, relativeReferences, rewriteAttachmentLinks, type MediaResource } from './core/attachmentLinks'
import type { EditorHandle } from './core/editor'
import { endOfDocument, insertAttachmentBlocks } from './core/blockCommands'
import { closeEmptyContinuation, documentWithoutEmptyContinuation, releaseDocumentFocus } from './core/editorCaret'
import { developmentServerReady } from './core/developmentReload'
import { leaveForRestart, reloadForLanguage, takeLanguageSession, type EditorPosition } from './core/languageReload'
import { developmentSession, type DevelopmentSnapshot } from './core/developmentSession'
import { connectDevelopment, sendDevelopment } from './core/developmentBridge'
import { EditorState, Selection, TextSelection } from '@tiptap/pm/state'
import { schema } from './core/schema'
import { collectMetrics } from './core/metrics'
import { serializeDocument } from './core/serializeDocument'
import { showMediaDetails } from './ui/mediaDetails'
import WorkspaceEntryIcon from './ui/WorkspaceEntryIcon'
import { isNote, isSealed, plainName } from './core/sealedNote'
import { needsUnlock, vault, vaultLocked } from './io/vault'
import { confirmSeal, openVault as askVault, prepareSeal } from './ui/vaultDialogs'
import { ChangedOnDisk, desktopAttachments, desktopDocuments, desktopWorkspace, workspaceFolderFor, tauriFileSystem, type Attachment, type PreviewEntry, type WorkspaceEntry, type WorkspaceRoot } from './io/tauri'
import { captureAiReference, type AiReference } from './core/aiDocument'
import AiSidebar, { type AiConversationHistory } from './ui/AiSidebar'
import AiSidebarToggle from './ui/AiSidebarToggle'
import EditorShell, { type AttachmentKind, type GalleryControl } from './ui/EditorShell'
import FilePreview from './ui/FilePreview'
import ViewerFrame from './ui/ViewerFrame'
import PreviewLoading, { createLoadingHint } from './ui/PreviewLoading'
import MarkdownExport from './ui/MarkdownExport'
import FileName, { splitName, type TitleEdit } from './ui/FileName'
import { autoCleanAssets, scheduleAssetMaintenance } from './io/assetMaintenance'
import WorkspaceSidebar, { type WorkspaceSelection } from './ui/WorkspaceSidebar'
import WorkspaceSelectionPreview from './ui/WorkspaceSelectionPreview'
import { appUpdate } from './io/appUpdate'
import WorkspaceResizeHandle, { initialWorkspaceWidth, narrowestWorkspace, widestWorkspace } from './ui/WorkspaceResizeHandle'
import PanelDivider from './ui/PanelDivider'

const SAVE_DEBOUNCE_MS = 800
const LARGE_DOC_SIZE = 100_000 // ProseMirror content size, available without serializing.
const LARGE_DOC_SAVE_DELAY_MS = 2_000
const LARGE_DOC_MAX_WAIT_MS = 15_000
// Decorations are rebuilt on every edit, and their cost grows quickly with the number of top-level blocks.
const GROUPED_DOC_BLOCKS = 1_000
const TITLE_SAVE_DELAY_MS = 700
const AUTO_SAVE_HINT_MS = 2200
const MARKDOWN_FILTERS = [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
const IMAGE_FILTERS = [{ name: t('Image'), extensions: IMAGE_EXTENSIONS }]

type Failure = 'Could not open' | 'Could not save' | 'Attachment operation failed' | 'Could not load workspace' | 'Copy failed' | 'Move failed' | 'Moved. Reopen the document.' | 'Import failed' | 'Delete failed' | 'Rename failed' | 'Renamed. Reopen the document.'

function nameOf(path: string) {
  return path.split(path.startsWith('/') ? '/' : '\\').at(-1) ?? path
}

function attachmentProgress(file: File | string, current = 1, total = 1) {
  const name = typeof file === 'string' ? nameOf(file) : file.name
  const mime = typeof file === 'string' ? '' : file.type
  const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
  const image = mime.startsWith('image/') || IMAGE_EXTENSIONS.includes(ext)
  // md_images::prepare only tries lossless repacking above the single-image limit.
  const largePng = typeof file !== 'string' && file.size > 8 * 1024 * 1024 &&
    (mime === 'image/png' || (!mime && ext === 'png'))
  const action = largePng ? t('Trying lossless compression') : image ? t('Processing image') : t('Importing attachment')
  return total > 1 ? `${action} · ${current}/${total}` : `${action}…`
}

function inWorkspace(path: string, root: string) {
  const sep = root.startsWith('/') ? '/' : '\\'
  return path.startsWith(root.endsWith(sep) ? root : root + sep)
}

function setEditable(handle: EditorHandle, editable: boolean) {
  if (!editable) closeEmptyContinuation(handle.editor.view)
  handle.editor.setEditable(editable, false)
  handle.editor.view.dom.setAttribute('aria-readonly', String(!editable))
}

const WechatPreview = lazy(() => import('./ui/WechatPreview'))
const loadResearch = () => import('./ui/ResearchPanels')
const ResearchPanels = lazy(loadResearch)

export default function App() {
  const restored = import.meta.env.DEV ? developmentSession.snapshot : undefined
  const desktop = isTauri()
  const news = desktop && dailyNews.enabled ? createDailyNews() : undefined
  const xBriefs = news ? createXBriefs(news.session) : undefined
  const aiSession = desktop ? news?.session ?? createAiSession() : undefined
  const reader = aiSession ? createReader(aiSession) : undefined
  const newsUnread = () => news?.unread() || xBriefs?.unread()
  const mac = desktop && /Mac OS X/u.test(navigator.userAgent)
  const canCopyImage = desktop || (typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write)
  let handle: EditorHandle | undefined
  let workspaceSlot: HTMLDivElement | undefined
  let sidebarToggle: HTMLButtonElement | undefined
  let aiToggle: HTMLButtonElement | undefined
  const aiHistoryByDocument = new Map<string, AiConversationHistory>()
  // Documents the AI is working for. Their sidebar stays alive while another document is open.
  const [aiWorking, setAiWorking] = createSignal<readonly string[]>([])
  const aiStops = new Map<string, () => void>()
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let saveDeadlineTimer: ReturnType<typeof setTimeout> | undefined
  let autoSaveHintTimer: ReturnType<typeof setTimeout> | undefined
  let mediaCopyTimer: ReturnType<typeof setTimeout> | undefined
  let mediaCopyId = 0
  let savedDoc: Node | undefined = restored?.savedDoc
  // The selected path changes before the editor has finished loading its contents.
  let loadedPath = restored?.loadedPath ?? restored?.diskVersion?.path ?? null
  let editedDoc: Node | undefined = restored?.editedDoc
  let writer: Promise<boolean> | undefined = restored?.writer
  // Version of the open file as last read or written by the editor; anything else on disk is an external edit.
  let diskVersion: { path: string; version: string } | undefined = restored?.diskVersion
  let diskCheckTimer: ReturnType<typeof setTimeout> | undefined
  let checkingDisk = false
  let titleTimer: ReturnType<typeof setTimeout> | undefined
  let titleWrite: Promise<boolean> | undefined
  let titleDue = false
  let busy = false
  let cancelLoad = false
  let openingPath: string | undefined
  let openingTask: Promise<boolean> | undefined
  let disposed = false
  let developmentPreparing: string | undefined
  let loadBefore: { path: string | null; state: EditorState; readonly: boolean; emptyAfterDeletion: boolean; scrollTop: number } | undefined
  if (writer) {
    const pending = writer
    void pending.then(() => { if (writer === pending) writer = undefined })
  }

  const [path, setPath] = createSignal<string | null>(restored?.path ?? null)
  const [readonly, setReadonly] = createSignal(restored?.readonly ?? false)
  const [loading, setLoading] = createSignal(false)
  // EditorShell hands over its word count reader when it mounts (a setup write, on purpose).
  // (Wrapped: Solid 2 reads a function given to createSignal as a computation.)
  const [wordCount, setWordCount] = createSignal<{ read: () => number }>({ read: () => 0 }, { ownedWrite: true })
  const [exportStatus, setExportStatus] = createSignal('')
  const [gallery, setGallery] = createSignal<GalleryControl>()
  const [galleryTools, setGalleryTools] = createSignal<HTMLElement>()
  // Only an open encrypted note tells that it is a gallery. The list goes on showing it afterwards.
  const sealedGalleriesKey = 'onebox:sealed-galleries'
  const [sealedGalleries, setSealedGalleries] = createSignal<readonly string[]>((() => {
    try { const saved: unknown = JSON.parse(localStorage.getItem(sealedGalleriesKey) ?? '[]'); return Array.isArray(saved) ? saved.filter(file => typeof file === 'string') : [] }
    catch { return [] }
  })())
  const shownAsGallery = (entry: WorkspaceEntry) => entry.path === path() && !loading() && gallery() ? !!gallery()!.layout()
    : isSealed(entry.path) ? sealedGalleries().includes(entry.path) : !!entry.gallery
  createEffect(() => [path(), !loading() && gallery() ? !!gallery()!.layout() : undefined] as const, ([file, shown]) => {
    if (!file || shown === undefined || !isSealed(file)) return
    const known = untrack(sealedGalleries)
    if (known.includes(file) === shown) return
    const next = shown ? [...known, file] : known.filter(other => other !== file)
    setSealedGalleries(next)
    try { localStorage.setItem(sealedGalleriesKey, JSON.stringify(next)) } catch { /* This session only. */ }
  })
  createEffect(path, () => { setExportStatus('') })
  const [saving, setSaving] = createSignal(false)
  const [autoSaveHint, setAutoSaveHint] = createSignal(false)
  const [workspace, setWorkspace] = createSignal<WorkspaceRoot | undefined>(restored?.workspace)
  const [preview, setPreview] = createSignal<PreviewEntry | undefined>(restored?.preview)
  const [emptyAfterDeletion, setEmptyAfterDeletion] = createSignal(restored?.emptyAfterDeletion ?? false)
  const folderFor = (file: string) => workspaceFolderFor(workspace(), file)
  const [pendingOpen, setPendingOpen] = createSignal<{ entry: WorkspaceEntry; root: string }>()
  const [pickedDocument, setPickedDocument] = createSignal<WorkspaceEntry>()
  const [restoringWorkspace, setRestoringWorkspace] = createSignal(desktop && !restored)
  const [sidebarVisible, setSidebarVisible] = createSignal(restored?.sidebarVisible ?? true)
  const [titleBarButtonCenter, setTitleBarButtonCenter] = createSignal<string>()
  const [wechat, setWechat] = createSignal<{ path: string; doc: Node }>()
  const navigation = createResearchNavigation()
  const panelOpen = () => navigation.view() !== undefined
  const [researchOpened, setResearchOpened] = createSignal(false)
  const [sourceNote, setSourceNote] = createSignal<string>()
  const splitSearch = () => navigation.view() === 'search' && !!sourceNote() && sourceNote() === path() && !preview()
  const shareKey = 'onebox:research-note-share'
  let notePane!: HTMLDivElement
  let startWidth = 0
  let splitWidth = 0
  let savedShare = 0
  try { savedShare = Number(localStorage.getItem(shareKey)) } catch { /* Use the default split. */ }
  const [noteShare, setNoteShare] = createSignal(savedShare >= 0.25 && savedShare <= 0.7 ? savedShare : 1 / 2.85)
  const resizeNote = (dragging: boolean) => {
    if (dragging) {
      startWidth = notePane.getBoundingClientRect().width
      splitWidth = notePane.parentElement!.getBoundingClientRect().width
    } else {
      try { localStorage.setItem(shareKey, String(noteShare())) } catch { /* Keep the session split. */ }
    }
  }
  let insertingClip = false
  const [researchActivity, setResearchActivity] = createSignal<ResearchActivity>()
  const researchBusy = () => researchActivity() === 'running' || researchActivity() === 'login'
  const researchLabel = () => {
    switch (researchActivity()) {
      case 'running': return t('Searching…')
      case 'login': return t('Sign in to continue research')
      case 'ready': return t('Search complete')
      case 'summary': return t('No matches found.')
      case 'failed': return t('Research interrupted')
      default: return 'Research'
    }
  }
  const ResearchMark = () => <span class="research-dot" data-state={researchActivity()} aria-hidden="true">
    <Show when={researchActivity() === 'ready'}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="7.5" fill="currentColor" />
        <path d="m4.4 8.1 2.4 2.4 4.9-5" stroke="var(--ob-bg)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </Show>
  </span>
  const [noticeVisible, setNoticeVisible] = createSignal(false)
  let quietSearch = false
  const searchActivity = (activity?: ResearchActivity, quiet = false) => {
    if (activity === 'running') quietSearch = quiet
    setResearchActivity(activity)
  }
  createEffect(researchActivity, activity => {
    setNoticeVisible(!quietSearch && !!activity && activity !== 'running')
    if (activity === 'ready' || activity === 'summary' || activity === 'failed') {
      const timer = setTimeout(() => setNoticeVisible(false), 8000)
      return () => clearTimeout(timer)
    }
  })
  // The side browser: a page opened from a document link, with the link's text while it still exists.
  const [browser, setBrowser] = createSignal<{ request: BrowserRequest; source?: string }>()
  createEffect(() => [path(), loading(), preview(), sourceNote()] as const, ([current, opening, entry, note]) => {
    if (!insertingClip && (note !== current || entry || opening)) navigation.close()
  })
  createEffect(() => [path(), loading(), preview()] as const, () => {
    setWechat(undefined)
    // The page stays when the document changes; it no longer points back into this document.
    setBrowser((current) => current && { request: current.request })
  })
  const [aiOpen, setAiOpen] = createSignal(false)
  const [aiQuote, setAiQuote] = createSignal<{ path: string; reference: AiReference | null }>()
  const [sidebarWidth, setSidebarWidth] = createSignal(initialWorkspaceWidth())
  const [resizingSidebar, setResizingSidebar] = createSignal(false)
  const [workspaceRevision, setWorkspaceRevision] = createSignal(0)
  // The sidebar clears it when it unmounts (a cleanup write, on purpose).
  const [workspaceSelection, setWorkspaceSelection] = createSignal<WorkspaceSelection | undefined>(undefined, { ownedWrite: true })
  const [selectionFilePreviewOpen, setSelectionFilePreviewOpen] = createSignal(false)
  const [selectionReset, setSelectionReset] = createSignal(0)
  const [workspaceReveal, setWorkspaceReveal] = createSignal<string>()
  const [workspaceMoving, setWorkspaceMoving] = createSignal(false)
  const [dragHasDirectory, setDragHasDirectory] = createSignal(false)
  const [sidebarDrop, setSidebarDrop] = createSignal<'entry' | 'background'>()
  let dragSequence = 0
  const rootDrop = () => dragHasDirectory() && sidebarDrop()
    ? sidebarDrop() === 'background' ? 'active' : 'available' : undefined
  const [importTarget, setImportTarget] = createSignal<string>()
  const [workspaceImporting, setWorkspaceImporting] = createSignal(false)
  const [importMessage, setImportMessage] = createSignal<string>()
  const [attachmentMessage, setAttachmentMessage] = createSignal<string>()
  const showAttachmentHint = createLoadingHint(() => !!attachmentMessage())
  const [mediaCopyMessage, setMediaCopyMessage] = createSignal<string>()
  const [failure, setFailure] = createSignal<string>()
  /** Path of the open document when it changed on disk while it had unsaved edits. */
  const [externalChange, setExternalChange] = createSignal<string>()
  // Solid batches signal writes, so file logic reads this copy instead of the signal.
  let conflictPath: string | undefined
  const markExternalChange = (target?: string) => {
    conflictPath = target
    setExternalChange(target)
  }
  const [titleDraft, setTitleDraft] = createSignal<{ entry: WorkspaceEntry; stem: string; error?: string }>()
  const [workspaceRename, setWorkspaceRename] = createSignal<{ source: string; destination: string; name: string }>()
  const activeFile = () => preview()?.path ?? (emptyAfterDeletion() ? null : path())
  const [linkHistory, setLinkHistory] = createSignal<{
    source: string; target: string; scrollTop: number; selection: ReturnType<Selection['toJSON']>
  }[]>([])
  const returnLink = () => {
    const last = linkHistory().at(-1)
    return last?.target === activeFile() ? last : undefined
  }
  const selectionPreview = () => {
    const selection = workspaceSelection()
    return selection?.showOverview() ? selection : undefined
  }
  const openingEntry = () => {
    const entry = pendingOpen()?.entry ?? pickedDocument()
    return entry?.path === activeFile() ? undefined : entry
  }
  const fileBackAction = (file?: string | null) => {
    const link = returnLink()
    if (link && link.target === file && !openingEntry() && !loading() && !selectionPreview()) {
      return { name: nameOf(link.source), activate: returnToLink }
    }
  }
  const loadingStatus = createLoadingHint(() => !!openingEntry() || loading())
  createEffect(() => [titleDraft(), activeFile()] as const, ([draft, active]) => {
    if (draft?.error && draft.entry.path !== active) setTitleDraft(undefined)
  })
  const sidebarLabel = () => sidebarVisible() ? t('Hide sidebar') : t('Show sidebar')
  const toggleSidebar = () => {
    if (sidebarVisible() && workspaceSlot?.contains(document.activeElement)) {
      sidebarToggle?.focus({ preventScroll: true })
    }
    showSidebar(!sidebarVisible())
  }

  if (mac) onSettled(() => enableWindowDrag(document, area => invoke('arm_window_drag', { area })))

  // The columns and who gives way when there is no room: see core/columns.ts.
  const windowGrowth = desktop ? createWindowGrowth(mac ? (x, width) => invoke('place_window', { x, width }) : undefined) : undefined
  // WeChat slides over any part of the document that cannot fit next to the phone preview.
  const [wechatMain, setWechatMain] = createSignal<number>()
  const [wechatReveal, setWechatReveal] = createSignal<number>()
  const slideWechat = (closing: boolean, distance = wechatWidth) => {
    const drawer = document.querySelector<HTMLElement>('.wechat-drawer')
    if (!drawer?.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const animation = drawer.animate([{ transform: `translateX(${distance}px)` }, { transform: 'translateX(0)' }],
      { duration: 220, easing: 'cubic-bezier(0.2, 0.75, 0.25, 1)', direction: closing ? 'reverse' : 'normal', fill: closing ? 'forwards' : 'backwards' })
    return within(animation.finished.catch(() => {}), 300)
  }
  const [sidePin, setSidePin] = createSignal<number>()
  // Holds document and panel at their width while the window follows a divider or the workspace slides.
  const [contentHold, setContentHold] = createSignal<number>()
  const [firstSliding, setFirstSliding] = createSignal(false)
  const [sideInstant, setSideInstant] = createSignal(false)
  // The width the reader gave the document, also while the screen has no room for it.
  let documentWidth = untrack(() => savedDocumentWidth() ?? Math.max(1, window.innerWidth - (sidebarVisible() ? sidebarWidth() : 0)))
  // How much wider the window is while subscriptions are open, for an article beside its list or by hand. It never
  // counts as the document's own width.
  let readerExtra = 0
  let sideSwitching: Promise<void> | undefined
  const widthOf = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().width ?? 0
  const firstWidth = () => desktop && sidebarVisible() ? sidebarWidth() : 0
  const sideSelectors = { ai: '#onebox-ai-sidebar', wechat: '.wechat-panel', browser: '.browser-panel' }
  const sidePanel = (side: Side) => document.querySelector<HTMLElement>(sideSelectors[side])
  createEffect(() => aiOpen() || !!wechat() || !!browser(), (open) => {
    // Panels also close outside switchSide (another document, a removed root).
    if (!open && !sideSwitching) {
      if (untrack(sidePin) !== undefined) void arrange(undefined, () => {})
      setSidePin(undefined)
    }
  })

  // Resizes by the window's edge belong to the last column. Our own ones, and those of full screen, do not count.
  let arranging = 0
  let quietUntil = 0
  let layoutWork: Promise<unknown> = Promise.resolve()
  /** Makes the window as wide as its columns, after `show` changed which are open. */
  const arrange = (side: Side | undefined, show: () => void, moving?: 'first' | 'side' | 'reader', animated = true) => {
    const run = async () => {
      if (disposed) return
      arranging++
      try {
        // Without the AI sidebar the window is narrower by that column. The document stays as wide as it is, even
        // if it had to give way before: taking the free space would undo the closing.
        const shown = !side && aiOpen() ? Math.min(widthOf('.editor-document-main'), aiDocumentLimit() ?? Infinity) : 0
        const first = firstWidth()
        const wanted = side ? savedSideWidth(side) : 0
        const openingWechat = side === 'wechat' && !wechat()
        const closingWechat = !side && !!wechat()
        const main = openingWechat ? widthOf('.editor-document-main') || documentWidth
          : side === 'wechat' || closingWechat ? wechatMain() ?? documentWidth : shown || documentWidth + (side ? 0 : readerExtra)
        if (openingWechat) setWechatMain(main)
        // A window that does not answer must not keep the columns from opening, now or later.
        const overlay = (openingWechat || closingWechat) && splitSearch()
        const frames = windowGrowth && !overlay ? await within(windowGrowth.plan(first + main + wanted).catch(() => undefined), 1000) : undefined
        // A full-screen window cannot get narrower. The width chosen for the others still holds then.
        if (shown && frames) {
          documentWidth = shown
          saveDocumentWidth(shown)
        }
        const widths = share(frames?.width ?? window.innerWidth, first, main, wanted)
        const moves = frames && (frames.from.width !== frames.to.width || frames.from.x !== frames.to.x)
        if (moves) {
          if (openingWechat || closingWechat) {
            const expanded = openingWechat ? frames.width : window.innerWidth
            setWechatReveal(Math.max(0, expanded - first - wechatWidth))
          }
          if (moving === 'first') {
            // The workspace fills what the window has left, so that it slides like a drawer.
            setContentHold(widths.document + widths.side)
            setFirstSliding(true)
          }
          // The panel is as wide as it is going to be at once, and the edge of the window uncovers it.
          if (moving === 'reader') setContentHold(widths.document)
          setSideInstant(true)
          setSidePin(widths.document)
          if (side) show()
          const overlap = main - (wechatReveal() ?? main)
          if (overlap > 0) flushSolid()
          await Promise.all([
            moving === 'reader' && glide ? glide(frames.to)
              : within(windowGrowth!.animate(frames.from, frames.to, animated ? 200 : 0).catch(() => {}), 1000),
            overlap > 0 && slideWechat(closingWechat, overlap),
          ])
          if (!side) show()
        } else {
          if (closingWechat) await slideWechat(true)
          show()
          if (openingWechat) {
            flushSolid()
            await slideWechat(false)
          }
        }
        setSidePin(side ? widths.document : undefined)
        setFirstSliding(false)
        setContentHold(undefined)
        if (moves) setTimeout(() => setSideInstant(false), 100)
      } finally {
        setWechatReveal(undefined)
        arranging--
        quietUntil = performance.now() + 250
      }
    }
    const work = layoutWork.then(run, run)
    layoutWork = work
    return work
  }
  /** Changes the width of the window in one movement of the system's own, which stays even while the page is busy. */
  const glide = mac ? async ({ x, width }: { x: number; width: number }) => {
    const animated = document.visibilityState === 'visible' && !matchMedia('(prefers-reduced-motion: reduce)').matches
    const moved = await within(invoke<boolean>('glide_window', { x, width, animated }).catch(() => false), 1000)
    if (moved && animated) await new Promise(resolve => setTimeout(resolve, 280))
  } : undefined
  let wasReading = false
  createEffect(() => navigation.view() === 'reader', reading => {
    reader?.show(reading)
    if (reading === wasReading) return
    wasReading = reading
    if (reading) return
    // The document is as wide as before at once, so that it does not move while the window goes back around it.
    if (readerExtra && !untrack(currentSide)) setContentHold(documentWidth)
    readerExtra = 0
    // A side panel opened instead has arranged the width by itself.
    void layoutWork.then(async () => {
      if (untrack(navigation.view) !== 'reader' && !currentSide()) await arrange(undefined, () => {}, 'reader')
    })
  })
  /** Makes room for an article beside its list, as far as the screen allows. */
  const widenReader = async (by: number) => {
    if (currentSide() || by <= 0) return
    readerExtra = Math.max(0, window.innerWidth - firstWidth() - documentWidth + by)
    await arrange(undefined, () => {}, 'reader')
    // No more than there was room for, so that it does not come back as a jump later.
    readerExtra = Math.max(0, window.innerWidth - firstWidth() - documentWidth)
  }
  const showSidebar = (visible: boolean) => {
    if (visible === sidebarVisible()) return
    if (desktop) {
      // At once, so that the other columns do not move before the window has answered.
      setContentHold(Math.max(1, window.innerWidth - firstWidth()))
      setFirstSliding(true)
    }
    setSidebarVisible(visible)
    if (desktop) void arrange(currentSide(), () => {}, 'first')
  }

  const columns = (): Columns => {
    const side = currentSide()
    const last = side ? sidePanel(side)?.getBoundingClientRect().width ?? 0 : 0
    return { first: firstWidth(), document: widthOf('.editor-document-main') || Math.max(0, window.innerWidth - firstWidth() - last), side: last }
  }
  type Held = Awaited<ReturnType<NonNullable<typeof windowGrowth>['hold']>>
  let divider: { start: Columns; from: number; held?: Held; last?: () => void } | undefined
  /** A divider was taken or let go. Until the window answers, its size counts as fixed. */
  const holdDivider = (taken: boolean) => {
    if (taken) {
      const { first, document: shown } = columns()
      const side = currentSide()
      // The pointer moves the divider from where it is. Everything else aims at the widths that were chosen.
      const drag: NonNullable<typeof divider> = { from: shown, start: { first, document: documentWidth + (side ? 0 : readerExtra), side: side ? savedSideWidth(side) : 0 } }
      divider = drag
      arranging++
      void windowGrowth?.hold().then(held => { drag.held = held; if (divider === drag) drag.last?.() }, () => {})
      return
    }
    const drag = divider
    divider = undefined
    if (!drag) return
    void (drag.held?.settled() ?? Promise.resolve()).then(() => {
      arranging--
      quietUntil = performance.now() + 250
      if (!divider) setContentHold(undefined)
    })
  }
  const roomFor = (held?: Held) => held ?? { most: window.innerWidth, fixed: true }
  const resizeFirst = (width: number) => {
    const drag = divider
    if (!drag) { setSidebarWidth(Math.round(Math.max(narrowestWorkspace, Math.min(widestWorkspace, width)))); return }
    drag.last = () => {
      const next = dragFirst(drag.start, width, roomFor(drag.held), narrowestWorkspace, widestWorkspace)
      setSidebarWidth(next.first)
      setContentHold(next.content)
      if (drag.start.side) setSidePin(next.document)
      drag.held?.resize(next.window)
    }
    drag.last()
  }
  // The browser reports how far its edge moved left. That is what the document loses.
  const resizeSideBy = (delta: number) => {
    const drag = divider
    if (!drag) return
    drag.last = () => {
      const next = dragDocument(drag.start, drag.from - delta, roomFor(drag.held))
      setSidePin(next.document)
      setContentHold(next.content)
      documentWidth = next.document
      saveDocumentWidth(next.document)
      drag.held?.resize(next.window)
    }
    drag.last()
  }
  // Keep the reading width across successive drags. Space released by AI becomes right margin.
  const [aiDocumentLimit, setAiDocumentLimit] = createSignal<number>()
  const [aiWidth, setAiWidth] = createSignal(savedSideWidth('ai'))
  let aiDrag: { room: number; side: number; main: number; width?: number } | undefined
  createEffect(() => aiOpen() && !aiAllowed(), close => { if (close) void switchSide(undefined, () => { setAiOpen(false); setWechat(undefined) }) })
  createEffect(aiOpen, open => {
    if (!open) {
      aiDrag = undefined
      setAiDocumentLimit(undefined)
    }
  })
  const holdAiDivider = (taken: boolean) => {
    if (taken) {
      const { document: main, side } = columns()
      aiDrag = { room: widthOf('.editor-document'), side, main: Math.min(main, aiDocumentLimit() ?? main) }
    } else {
      if (aiDrag?.width !== undefined) saveSideWidth('ai', aiDrag.width)
      aiDrag = undefined
    }
  }
  const resizeAiBy = (delta: number) => {
    if (!aiDrag?.room) return
    const next = dragAi(aiDrag.room, aiDrag.side + delta)
    if (next.document !== undefined) {
      setAiDocumentLimit(aiDrag.main)
      setSidePin(next.document)
    }
    setAiWidth(next.side)
    aiDrag.width = next.side
  }
  if (desktop) {
    // The window opens as wide as the columns were left.
    onSettled(() => { if (!aiOpen()) void arrange(undefined, () => {}, undefined, false) })
    let timer: ReturnType<typeof setTimeout> | undefined
    const resized = () => {
      if (arranging || performance.now() < quietUntil) return
      clearTimeout(timer)
      timer = setTimeout(() => void (windowGrowth?.keepsSize() ?? Promise.resolve(true)).catch(() => true).then(fixed => {
        if (fixed || disposed || arranging) return
        const { document: main, side: last } = columns()
        const side = currentSide()
        if (side && side !== 'wechat') {
          saveSideWidth(side, last)
          if (side === 'ai') setAiWidth(last)
        } else if (navigation.view() === 'reader') readerExtra = main ? main - documentWidth : 0
        else if (main) { documentWidth = main; saveDocumentWidth(main) }
      }), 300)
    }
    window.addEventListener('resize', resized)
    onCleanup(() => { clearTimeout(timer); window.removeEventListener('resize', resized) })
  }
  const currentSide = (): Side | undefined => aiOpen() ? 'ai' : wechat() ? 'wechat' : browser() ? 'browser' : undefined
  const switchSide = (next: Side | undefined, show: () => void) => {
    // Finish the native resize before doing the next one. Keep the latest queued
    // request, including a send-to-AI while the drawer is still closing.
    const file = path()
    const run = async () => {
      if (disposed || sideSwitching !== pending || (next && file !== path())) return
      const current = currentSide()
      if (current === next) return show()
      await arrange(next, () => {
        if (!disposed && (!next || file === path())) show()
      }, 'side')
    }
    const pending: Promise<void> = (sideSwitching ?? Promise.resolve()).then(run, run)
    sideSwitching = pending
    const clear = () => { if (sideSwitching === pending) sideSwitching = undefined }
    void pending.then(clear, clear)
    return pending
  }
  /** No AI gets to see an encrypted note. */
  const aiAllowed = () => !isSealed(path() ?? '')
  const openAi = () => {
    if (!path() || preview() || !aiAllowed()) return
    if (aiOpen()) {
      sidePanel('ai')?.querySelector<HTMLTextAreaElement>('.ai-compose textarea')?.focus({ preventScroll: true })
      if (!sideSwitching) return
    }
    void switchSide('ai', () => {
      setWechat(undefined)
      setBrowser(undefined)
      setAiOpen(true)
    })
  }
  const openWechat = () => {
    if (!handle || !path()) return
    const snapshot = () => handle && path() ? { path: path()!, doc: documentWithoutEmptyContinuation(handle.editor.state) } : undefined
    if (!sideSwitching && !aiOpen() && wechat()) {
      setWechat(snapshot())
      return
    }
    void switchSide('wechat', () => {
      setAiOpen(false)
      setBrowser(undefined)
      setWechat(snapshot())
    })
  }
  const sideBrowserAvailable = mac
  createEffect(panelOpen, open => {
    if (!open) {
      setSourceNote(undefined)
    }
  })
  const toggleSearch = (entry: 'home' | 'results') => {
    if (browser()) closeBrowser()
    setResearchOpened(true)
    if (!researchBusy()) setResearchActivity(undefined)
    if (navigation.view() === 'search') navigation.close()
    else navigation.search(entry)
  }
  const toggleNews = () => {
    if (browser()) closeBrowser()
    setResearchOpened(true)
    if (navigation.view() === 'news') navigation.close()
    else navigation.news(navigation.request())
  }
  const toggleReader = () => {
    if (browser()) closeBrowser()
    setResearchOpened(true)
    if (navigation.view() === 'reader') navigation.close()
    else navigation.reader()
  }
  let browserRequests = 0
  /** Opens a web page in the side browser; `from` is the document link it came from, if any. */
  const openBrowser = (url: string, from?: number) => {
    const view = handle?.editor.view
    const source = view && from !== undefined && !view.isDestroyed ? linkRangeAt(view.state, from) : undefined
    if (view && !view.isDestroyed) setBrowserSource(view, source ?? null)
    const label = source && view ? view.state.doc.textBetween(source.from, source.to).trim() || source.href : undefined
    const next = { request: { url, id: ++browserRequests }, source: label }
    if (!sideSwitching && browser() && !aiOpen() && !wechat()) {
      setBrowser(next)
      return
    }
    void switchSide('browser', () => {
      setAiOpen(false)
      setWechat(undefined)
      setBrowser(next)
    })
  }
  const clearBrowserSource = () => {
    const view = handle?.editor.view
    if (view && !view.isDestroyed) setBrowserSource(view, null)
  }
  const closeBrowser = () => {
    void switchSide(undefined, () => {
      setBrowser(undefined)
      clearBrowserSource()
    })
  }
  const revealSource = () => {
    const view = handle?.editor.view
    if (!view || view.isDestroyed || !revealBrowserSource(view)) setBrowser((current) => current && { request: current.request })
  }
  const closeWechat = () => {
    void switchSide(undefined, () => setWechat(undefined)).then(() => {
      document.querySelector<HTMLButtonElement>('.markdown-export-trigger')?.focus()
    })
  }

  const sendToAiSidebar = (range?: Range, kind: 'selection' | 'block' = 'selection') => {
    // The same as the AI button. Only a selection goes along.
    openAi()
    const document = path()
    const editor = handle?.editor
    if (!document || !editor || !range || preview() || loading()) return
    const reference = captureAiReference(editor, kind, nameOf(document), range)
    if (reference) setAiQuote({ path: document, reference })
  }
  const consumeAiQuote = () => {
    const request = untrack(aiQuote)
    queueMicrotask(() => setAiQuote((current) => current === request ? undefined : current))
  }
  const closeAi = () => {
    if (!aiOpen()) return
    void switchSide(undefined, () => setAiOpen(false)).then(() => {
      if (!aiOpen() && aiToggle?.isConnected) aiToggle.focus({ preventScroll: true })
    })
  }
  const aiHistory = (file: string) => {
    const previous = aiHistoryByDocument.get(file)
    if (previous) return previous
    const history: AiConversationHistory = { active: 0, next: 0, conversations: [] }
    aiHistoryByDocument.set(file, history)
    return history
  }
  const pickAiReference = async (): Promise<AiReference | undefined> => {
    const document = await open({ multiple: false, filters: MARKDOWN_FILTERS, defaultPath: workspace()?.root })
    if (typeof document !== 'string') return
    if (document === path() && handle) return captureAiReference(handle.editor, 'page', nameOf(document))
    const text = await tauriFileSystem.readText(document)
    if (!text.trim()) throw new Error(t('This Markdown file has no text to quote.'))
    return {
      label: nameOf(document), text: text.slice(0, 24_000), external: true,
      shortened: text.length > 24_000 ? true : undefined,
    }
  }

  const editorIsEditable = () => !developmentPreparing && !emptyAfterDeletion() && (!desktop || (!!path() && !readonly()))

  const clearSaveTimers = () => {
    clearTimeout(saveTimer)
    clearTimeout(saveDeadlineTimer)
    saveTimer = undefined
    saveDeadlineTimer = undefined
  }

  const knownVersion = (target: string) => diskVersion?.path === target ? diskVersion.version : undefined

  /** Writes the document unless the file changed outside the editor; `overwrite` skips that check. */
  const writeDocument = async (target: string, doc: Node, overwrite = false) => {
    if (loadBefore || !savedDoc || loadedPath !== target) {
      setFailure(t('Document not fully loaded. The original file was left unchanged.'))
      return false
    }
    const edited = editedDoc
    const expected = overwrite ? undefined : knownVersion(target)
    setSaving(true)
    try {
      const content = await serializeDocument(doc)
      // A placeholder or a failed render can leave an empty editor without an edit.
      if (!content.trim() && !edited?.eq(doc) && !doc.eq(savedDoc)) {
        setFailure(t('Empty editor detected. The original file was left unchanged.'))
        return false
      }
      const version = await desktopDocuments.write(target, content, expected)
      diskVersion = { path: target, version }
      savedDoc = doc
      if (conflictPath === target) markExternalChange(undefined)
      setFailure(undefined)
      return true
    } catch (error) {
      if (error instanceof ChangedOnDisk) markExternalChange(target)
      else setFailure(t('Could not save'))
      return false
    } finally {
      setSaving(false)
    }
  }

  const flush = async (): Promise<boolean> => {
    clearSaveTimers()
    // Waiting callers re-check the writer and the current document before starting a write.
    while (writer) {
      if (!await writer) return false
    }
    const target = path()
    if (!target || !handle || readonly()) return true
    // Keep both versions until the user chooses one in the external change notice.
    if (conflictPath === target) return false
    const doc = documentWithoutEmptyContinuation(handle.editor.state)
    if (savedDoc && doc.eq(savedDoc)) return true

    writer = writeDocument(target, doc)
    try {
      return await writer
    } finally {
      writer = undefined
    }
  }

  const onUpdate = (doc: Node, fromEdit = true) => {
    if (wechat() && handle) setWechat({ path: path()!, doc: documentWithoutEmptyContinuation(handle.editor.state) })
    // The source link was deleted: the page stays, the way back goes.
    if (browser()?.source && handle && !browserSource(handle.editor.state)) setBrowser((current) => current && { request: current.request })
    if (!path() || readonly() || loadBefore || path() !== loadedPath) return
    if (fromEdit) editedDoc = doc
    const large = doc.content.size >= LARGE_DOC_SIZE
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => void flush(), large ? LARGE_DOC_SAVE_DELAY_MS : SAVE_DEBOUNCE_MS)
    if (large && saveDeadlineTimer === undefined) {
      saveDeadlineTimer = setTimeout(() => void flush(), LARGE_DOC_MAX_WAIT_MS)
    }
  }

  const runFileAction = async (
    action: (editor: EditorHandle) => Promise<boolean>,
    error: Failure,
  ) => {
    if (busy || developmentPreparing || !handle) return false
    const editor = handle
    busy = true
    setEditable(editor, false)
    try {
      return await action(editor)
    } catch (cause) {
      setFailure(error === 'Attachment operation failed' ? String(cause instanceof Error ? cause.message : cause) : t(error))
      return false
    } finally {
      busy = false
      setAttachmentMessage(undefined)
      if (handle && !disposed && !handle.editor.isDestroyed) setEditable(handle, editorIsEditable())
      queueMicrotask(resumeFileActions)
    }
  }

  /** Whether encrypted notes can be read at the moment, and so can be locked. */
  const [vaultOpen, setVaultOpen] = createSignal(false)
  const openVault = async (again = false) => {
    const open = await askVault(again, recoverPassword)
    if (open) setVaultOpen(true)
    return open
  }
  /** Opens a document. An empty quick note that is left this way goes away. */
  const readDocument = async (editor: EditorHandle, picked: string, reveal = true) => {
    const locked = isSealed(picked)
    if (locked && !await openVault()) return false
    let opened: boolean
    try {
      opened = await loadDocument(editor, picked, reveal)
    } catch (error) {
      // It was encrypted on a computer that had a password of its own.
      if (!locked || !needsUnlock(error) || !await openVault(true)) throw error
      opened = await loadDocument(editor, picked, reveal)
    }
    if (opened) {
      setLockedNote(undefined)
      await settleQuickNotes()
    }
    return opened
  }

  /** The encrypted note whose place is shown while it is locked. */
  const [lockedNote, setLockedNote] = createSignal<string>()
  /** Like `readDocument`, but a locked note shows that it is locked, and asks for the password only when the reader wants to unlock it. */
  const openDocument = async (editor: EditorHandle, target: string) => {
    if (!isSealed(target) || (await vault.status().catch(() => undefined))?.open) return readDocument(editor, target)
    if (!await flush() || disposed) return false
    releaseDocumentFocus(editor.editor.view.dom)
    setPath(null)
    // Whoever works on the note that was open takes its leave before the text goes.
    flushSolid()
    clearDocument(editor)
    setPreview(undefined)
    setEmptyAfterDeletion(true)
    setLockedNote(target)
    setFailure(undefined)
    await settleQuickNotes()
    return true
  }
  const unlockNote = async (note: string) => {
    try { if (await openVault()) openWorkspaceEntry(fileEntry(note)) }
    catch (error) { setFailure(String(error instanceof Error ? error.message : error)) }
  }
  /** Puts an encrypted note away and forgets the key. What was written is saved first: that needs no key. */
  const lockVault = async () => {
    setNoteSearch(undefined)
    const target = path()
    if (target && isSealed(target)) {
      let away = false
      for (let tries = 0; !away && tries < 40 && !disposed && path() === target; tries++) {
        away = await runFileAction(async editor => {
          if (!await flush()) return false
          aiHistoryByDocument.delete(target)
          clearDocument(editor)
          setEmptyAfterDeletion(true)
          setLockedNote(target)
          return true
        }, 'Could not save')
        if (!away) await new Promise(resolve => setTimeout(resolve, 250))
      }
    }
    await vault.lock().catch(() => {})
    setVaultOpen(false)
  }
  const sealNote = async (entry: WorkspaceEntry) => {
    const seal = !isSealed(entry.path)
    try {
      if (!seal && !await openVault()) return
      if (path() === entry.path && !await runFileAction(flush, 'Could not save')) return
      if (seal) {
        const contents = await vault.inspect(entry.path)
        const ready = await prepareSeal(contents, recoverPassword)
        if (!ready) return
        setVaultOpen(ready === 'open')
        if (!await confirmSeal(entry.name, contents)) return
      }
    } catch (error) {
      setFailure(String(error instanceof Error ? error.message : error))
      return
    }
    await runFileAction(async editor => {
      const active = path() === entry.path || lockedNote() === entry.path
      if (active && !await flush()) return false
      if (aiWorking().includes(entry.path)) throw new Error(t('The AI is working on this note. Try again when it is done.'))
      const target = await vault.seal(entry.path, seal)
      // What was said about it goes as well.
      aiHistoryByDocument.delete(entry.path)
      if (active) clearDocument(editor)
      setWorkspaceRename({ source: entry.path, destination: target, name: nameOf(target) })
      relocateOpenPaths(entry.path, target, false, null)
      refreshWorkspace()
      setFailure(undefined)
      if (active && await openDocument(editor, target)) setWorkspaceReveal(target)
      return true
    }, 'Attachment operation failed')
  }
  if (desktop) onSettled(() => {
    // It stays open when only the window is reloaded.
    void vault.status().then(state => { if (state?.open) setVaultOpen(true) }).catch(() => {})
    const idle = 5 * 60_000
    let used = Date.now()
    const touch = () => { used = Date.now() }
    const events = ['pointerdown', 'keydown', 'wheel'] as const
    for (const name of events) window.addEventListener(name, touch, { capture: true, passive: true })
    const lock = () => void lockVault()
    const timer = setInterval(() => {
      if (Date.now() - used < idle) return
      touch()
      void vault.status().then(({ open }) => { if (open) lock() }).catch(() => {})
    }, 15_000)
    // The screen was locked or the computer slept. The key is gone already.
    const stop = listen(vaultLocked, lock).catch(() => undefined)
    return () => {
      clearInterval(timer)
      for (const name of events) window.removeEventListener(name, touch, { capture: true })
      void stop.then(end => end?.())
    }
  })

  const settleQuickNotes = async () => {
    for (const note of quickNotes.waiting(path())) {
      const root = folderFor(note)
      // The answer of the AI is on its way to this path.
      if (!root || aiWorking().includes(note)) continue
      try {
        if (!await quickNotes.settle(root, note)) continue
        setLinkHistory(history => history.filter(link => link.source !== note && link.target !== note))
        refreshWorkspace()
      } catch (error) { console.warn('Empty quick note stays', error) }
    }
  }

  const loadDocument = async (editor: EditorHandle, picked: string, reveal: boolean) => {
    if (!openingPath || !reveal) cancelLoad = false
    if (!await flush() || cancelLoad) return false
    setLoading(true)
    const { view } = editor.editor
    const previous = view.state
    const previousPath = path()
    const previousPreview = preview()
    const previousEmpty = emptyAfterDeletion()
    loadBefore = { path: previousPath, state: previous, readonly: readonly(), emptyAfterDeletion: previousEmpty,
      scrollTop: view.dom.closest('.editor-scroll')?.scrollTop ?? 0 }
    let session: number | undefined
    try {
      const start = await desktopDocuments.open(picked)
      session = start.id
      if (cancelLoad || disposed) return false
      if (picked !== previousPath || (previousPreview && reveal)) releaseDocumentFocus(view.dom)
      setPath(picked)
      if (reveal) {
        setPreview(undefined)
        setEmptyAfterDeletion(false)
      }
      flushSolid()
      editor.loadBlocks(start.blocks, start.total >= GROUPED_DOC_BLOCKS, { gallery: start.gallery ?? null })
      editor.refreshImages()
      let count = start.blocks.length
      let limit = 192
      while (count < start.total) {
        const blocks = await desktopDocuments.next(start.id, limit)
        if (!blocks.length) throw new Error('Incomplete Markdown document')
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
        if (cancelLoad || disposed) {
          if (disposed) return false
          setPath(previousPath)
          if (reveal) {
            setPreview(previousPreview)
            setEmptyAfterDeletion(previousEmpty)
          }
          flushSolid()
          editor.restoreState(previous)
          editor.refreshImages()
          return false
        }
        const before = performance.now()
        editor.appendBlocks(blocks)
        count += blocks.length
        const duration = Math.max(1, performance.now() - before)
        limit = Math.round(Math.min(512, Math.max(48, limit * Math.min(1.33, 7 / duration))))
      }
      savedDoc = editor.editor.state.doc
      loadedPath = picked
      editedDoc = undefined
      diskVersion = { path: picked, version: start.version }
      markExternalChange(undefined)
      setReadonly(start.readonly)
      setFailure(undefined)
      return true
    } catch (error) {
      if (disposed) return false
      setPath(previousPath)
      if (reveal) {
        setPreview(previousPreview)
        setEmptyAfterDeletion(previousEmpty)
      }
      flushSolid()
      editor.restoreState(previous)
      editor.refreshImages()
      throw error
    } finally {
      if (session !== undefined) void desktopDocuments.release(session).catch(() => {})
      setLoading(false)
      loadBefore = undefined
    }
  }

  /** Reloads the open document from disk, discarding unsaved edits and keeping the caret and scroll position. */
  const reloadFromDisk = (target: string) => runFileAction(async (editor) => {
    if (path() !== target) return true
    const view = editor.editor.view
    const scroller = view.dom.closest('.editor-scroll')
    const scrollTop = scroller?.scrollTop ?? 0
    const selection = view.state.selection.toJSON()
    clearSaveTimers()
    while (writer) await writer
    // Mark the current content as saved so loading does not write it back first.
    savedDoc = documentWithoutEmptyContinuation(view.state)
    markExternalChange(undefined)
    if (!await readDocument(editor, target, false)) return false
    try {
      view.dispatch(view.state.tr.setSelection(Selection.fromJSON(view.state.doc, selection)))
    } catch { /* The external edit removed the old position. */ }
    requestAnimationFrame(() => { if (scroller) scroller.scrollTop = scrollTop })
    return true
  }, 'Could not open')

  const keepLocalVersion = (target: string) => runFileAction(async (editor) => {
    if (path() !== target) return true
    clearSaveTimers()
    while (writer) await writer
    return writeDocument(target, documentWithoutEmptyContinuation(editor.editor.state), true)
  }, 'Could not save')

  const scheduleDiskCheck = (delay = 150) => {
    clearTimeout(diskCheckTimer)
    diskCheckTimer = setTimeout(() => void checkDisk(), delay)
  }

  /** Compares the open file with the version the editor knows and syncs an external edit. */
  const checkDisk = async () => {
    const target = path()
    if (!desktop || disposed || !target || conflictPath === target) return
    if (checkingDisk || busy || writer || loading()) return scheduleDiskCheck(400)
    checkingDisk = true
    try {
      const current = await desktopDocuments.version(target)
      // A removed or renamed file is handled by the workspace operations that caused it.
      if (disposed || path() !== target || current === null) return
      const known = knownVersion(target)
      if (!known) {
        diskVersion = { path: target, version: current }
        return
      }
      if (current === known) return
      // The editor's own save may still be finishing; look again once it settles.
      if (busy || writer || loading()) return scheduleDiskCheck(400)
      const doc = handle && documentWithoutEmptyContinuation(handle.editor.state)
      const unsaved = saveTimer !== undefined || !doc || !savedDoc || !doc.eq(savedDoc)
      if (unsaved) markExternalChange(target)
      else await reloadFromDisk(target)
    } catch { /* Checked again on the next file event or window focus. */ } finally {
      checkingDisk = false
    }
  }

  createEffect(() => desktop ? path() : null, (target) => {
    if (!target) return
    const separator = target.startsWith('/') ? '/' : '\\'
    const folder = target.slice(0, target.lastIndexOf(separator)) || separator
    const name = nameOf(target)
    let watching = true
    let stop: (() => Promise<void>) | undefined
    void desktopWorkspace.watchDirectories([folder], ({ paths, type }) => {
      if (!watching || (typeof type === 'object' && 'access' in type)) return
      if (!paths.length || paths.some((changed) => nameOf(changed) === name)) scheduleDiskCheck()
    }).then((unwatch) => {
      if (!watching) return unwatch()
      stop = unwatch
    }).catch(() => { /* Without a watcher, window focus still catches external edits. */ })
    // Learn the current version, or catch an edit made before the watcher started.
    scheduleDiskCheck()
    return () => {
      watching = false
      if (stop) void stop().catch(() => {})
    }
  })

  const revealLinkedFile = (file: string) => {
    const root = folderFor(file)
    if (root) {
      showSidebar(true)
      workspaceSelection()?.selectOnly(file)
      setWorkspaceReveal(file)
    } else {
      setWorkspaceReveal(undefined)
      setSelectionReset((version) => version + 1)
    }
  }

  createEffect(path, () => {
    mediaCopyId++
    clearTimeout(mediaCopyTimer)
    setMediaCopyMessage(undefined)
  }, { defer: true })

  const reportMediaCopy = async (label: string, copy: () => Promise<void>) => {
    const id = ++mediaCopyId
    clearTimeout(mediaCopyTimer)
    setMediaCopyMessage(t('Copying {0}…', label))
    let message: string
    let copied = true
    try {
      await copy()
      message = t('Copied {0}', label)
    } catch {
      copied = false
      message = t('Could not copy {0}', label)
    }
    if (disposed || id !== mediaCopyId) return copied
    setMediaCopyMessage(message)
    mediaCopyTimer = setTimeout(() => setMediaCopyMessage(undefined), 2500)
    return copied
  }

  const revealFile = (target: string) => {
    const root = folderFor(target)
    return desktopWorkspace.revealLocation(root && (root === target || inWorkspace(target, root)) ? root : undefined, target)
  }
  const mediaDetails = (media: MediaResource) => {
    const source = path()
    if (source) showMediaDetails(media, () => desktopAttachments.mediaDetails(source, media), revealFile)
  }
  const copyMedia = async (media: MediaResource, node?: JSONContent) => {
    const source = path()
    if (!source || source !== activeFile()) return false
    return reportMediaCopy(media.kind === 'image' ? t('Image') : t('Video file'), async () => {
      const stamp = await desktopAttachments.copyMedia(source, media)
      rememberMedia(node && { ...media, node, document: source, stamp })
    })
  }

  /** Puts back media copied or cut here just as it was shown, bringing its file along to another folder. */
  const pasteCopied = async (editor: EditorHandle, document: string, copied: CopiedMedia, range?: Range | 'end') => {
    const { schema, doc } = editor.editor.state
    let node = copied.node
    if (copied.file || (isRelativeResource(copied.href) && folderOf(copied.document) !== folderOf(document))) {
      const file = copied.file ?? folderOf(copied.document) + '/' + decodeURIComponent(copied.href)
      if (copied.kind === 'video') {
        const { href, poster } = await desktopAttachments.localVideo(document, file, crypto.randomUUID())
        node = videoParagraph({ ...markedVideo(schema.nodeFromJSON(node))!, href, poster })
      } else {
        const { href } = await desktopAttachments.import(document, file, documentImageReferences(doc))
        node = { ...node, attrs: { ...node.attrs, src: href } }
      }
    }
    const target = range === 'end' ? endOfDocument(doc) : range ?? editor.editor.state.selection
    if (!insertAttachmentBlocks(editor.editor, target, [copied.kind === 'image' ? { type: 'paragraph', content: [node] } : node])) return
    if (range === 'end') revealEnd(editor, copied.kind === 'image' || !!markedVideo(schema.nodeFromJSON(node))?.animated)
    else editor.editor.commands.focus(null, { scrollIntoView: false })
  }

  const copyPreview = (kind: 'math' | 'mermaid' | 'echarts', snapshot: () => Promise<Blob>) =>
    reportMediaCopy(kind === 'math' ? t('Equation image') : t('Diagram image'), () => {
      if (desktop) return snapshot().then(desktopAttachments.copyImage)
      // Keep the user gesture active while the PNG is being rendered.
      return navigator.clipboard.write([new ClipboardItem({ 'image/png': snapshot() })])
    })

  const followLink = (href: string, how?: LinkOpening) => {
    if (/^https?:\/\//i.test(href)) {
      if (sideBrowserAvailable && !how?.external) openBrowser(href, how?.from)
      else void desktopAttachments.openWeb(href).catch(() => setFailure(t('Could not open')))
      return
    }
    const source = path()
    if (!source || source !== activeFile()) return
    void runFileAction(async (editor) => {
      const view = editor.editor.view
      const scrollTop = view.dom.closest('.editor-scroll')?.scrollTop ?? 0
      const selection = view.state.selection.toJSON()
      const target = await desktopAttachments.open(source, href)
      if (!target || disposed || pendingOpen()) return true
      if (source !== target) {
        const entry = fileEntry(target)
        if (entry.markdown) {
          setPickedDocument(entry)
          try {
            if (!await readDocument(editor, target)) return false
          } finally { setPickedDocument(undefined) }
        } else {
          const root = folderFor(target)
          releaseDocumentFocus(view.dom)
          setPreview({ ...entry, workspaceRoot: root && inWorkspace(target, root) ? root : undefined })
        }
        setLinkHistory((stack) => [...(stack.at(-1)?.target === source ? stack : []),
          { source, target, scrollTop, selection }])
      }
      revealLinkedFile(target)
      setFailure(undefined)
      return true
    }, 'Could not open')
  }

  const returnToLink = async () => {
    if ((titleDraft() || titleWrite) && !await saveTitle()) return
    const last = returnLink()
    if (!last) return
    void runFileAction(async (editor) => {
      if (path() !== last.source && !await readDocument(editor, last.source)) return false
      setPreview(undefined)
      setLinkHistory((stack) => stack.slice(0, -1))
      revealLinkedFile(last.source)
      flushSolid()
      const view = editor.editor.view
      releaseDocumentFocus(view.dom)
      try {
        const selection = Selection.fromJSON(view.state.doc, last.selection)
        view.dispatch(view.state.tr.setSelection(selection))
      } catch { /* The source may have changed on disk since following the link. */ }
      const scroller = view.dom.closest('.editor-scroll')
      if (scroller) scroller.scrollTop = last.scrollTop
      setFailure(undefined)
      return true
    }, 'Could not open')
  }

  const openFile = async (folder?: string) => {
    let openedPath: string | undefined
    await runFileAction(async (editor) => {
      const picked = await open({ multiple: false, defaultPath: folder })
      if (typeof picked !== 'string') return true
      setSelectionReset((version) => version + 1)
      const root = folderFor(folder ?? picked)
      const entry = fileEntry(picked)
      if (folder && root) {
        const separator = folder.startsWith('/') ? '/' : '\\'
        const parent = picked.slice(0, picked.lastIndexOf(separator) + 1)
        const destination = folder.endsWith(separator) ? folder : folder + separator
        if (parent !== destination) {
          if (picked === path() && !await flush()) return false
          const [imported] = await importWorkspaceFiles(root, folder, [picked], true)
          openedPath = imported
          return !!imported
        }
      }
      if (entry.markdown) {
        setPickedDocument(entry)
        try {
          if (!await readDocument(editor, picked)) return false
        } finally {
          setPickedDocument(undefined)
        }
      } else {
        releaseDocumentFocus(editor.editor.view.dom)
        setPreview({ ...entry, workspaceRoot: root && inWorkspace(picked, root) ? root : undefined })
        setFailure(undefined)
      }
      if (root && inWorkspace(picked, root)) {
        setWorkspaceReveal(picked)
        refreshWorkspace()
        openedPath = picked
      } else setWorkspaceReveal(undefined)
      return true
    }, 'Could not open')
    return openedPath
  }

  const fileEntry = (file: string): WorkspaceEntry => ({
    path: file, name: nameOf(file), directory: false, markdown: isNote(file),
  })

  const mountFilePreview = (href: string, host: HTMLElement, close: () => void) => {
    const source = path()
    let disposed = false
    let unmount: (() => void) | undefined
    host.textContent = source ? t('Reading file…') : t('Save the document first')
    if (source) void desktopAttachments.previewTarget(source, href).then(target => {
      if (disposed || source !== path()) return
      const entry = fileEntry(target)
      const workspaceRoot = folderFor(target)
      host.replaceChildren()
      unmount = render(() => <ViewerFrame entry={entry} root={workspaceRoot} preparedPath={workspaceRoot ? undefined : target}
        unavailableMessage={t('Preview unavailable. Choose Open to view the file.')}
        onClose={close} onSaveHint={showAutoSaveHint} />, host)
    }).catch(() => {
      if (!disposed) host.textContent = t('Check the file location and access permissions.')
    })
    return () => { disposed = true; unmount?.() }
  }

  const refreshWorkspace = () => setWorkspaceRevision((version) => version + 1)

  // Leave the editor available during web research. Serialize only the final disk change with
  // navigation and autosave, and never apply research to a different version of the note.
  const updates = createDocumentUpdateActions(async entry => {
    const target = entry.path
    if (aiWorking().includes(target)) throw new UpdateConflict(t('The AI is working on this note. Try again when it is done.'))
    if (path() !== target || preview()) openWorkspaceEntry(entry)
    const there = () => path() === target && !preview() && !loading() && !busy && !pendingOpen()
    for (let waited = 0; !there() && waited < 10_000 && !disposed; waited += 50) await new Promise(resolve => setTimeout(resolve, 50))
    if (!there()) throw new UpdateConflict()
    openAi()
  }, async target => {
    if (busy || loading() || pendingOpen() || !folderFor(target)) throw new UpdateConflict()
    if (path() === target && (readonly() || loadedPath !== target || !await flush())) throw new UpdateConflict()
  }, async (target, expected, section) => {
    const ok = await runFileAction(async current => {
      if (disposed || pendingOpen() || loading() || !folderFor(target) || (aiWorking().includes(target) && !updates.checking(target))) return false
      const active = path() === target
      if (active && (readonly() || loadedPath !== target || !await flush() || knownVersion(target) !== expected)) return false
      try {
        await documentUpdates.write(target, expected, section)
      } catch (error) {
        if (error === 'changed on disk') return false
        throw error
      }
      if (active && !disposed) {
        if (!await readDocument(current, target, false)) return false
        const scroller = current.editor.view.dom.closest('.editor-scroll')
        if (scroller) scroller.scrollTop = 0
      }
      return true
    }, 'Could not save')
    if (!ok) throw new UpdateConflict()
  })

  // Open the daily note in the normal editor. All clips, manual edits, undo
  // and conflict detection go through the same document and save queue.
  const attached = new Map<string, string[]>()
  const noteRoot = () => {
    const current = workspace()
    if (!current) return
    const folders = [current.root, ...(current.folders ?? [])]
    return folders.find(folder => nameOf(folder).toLowerCase() === 'inbox') ?? current.root
  }
  const saveReaderArticle = async (post: Post, source: Source | undefined, name: string) => {
    const root = noteRoot()
    if (!root) throw new Error('No workspace')
    const saved = await saveArticle(post, source, root, name)
    refreshWorkspace()
    return { path: saved.path, pictures: saved.pictures.finally(refreshWorkspace) }
  }
  const openReaderNote = async (target: string) => {
    if (!folderFor(target) || await desktopDocuments.version(target).catch(() => null) === null) return false
    openFoundNote({ path: target })
    return true
  }
  const insertClip = async (items: SourceClip[], job?: SourceDownload) => {
    const item = items[0]
    if (items.length !== 1 || (!item.excerpt.trim() && !item.media?.length) || pendingOpen() || loading() || titleWrite || titleDue) return false
    const root = noteRoot()
    let target = ''
    const ok = await runFileAction(async current => {
      insertingClip = true
      try {
        if (!await flush()) return false
        target = await prepareSourceNote(item.keyword, root)
        if (!target || disposed || navigation.view() !== 'search' || noteRoot() !== root || pendingOpen()) return false
        if (path() !== target && !await readDocument(current, target)) return false
        if (readonly() || disposed || path() !== target || pendingOpen() || gallery()?.layout()) return false
        setPreview(undefined)
        setEmptyAfterDeletion(false)
        if (sourceNote() !== target) attached.clear()
        setSourceNote(target)
        setLinkHistory([])
        flushSolid()
        const editor = current.editor
        // Reuse attachments only while they are still in this note. Undo or
        // manual deletion makes the next clip import the missing media again.
        const doc = editor.state.doc
        if (job && attached.size) {
          const linked = new Set(relativeReferences(doc).map(ref => ref.href))
          for (const [key, paths] of attached) if (!paths.every(path => linked.has(path))) attached.delete(key)
        }
        const blocks = job ? await downloadSourceBlocks([item], target, { ...job, attached }, documentImageReferences(doc))
          : sourceBlocks([item])
        if (job?.signal.aborted || disposed || editor.isDestroyed || pendingOpen() || path() !== target || readonly()) return false
        insertSourceClip(editor, item, blocks)
        if (job) current.refreshImages()
        refreshWorkspace()
        setWorkspaceReveal(target)
        return flush()
      } catch (error) {
        if (job?.signal.aborted) return false
        throw error
      } finally { insertingClip = false }
    }, 'Could not save')
    return ok ? [nameOf(target)] : false
  }

  const chooseWorkspaceFolder = async () => open({
    directory: true, recursive: true, multiple: false,
    defaultPath: await desktopDir().catch(() => undefined),
  })

  const pickWorkspace = async () => {
    const picked = await chooseWorkspaceFolder()
    if (typeof picked !== 'string' || disposed) return
    const current = await desktopWorkspace.selectRoot(picked)
    if (disposed) return
    setWorkspaceReveal(undefined)
    setWorkspace(current)
    setPreview(undefined)
    showSidebar(true)
    setFailure(undefined)
    return current
  }

  const openWorkspace = () => runFileAction(async () => {
    await pickWorkspace()
    return true
  }, 'Could not load workspace')

  const clearDocument = (editor: EditorHandle) => {
    setPath(null)
    loadedPath = null
    editedDoc = undefined
    setReadonly(false)
    diskVersion = undefined
    markExternalChange(undefined)
    editor.loadMarkdown('')
    savedDoc = editor.editor.state.doc
  }

  const updateFolder = async (removePath?: string) => {
    const current = workspace()
    if (!current) return
    if (!removePath) {
      const picked = await chooseWorkspaceFolder()
      if (typeof picked !== 'string' || workspace() !== current) return
      const updated = await desktopWorkspace.updateFolder(current.root, picked, false)
      if (workspace()?.root !== current.root) return
      setWorkspace(updated ?? undefined)
      refreshWorkspace()
      return
    }

    const belongs = (target?: string | null) => !!target && workspaceFolderFor(current, target) === removePath
    if (openingTask) {
      if (belongs(openingPath)) cancelLoad = true
      await openingTask
    }
    if (titleWrite || belongs(titleDraft()?.entry.path)) {
      if (!await saveTitle()) throw new Error(t('Save the file name first'))
    }
    if (workspace() !== current) return
    if (busy || !handle || developmentPreparing) throw new Error(t('Wait for the current file operation to finish'))
    await runFileAction(async editor => {
      const closePreview = belongs(preview()?.path)
      const closeDocument = belongs(path()) || (closePreview && !!path())
      if (closeDocument && !await flush()) {
        if (conflictPath) setFailure(t('Resolve external changes before removing this folder'))
        return false
      }
      const updated = await desktopWorkspace.updateFolder(current.root, removePath, true)
      if (disposed) return true

      if (closeDocument) {
        if (aiOpen() || wechat() || browser()) {
          void switchSide(undefined, () => { setAiOpen(false); setWechat(undefined); setBrowser(undefined) })
        }
        clearDocument(editor)
        setAiQuote(undefined)
      }
      if (closePreview) setPreview(undefined)
      if (closePreview || closeDocument) setEmptyAfterDeletion(true)
      if (belongs(pendingOpen()?.entry.path)) setPendingOpen(undefined)
      if (belongs(workspaceReveal())) setWorkspaceReveal(undefined)
      setLinkHistory(stack => stack.filter(link => !belongs(link.source) && !belongs(link.target)))
      setImportMessage(undefined)
      setFailure(undefined)
      setWorkspace(updated ?? undefined)
      refreshWorkspace()
      if (import.meta.env.DEV) await invoke('remember_document', { path: path() })
      return true
    }, 'Could not load workspace')
  }

  const newQuickNote = async () => {
    if (document.querySelector('dialog[open]')) return
    const root = noteRoot()
    if (!root) { setFailure(t('Add a folder to the workspace first.')); return }
    navigation.close()
    const active = path()
    const doc = handle?.editor.state.doc
    const focus = () => requestAnimationFrame(() => handle?.editor.view.focus())
    // Nothing is written in this one yet.
    if (active && quickNotes.has(active) && !preview() && doc?.childCount === 1 && doc.firstChild!.type.name === 'paragraph' && !doc.firstChild!.content.size) {
      focus()
      return
    }
    const opened = await runFileAction(async editor => {
      if (!await flush()) return false
      const target = await quickNotes.create(root)
      setPendingOpen(undefined)
      setLinkHistory([])
      setWorkspaceReveal(target)
      refreshWorkspace()
      return readDocument(editor, target)
    }, 'Could not save')
    if (opened) focus()
  }

  const createWorkspaceEntry = async (folder: string, name: string, directory: boolean, onCreated: (entry: WorkspaceEntry) => void) => {
    const current = workspace()
    if (!current || busy) throw new Error(t('Open a workspace and wait for the current operation to finish'))
    let cause: unknown
    let opened = false
    const success = await runFileAction(async (editor) => {
      try {
        if (!await flush()) throw new Error(t('Could not save the current document'))
        const entry = await desktopWorkspace.create(folderFor(folder) ?? current.root, folder, name, directory)
        onCreated(entry)
        setWorkspaceReveal(entry.path)
        refreshWorkspace()
        setFailure(undefined)
        if (entry.markdown) {
          try {
            opened = await readDocument(editor, entry.path)
          } catch {
            setFailure(t('Could not open'))
          }
        }
        return true
      } catch (err) {
        cause = err
        return false
      }
    }, 'Could not save')
    if (!success) throw cause ?? new Error(t('Could not create item'))
    if (opened) requestAnimationFrame(() => handle?.editor.view.focus())
  }

  const trashWorkspaceEntry = async (entry: WorkspaceEntry) => {
    const current = workspace()
    if (!current || busy) throw new Error(t('Wait for the current file operation to finish'))
    const contains = (target?: string | null) =>
      !!target && (target === entry.path || (entry.directory && inWorkspace(target, entry.path)))
    let cause: unknown
    const deleted = await runFileAction(async (editor) => {
      try {
        if (contains(path()) && !await flush()) throw new Error(t('Could not save the current document'))
        await desktopWorkspace.trash(folderFor(entry.path) ?? current.root, entry.path)
        const removingActive = contains(activeFile())
        if (contains(path())) clearDocument(editor)
        if (contains(preview()?.path)) setPreview(undefined)
        if (removingActive) setEmptyAfterDeletion(true)
        if (contains(lockedNote())) setLockedNote(undefined)
        if (contains(pendingOpen()?.entry.path)) setPendingOpen(undefined)
        if (contains(workspaceReveal())) setWorkspaceReveal(undefined)
        refreshWorkspace()
        setFailure(undefined)
        return true
      } catch (err) {
        cause = err
        return false
      }
    }, 'Delete failed')
    if (!deleted) throw cause ?? new Error(t('Delete failed'))
  }

  const workspaceIdle = () => !!workspace() && !!handle && !disposed && !busy && !developmentPreparing
    && !workspaceImporting() && !workspaceMoving() && !restoringWorkspace() && !openingTask
    && !writer && !saveTimer && !conflictPath && !aiWorking().length

  const maintainAssets = async () => {
    // The background scan need not block editing. Lock only for the final
    // save and recheck, since an unsaved note may contain the only reference.
    if (!await desktopWorkspace.checkAssets() || !workspaceIdle() || !autoCleanAssets()) return
    await runFileAction(async () => {
      if (!await flush() || disposed || !autoCleanAssets()) return false
      const result = await desktopWorkspace.trashUnused()
      if (result.error) console.warn(result.error)
      if (!result.removed.length) return true
      const removed = new Set(result.removed)
      if (removed.has(preview()?.path ?? '')) {
        setPreview(undefined)
        setEmptyAfterDeletion(true)
      }
      if (removed.has(pendingOpen()?.entry.path ?? '')) setPendingOpen(undefined)
      if (removed.has(workspaceReveal() ?? '')) setWorkspaceReveal(undefined)
      refreshWorkspace()
      return true
    }, 'Attachment operation failed')
  }

  const openWorkspaceEntry = (entry: WorkspaceEntry) => {
    navigation.close()
    const current = workspace()
    if (!current) return
    if (entry.path !== activeFile()) setLinkHistory([])
    if (workspaceReveal() !== entry.path) setWorkspaceReveal(undefined)
    setPendingOpen({ entry, root: folderFor(entry.path) ?? current.root })
    if (openingPath && openingPath !== entry.path) cancelLoad = true
    queueMicrotask(openPendingEntry)
  }

  function openPendingEntry() {
    const pending = pendingOpen()
    if (!pending || busy || titleWrite || titleDue || developmentPreparing || openingPath || !handle) return
    const { entry, root } = pending
    if (folderFor(entry.path) !== root) {
      setPendingOpen(undefined)
      return
    }
    if (entry.markdown) {
      openingPath = entry.path
      cancelLoad = false
      openingTask = runFileAction(async (editor) => {
        if (path() !== entry.path) return openDocument(editor, entry.path)
        if (preview()) releaseDocumentFocus(editor.editor.view.dom)
        setPreview(undefined)
        setEmptyAfterDeletion(false)
        setFailure(undefined)
        return true
      }, 'Could not open').finally(() => {
        openingTask = undefined
        openingPath = undefined
        if (pendingOpen() === pending) setPendingOpen(undefined)
        revealPlace()
        queueMicrotask(openPendingEntry)
      })
    } else {
      setPendingOpen(undefined)
      const currentPreview = preview()
      if (currentPreview?.path !== entry.path || currentPreview.workspaceRoot !== root) {
        releaseDocumentFocus(handle.editor.view.dom)
        setPreview({ ...entry, workspaceRoot: root })
      }
      setFailure(undefined)
    }
  }

  // Search over all notes. A result opens like a click in the sidebar, then continues in the find bar.
  const [noteSearch, setNoteSearch] = createSignal<{ folder?: string }>()
  let searchedPlace: { path: string; place: NotePlace } | undefined
  const openNoteSearch = (folder?: string) => {
    if (desktop && workspace() && !document.querySelector('dialog[open]')) setNoteSearch({ folder })
  }
  const openFoundNote = (note: Pick<FoundNote, 'path'>, place?: NotePlace) => {
    setNoteSearch(undefined)
    searchedPlace = place && { path: note.path, place }
    setWorkspaceReveal(note.path)
    openWorkspaceEntry(fileEntry(note.path))
  }
  function revealPlace() {
    const target = searchedPlace
    searchedPlace = undefined
    if (!target || disposed || !handle || path() !== target.path || loadedPath !== target.path) return
    flushSolid()
    if (canFind() && target.place.term) setFinding({ query: target.place.term, from: locate(handle.editor.state.doc, target.place) })
  }
  // Keep the index close to the files, so that the first search has little left to read.
  createEffect(workspace, (current) => {
    if (!desktop || !current) return
    const timer = setTimeout(() => void knowledge.scan().catch(console.warn), 1500)
    return () => clearTimeout(timer)
  })

  /** After a rename on disk: every open path under `source` now lives under `destination`. */
  const relocateOpenPaths = (source: string, destination: string, directory: boolean, activeDocument: string | null) => {
    moveWorkspaceMemory(source, destination)
    quickNotes.relocate(source, destination)
    const relocate = (path: string) => (path === source || (directory && inWorkspace(path, source)))
      ? destination + path.slice(source.length) : path
    setLinkHistory((history) => history.map((link) => ({
      ...link, source: relocate(link.source), target: relocate(link.target),
    })))
    setTitleDraft((draft) => {
      if (!draft) return draft
      const target = relocate(draft.entry.path)
      return target === draft.entry.path ? draft
        : { ...draft, entry: { ...draft.entry, path: target, name: nameOf(target) } }
    })
    if (activeDocument) {
      if (loadedPath === path()) loadedPath = activeDocument
      if (diskVersion?.path === path()) diskVersion = { ...diskVersion, path: activeDocument }
      setPath(activeDocument)
    }
    setLockedNote(note => note && relocate(note))
    setPreview((currentPreview) => {
      if (!currentPreview) return currentPreview
      const target = relocate(currentPreview.path)
      return target === currentPreview.path ? currentPreview
        : { ...currentPreview, path: target, name: nameOf(target) }
    })
    setPendingOpen((pending) => {
      if (!pending) return pending
      const target = relocate(pending.entry.path)
      return target === pending.entry.path ? pending
        : { ...pending, entry: { ...pending.entry, path: target, name: nameOf(target) } }
    })
  }

  /** Renames a root folder on disk (the user has confirmed) and follows it everywhere in the app. */
  const renameRoot = async (folder: string, name: string) => {
    const current = workspace()
    if (!current) return
    let result: Awaited<ReturnType<typeof desktopWorkspace.renameRoot>> | undefined
    let cause: unknown
    await runFileAction(async () => {
      try {
        if (!await flush()) throw new Error(t('Could not save the current document'))
        result = await desktopWorkspace.renameRoot(current.root, folder, name, path())
      } catch (error) {
        cause = error
        return false
      }
      const { destination, activeDocument } = result
      if (destination === folder) return true
      relocateOpenPaths(folder, destination, true, activeDocument)
      setWorkspace(result.workspace ?? undefined)
      refreshWorkspace()
      if (activeDocument) setWorkspaceReveal(activeDocument)
      setFailure(undefined)
      if (import.meta.env.DEV) await invoke('remember_document', { path: path() })
      return true
    }, 'Rename failed')
    if (!result) throw cause ?? new Error(t('Wait for the current file operation to finish'))
    return result.destination
  }

  const renameEntry = async (entry: WorkspaceEntry, stem: string) => {
    const root = folderFor(entry.path)
    let result: Awaited<ReturnType<typeof desktopWorkspace.rename>> | undefined
    let cause: unknown
    await runFileAction(async (editor) => {
      try {
        if (!await flush()) throw new Error(t('Could not save the current document'))
        result = await desktopWorkspace.rename(root, entry.path, stem, path())
      } catch (error) {
        cause = error
        return false
      }
      const { destination, activeDocument, activeDocumentChanged } = result
      // From here on the name is the reader's.
      quickNotes.forget(entry.path)
      if (destination !== entry.path) {
        if (root) setWorkspaceRename({ source: entry.path, destination, name: nameOf(destination) })
        relocateOpenPaths(entry.path, destination, entry.directory, activeDocument)
        if (root) {
          setWorkspaceReveal(destination)
          refreshWorkspace()
        }
      }
      setFailure(undefined)
      if (activeDocument && activeDocumentChanged) {
        const scroller = editor.editor.view.dom.closest('.editor-scroll')
        const scrollTop = scroller?.scrollTop ?? 0
        const selection = editor.editor.state.selection.toJSON()
        try {
          if (!await readDocument(editor, activeDocument, false)) throw new Error('Load cancelled')
          // Preserve the caret if the parsed blocks still support the old position.
          try {
            const view = editor.editor.view
            const restored = Selection.fromJSON(view.state.doc, selection)
            view.dispatch(view.state.tr.setSelection(restored))
          } catch { /* Link updates can remove or shift the old position. */ }
          if (scroller) scroller.scrollTop = scrollTop
        } catch {
          setReadonly(true)
          setFailure(t('Renamed. Reopen the document.'))
        }
      } else if (activeDocument && path() === activeDocument) {
        editor.refreshImages()
      }
      return true
    }, 'Rename failed')
    if (!result) throw cause ?? new Error(t('Wait for the current file operation to finish'))
    return result.destination
  }

  const pauseTitle = () => {
    clearTimeout(titleTimer)
    titleDue = false
  }

  function resumeFileActions() {
    if (disposed || titleWrite) return
    if (titleDue) void saveTitle()
    else openPendingEntry()
  }

  function saveTitle(): Promise<boolean> {
    clearTimeout(titleTimer)
    const draft = titleDraft()
    if (!draft) {
      titleDue = false
      return Promise.resolve(true)
    }
    if (draft.error) return Promise.resolve(false)
    titleDue = true
    if (titleWrite) return titleWrite
    if (busy || !handle || developmentPreparing) return Promise.resolve(false)
    titleDue = false
    if (draft.stem === splitName(draft.entry.name).stem) {
      setTitleDraft(undefined)
      queueMicrotask(openPendingEntry)
      return Promise.resolve(true)
    }
    if (!draft.stem.trim()) {
      setTitleDraft({ ...draft, error: t('Enter a file name') })
      queueMicrotask(openPendingEntry)
      return Promise.resolve(false)
    }
    titleWrite = renameEntry(draft.entry, draft.stem).then((destination) => {
      setTitleDraft((current) => current?.entry.path === destination && current.stem === draft.stem
        ? undefined : current)
      return true
    }, (failure) => {
      if (titleDraft() === draft) {
        titleDue = false
        setTitleDraft({ ...draft, error: failure instanceof Error ? failure.message : String(failure) })
      }
      return false
    }).finally(() => {
      titleWrite = undefined
      resumeFileActions()
    })
    return titleWrite
  }

  const titleEdit = (entry: WorkspaceEntry): TitleEdit => {
    const draft = () => titleDraft()?.entry.path === entry.path ? titleDraft() : undefined
    return {
      get stem() { return draft()?.stem ?? splitName(entry.name).stem },
      get error() { return draft()?.error },
      onInput(stem) {
        if (activeFile() !== entry.path) return
        pauseTitle()
        setTitleDraft({ entry, stem })
        titleTimer = setTimeout(() => void saveTitle(), TITLE_SAVE_DELAY_MS)
      },
      onPause: pauseTitle,
      onSave() { if (draft()) void saveTitle() },
      onCancel() {
        if (!draft() || titleWrite) return
        pauseTitle()
        setTitleDraft(undefined)
        resumeFileActions()
      },
    }
  }

  const displayedName = (entry: WorkspaceEntry) => {
    const draft = titleDraft()
    return draft?.entry.path === entry.path && draft.stem.trim() && !draft.error
      ? draft.stem + splitName(entry.name).suffix : entry.directory ? entry.name : plainName(entry.name)
  }

  const openWorkspaceAttachment = (entry: PreviewEntry, application?: string) => {
    void desktopWorkspace.openAttachment(entry.workspaceRoot, entry.path, application).catch(() => setFailure(t('Could not open')))
  }

  const relocateWorkspaceEntries = async (editor: EditorHandle, root: string, entries: WorkspaceEntry[], target: string) => {
    setWorkspaceMoving(true)
    try {
      if (!await flush()) throw new Error(t('Could not save the current document'))
      const result = await desktopWorkspace.move(root, entries.map(entry => entry.path), target, path())
      entries.forEach((entry, index) => relocateOpenPaths(entry.path, result.destinations[index], entry.directory, null))
      setWorkspaceReveal(result.destinations[0])
      refreshWorkspace()
      if (result.activeDocument) {
        setPath(result.activeDocument)
        flushSolid()
        try {
          if (!await readDocument(editor, result.activeDocument, false)) throw new Error('Load cancelled')
        } catch {
          setReadonly(true)
          setFailure(t('Moved. Reopen the document.'))
          return
        }
      }
      setFailure(undefined)
    } finally {
      setWorkspaceMoving(false)
    }
  }

  const moveWorkspaceEntry = async (source: WorkspaceEntry | WorkspaceEntry[], target: string) => {
    const entries = Array.isArray(source) ? source : [source]
    const current = workspace()
    if (!current || busy) throw new Error(t('Wait for the current file operation to finish'))
    let cause: unknown
    const moved = await runFileAction(async (editor) => {
      try {
        await relocateWorkspaceEntries(editor, folderFor(entries[0].path) ?? current.root, entries, target)
        return true
      } catch (err) {
        cause = err
        return false
      }
    }, 'Move failed')
    if (!moved) throw cause ?? new Error(t('Move failed'))
  }

  const containsCurrentDocument = (entry: WorkspaceEntry) => {
    const document = path()
    return !!document && (document === entry.path || (entry.directory && inWorkspace(document, entry.path)))
  }

  const copyWorkspaceEntriesToClipboard = async (entries: WorkspaceEntry[]) => {
    const current = workspace()
    if (!current) throw new Error(t('Open this workspace first'))
    while (openingTask) await openingTask
    if (workspace() !== current || developmentPreparing || disposed) throw new Error(t('Workspace changed. Copy again.'))
    if (entries.some(containsCurrentDocument)) {
      if (busy) throw new Error(t('Wait for the current file operation to finish'))
      if (!await flush()) throw new Error(t('Could not save the current document'))
    }
    return desktopWorkspace.copyToClipboard(current.root, entries.map((entry) => entry.path))
  }

  const pasteWorkspaceEntry = async (entry: WorkspaceEntry, target: string, move: boolean) => {
    const current = workspace()
    while (openingTask) await openingTask
    if (!current || workspace() !== current || busy) throw new Error(t('Wait for the current file operation to finish'))
    if (move) return moveWorkspaceEntry(entry, target)
    let cause: unknown
    const copied = await runFileAction(async () => {
      try {
        if (containsCurrentDocument(entry) && !await flush()) throw new Error(t('Could not save the current document'))
        const destination = await desktopWorkspace.copy(folderFor(entry.path) ?? current.root, entry.path, target)
        setWorkspaceReveal(destination)
        refreshWorkspace()
        setFailure(undefined)
        return true
      } catch (err) {
        cause = err
        return false
      }
    }, 'Copy failed')
    if (!copied) throw cause ?? new Error(t('Copy failed'))
  }

  const pasteWorkspaceClipboard = async (folder: string, localChangeCount?: number) => {
    const current = workspace()
    while (openingTask) await openingTask
    if (!current || workspace() !== current || busy || developmentPreparing || workspaceImporting()) {
      throw new Error(t('Wait for the current file operation to finish'))
    }
    setWorkspaceImporting(true)
    try {
      const result = await desktopWorkspace.pasteFromClipboard(folderFor(folder) ?? current.root, folder, localChangeCount)
      if (!result) return 'local'
      if (!result.paths.length && !result.failed) return 'empty'
      if (!disposed && workspace() === current) {
        if (result.paths.length) {
          setWorkspaceReveal(result.paths[0])
          refreshWorkspace()
        }
        setFailure(undefined)
        setImportMessage(result.failed
          ? t('Pasted {0} · Failed {1}', result.paths.length, result.failed)
          : t('Pasted {0}', result.paths.length))
      }
      return 'pasted'
    } finally {
      setWorkspaceImporting(false)
    }
  }

  const saveAs = () => runFileAction(async (editor) => {
    if (readonly()) return true
    const source = path()
    if (!source) return false
    // A copy elsewhere would be readable. Decrypting says so.
    if (isSealed(source)) return true
    const picked = await save({ defaultPath: nameOf(source), filters: MARKDOWN_FILTERS })
    if (typeof picked !== 'string') return true

    clearSaveTimers()
    while (writer) await writer
    if (source === picked) {
      if (!await writeDocument(picked, editor.editor.state.doc)) return false
      setPath(picked)
    } else {
      const state = editor.editor.state
      const plan = await desktopAttachments.plan(source, picked, relativeReferences(state.doc))
      const relocated = rewriteAttachmentLinks(state, plan.rewrites).doc
      await desktopAttachments.transfer(source, picked, await serializeDocument(relocated), plan, false)
      setPath(picked)
      flushSolid()
      editor.resetDocument(relocated)
      editor.refreshImages()
      savedDoc = editor.editor.state.doc
      loadedPath = picked
      editedDoc = undefined
      setFailure(undefined)
    }
    refreshWorkspace()
    return true
  }, 'Could not save')

  /** Shows what was just added to a gallery, whose photos come before its videos. */
  const revealEnd = (editor: EditorHandle, photos: boolean) => {
    const surface = editor.editor.view.dom.closest('.editor-scroll')
    const source = path()
    requestAnimationFrame(() => {
      if (surface?.isConnected && source === path() && !editor.editor.isDestroyed && editor.editor.state.doc.attrs.gallery) {
        const grid = photos && surface.querySelector('.gallery-grid')
        if (grid && surface.querySelector('.gallery-videos')) grid.scrollIntoView({ block: 'end' })
        else surface.scrollTop = surface.scrollHeight
      }
    })
  }

  const insertAttachments = (editor: EditorHandle, attachments: (Attachment | VideoAttachment)[], range?: Range | 'end') => {
    if (!attachments.length) return
    const hasImages = attachments.some((attachment) => !('image' in attachment) || attachment.image)
    const content: JSONContent[] = []
    for (const attachment of attachments) {
      if (!('image' in attachment)) { content.push(videoParagraph(attachment)); continue }
      const inline: JSONContent = attachment.image
        ? { type: 'image', attrs: { src: attachment.href, alt: attachment.name } }
        : { type: 'text', text: attachment.name, marks: [{ type: 'link', attrs: { href: attachment.href } }] }
      if (hasImages) content.push({ type: 'paragraph', content: [inline] })
      else {
        if (content.length) content.push({ type: 'text', text: ' ' })
        content.push(inline)
      }
    }
    const blocks = hasImages || content.some((node) => node.type === 'paragraph')
    const target = range === 'end' ? endOfDocument(editor.editor.state.doc) : range ?? editor.editor.state.selection
    if (blocks) {
      if (!insertAttachmentBlocks(editor.editor, target, content)) return
      if (range === 'end') revealEnd(editor, attachments.every(a => 'image' in a))
      else editor.editor.commands.focus(null, { scrollIntoView: false })
    } else editor.editor.chain().focus().insertContentAt(target, content).run()
  }

  const pickAttachment = (kind: AttachmentKind, range?: Range) => {
    const document = path()
    if (!document) return
    void runFileAction(async (editor) => {
      const chosen = await open({ multiple: false, filters: kind === 'image' ? IMAGE_FILTERS : undefined })
      if (typeof chosen !== 'string') return true
      setAttachmentMessage(attachmentProgress(chosen))
      const attachment = await desktopAttachments.import(document, chosen, documentImageReferences(editor.editor.state.doc))
      insertAttachments(editor, [attachment], range)
      setFailure(undefined)
      return true
    }, 'Attachment operation failed')
  }

  const pasteImages = (slice: Slice, sources: Map<string, string>) => {
    const document = path()
    if (!document) return
    void runFileAction(async editor => {
      setAttachmentMessage(t('Processing image…'))
      const references = documentImageReferences(editor.editor.state.doc)
      const replacements = new Map<string, string>()
      const local = [...sources.keys()].filter(src => !src.startsWith('data:'))
      // A relative link copied from another document may already be broken in
      // this folder. Leave its ordinary Markdown paste behavior intact.
      if (local.length) {
        await desktopAttachments.checkImageBudget(document, references, local)
        references.hrefs.push(...local)
      }
      for (const [src, name] of sources) {
        if (!src.startsWith('data:')) continue
        if (src.length > 45 * 1024 * 1024) throw new Error(t('Image exceeds 32 MiB. Choose another image or use a link.'))
        const blob = await (await fetch(src)).blob()
        const file = new File([blob], name, { type: blob.type })
        setAttachmentMessage(attachmentProgress(file, replacements.size + 1, sources.size - local.length))
        const image = await desktopAttachments.importFile(document, file, references)
        if (!image.image) throw new Error(t('Unrecognized clipboard image format'))
        replacements.set(src, image.href)
        references.hrefs.push(image.href)
      }
      const view = editor.editor.view
      const pasted = replacements.size ? replacePastedImageSources(slice, replacements) : slice
      view.dispatch(view.state.tr.replaceSelection(pasted).setMeta('paste', true).setMeta('uiEvent', 'paste').scrollIntoView())
      setFailure(undefined)
      return true
    }, 'Attachment operation failed')
  }

  /** Pasted videos are imported from where they are, like dropped ones, not through the web page's copy. */
  const originals = async (files: (File | string)[]) => {
    if (!files.some(file => typeof file !== 'string' && isVideoFile(file.name))) return files
    const paths = await desktopAttachments.clipboardPaths().catch(() => [])
    const names = (list: string[]) => list.map(name => name.normalize('NFC')).sort().join('\n')
    return names(paths.map(nameOf)) === names(files.map(file => typeof file === 'string' ? nameOf(file) : file.name)) ? paths : files
  }

  const insertFiles = (pasted: (File | string)[], range?: Range | 'end') => {
    const document = path()
    if (!document) return
    void runFileAction(async (editor) => {
      const copied = copiedMedia()
      const [only] = pasted
      if (copied && pasted.length === 1 && typeof only !== 'string' && mayBeCopied(only)
        && await desktopAttachments.clipboardStamp().catch(() => undefined) === copied.stamp) {
        await pasteCopied(editor, document, copied, range)
        setFailure(undefined)
        return true
      }
      const files = await originals(pasted)
      const imported: (Attachment | VideoAttachment)[] = []
      const failed: { name: string; cause: unknown }[] = []
      const references = documentImageReferences(editor.editor.state.doc)
      const add = async (file: File | string) => {
        if (typeof file === 'string' && isVideoFile(file)) {
          setAttachmentMessage(undefined)
          try {
            imported.push(await desktopAttachments.localVideo(document, file, crypto.randomUUID(), (fraction) => {
              setImportMessage(t('Converting {0} to MP4 · {1}%', nameOf(file), Math.floor(fraction * 100)))
            }))
          } finally {
            setImportMessage(undefined)
          }
          return
        }
        setAttachmentMessage(attachmentProgress(file, imported.length + failed.length + 1, files.length))
        const attachment = await (typeof file === 'string'
          ? desktopAttachments.import(document, file, references) : desktopAttachments.importFile(document, file, references))
        imported.push(attachment)
        if (attachment.image) references.hrefs.push(attachment.href)
      }
      // One unreadable file does not keep the others out.
      for (const file of files) {
        try { await add(file) } catch (cause) { failed.push({ name: typeof file === 'string' ? nameOf(file) : file.name, cause }) }
      }
      insertAttachments(editor, imported, range)
      if (failed.length) {
        const reason = failed[0].cause instanceof Error ? failed[0].cause.message : String(failed[0].cause)
        if (files.length === 1) throw failed[0].cause
        setFailure(t('Added {0}, failed {1}: {2} · {3}', imported.length, failed.length, failed.map(row => row.name).join(', '), reason))
        return false
      }
      setFailure(undefined)
      return true
    }, 'Attachment operation failed')
  }

  const importWorkspaceFiles = async (root: string, folder: string, files: string[], openCopy = false) => {
    if (workspaceImporting()) return []
    setWorkspaceImporting(true)
    setImportMessage(undefined)
    setFailure(undefined)
    try {
      const result = await desktopWorkspace.importFiles(root, folder, files)
      if (folderFor(folder) !== root) return []
      if (result.paths.length) {
        setWorkspaceReveal(result.paths[0])
        refreshWorkspace()
      }
      setImportMessage(result.failed
        ? t('Imported {0} · Failed {1}', result.paths.length, result.failed)
        : t('Imported {0}', result.paths.length))
      if (openCopy && result.paths.length === 1) openWorkspaceEntry(fileEntry(result.paths[0]))
      return result.paths
    } catch {
      setFailure(t('Import failed'))
      return []
    } finally {
      setWorkspaceImporting(false)
    }
  }

  let nativeDrag: 'external' | 'ignored' | undefined
  const listenForFileDrops = () => getCurrentWebview().onDragDropEvent(async ({ payload }) => {
    if (disposed) return
    if (payload.type !== 'over' || selectionFilePreviewOpen()) {
      dragSequence++
      setDragHasDirectory(false)
      setSidebarDrop(undefined)
    }
    if (payload.type === 'enter') {
      nativeDrag = payload.paths.length && !document.querySelector('[data-gallery-press]') ? 'external' : 'ignored'
    }
    const ignore = nativeDrag === 'ignored' || (payload.type === 'over' && nativeDrag !== 'external')
      || (payload.type === 'drop' && (!payload.paths.length || document.querySelector('[data-gallery-press]')))
    if (payload.type === 'leave' || payload.type === 'drop') nativeDrag = undefined
    if (ignore || selectionFilePreviewOpen() || payload.type === 'leave') {
      setImportTarget(undefined)
      return
    }
    // Wry's macOS drag coordinates come from AppKit in points.
    const scale = mac ? 1 : window.devicePixelRatio || 1
    const point = { left: payload.position.x / scale, top: payload.position.y / scale }
    const target = document.elementFromPoint(point.left, point.top)
    const root = workspace()?.root
    const overSidebar = sidebarVisible() && !!target?.closest('#workspace-sidebar')
    const overContent = !!target?.closest('.editor-content')
    const intoDocument = overContent && !!handle && !preview() && editorIsEditable() && !!target?.closest('.ProseMirror')
    const row = target?.closest<HTMLElement>('[data-workspace-entry]')
    const explicitFolder = overSidebar ? row?.dataset.workspaceFolder ?? row?.dataset.workspaceParent
      ?? target?.closest<HTMLElement>('[data-workspace-folder]')?.dataset.workspaceFolder : undefined
    if (payload.type !== 'drop') setSidebarDrop(overSidebar ? explicitFolder ? 'entry' : 'background' : undefined)
    if (payload.type === 'enter' && payload.paths.length) {
      const sequence = dragSequence
      void desktopWorkspace.droppedDirectories(payload.paths).then(directories => {
        if (!disposed && sequence === dragSequence) setDragHasDirectory(directories.length > 0)
      }).catch(() => { /* Recheck the granted paths when the user drops. */ })
    }
    const soleRoot = workspace()?.folders?.length ? undefined : root
    const folder = overSidebar && root
      ? explicitFolder ?? soleRoot
      : !intoDocument && overContent ? soleRoot : undefined
    const needsWorkspace = !root && !restoringWorkspace() && !intoDocument && (overSidebar || overContent)
    setImportTarget(payload.type === 'drop' || !overSidebar ? undefined : folder ?? (needsWorkspace ? '' : undefined))
    if (payload.type !== 'drop' || !payload.paths.length) return
    if (!overSidebar && !overContent) return
    const originalDocument = path()
    try {
      if (explicitFolder) {
        const owner = folderFor(explicitFolder)
        if (owner) await importWorkspaceFiles(owner, explicitFolder, payload.paths)
        return
      }
      const directories = new Set(await desktopWorkspace.droppedDirectories(payload.paths))
      if (disposed) return
      let current = workspace()
      for (const directory of directories) {
        current = await desktopWorkspace.selectRoot(directory)
        if (disposed) return
        setWorkspace(current)
        showSidebar(true)
        setWorkspaceReveal(directory)
      }
      if (directories.size) {
        setFailure(undefined)
        setImportMessage(t('Workspace folders opened · {0}', directories.size))
      }
      const files = payload.paths.filter(file => !directories.has(file))
      if (!files.length) return
      if (directories.size && !root && current && !intoDocument) {
        if (current.folders?.length) setFailure(t('Drop files on a workspace folder or subfolder'))
        else await importWorkspaceFiles(current.root, current.root, files)
        return
      }
      if (originalDocument !== path()) return
      if (root && folder) void importWorkspaceFiles(folderFor(folder) ?? root, folder, files)
      else if (intoDocument) {
        const pos = handle?.editor.view.posAtCoords(point)?.pos
        insertFiles(files, pos === undefined ? undefined : { from: pos, to: pos })
      } else if (needsWorkspace) {
        void runFileAction(async () => {
          const current = await pickWorkspace()
          if (!current) return true
          const separator = current.root.startsWith('/') ? '/' : '\\'
          const destination = current.root.endsWith(separator) ? current.root : current.root + separator
          const toCopy = files.filter(file => file.slice(0, file.lastIndexOf(separator) + 1) !== destination)
          if (toCopy.length) await importWorkspaceFiles(current.root, current.root, toCopy)
          return true
        }, 'Import failed')
      } else if (root) setFailure(t('Drop files on a workspace folder or subfolder'))
    } catch (error) {
      setFailure(t('Import failed · {0}', String(error)))
    }
  })

  const autoSaveMessage = () => autoSaveHint() ? t('Changes are saved automatically') : ''

  const showAutoSaveHint = () => {
    clearTimeout(autoSaveHintTimer)
    setAutoSaveHint(true)
    autoSaveHintTimer = setTimeout(() => setAutoSaveHint(false), AUTO_SAVE_HINT_MS)
  }

  const editorPosition = (): EditorPosition => {
    const selection = handle?.editor.state.selection
    return {
      path: path(), from: selection?.from ?? 0, to: selection?.to ?? 0,
      scrollTop: handle?.editor.view.dom.closest('.editor-scroll')?.scrollTop ?? 0,
      sidebarVisible: sidebarVisible(),
    }
  }

  /** Fails while something is going on that a new start would break off. */
  const settled = async () => {
    const { videoExportInProgress } = await import('./core/videoExport')
    if (videoExportInProgress()) throw new Error(t('Wait for the current file operation to finish'))
    if (researchBusy() || document.querySelector('.ai-send-stop, .video-job[data-state="busy"]')) {
      throw new Error(t('Finish the current AI task or media import before reloading.'))
    }
    if (restoringWorkspace() || workspaceImporting() || workspaceMoving() || busy || developmentPreparing || !handle) {
      throw new Error(t('Wait for the current file operation to finish'))
    }
    if (!await saveTitle()) throw new Error(t('Could not save the file name. The window is still open.'))
  }
  const applyLanguage = async () => {
    if (import.meta.env.DEV && !await developmentServerReady()) {
      throw new Error(t('The development server is offline. Reconnect and try again.'))
    }
    await settled()
    await reloadForLanguage(
      () => runFileAction(flush, 'Could not save'),
      () => ({ ...editorPosition(), preview: preview() }),
    )
  }
  /** Saves everything before a new version is started, which opens the same note again. */
  const leaveForUpdate = async () => {
    if (aiWorking().length) throw new Error(t('Finish the current AI task or media import before reloading.'))
    await settled()
    const file = path()
    await leaveForRestart(
      () => runFileAction(flush, 'Could not save'),
      () => ({ ...editorPosition(), path: file && folderFor(file) ? file : null }),
    )
  }

  const [newVersion, setNewVersion] = createSignal<string>()
  const openSettings = () => showSettings()
  const recoverPassword = () => {
    setNoteSearch(undefined)
    flushSolid()
    showSettings('recover-password')
  }
  const showSettings = (target?: 'recover-password') => {
    if (!document.querySelector('dialog[open]')) {
      void import('./ui/settings').then(m => m.openSettings(applyLanguage, leaveForUpdate, target))
    }
  }

  const [finding, setFinding] = createSignal<{ query: string; from: number } | boolean>(false)
  const canFind = () => !preview() && !loading() && !openingEntry() && !selectionPreview() &&
    !emptyAfterDeletion() && !gallery()?.layout() && (!panelOpen() || splitSearch())
  createEffect(() => canFind() ? path() : undefined, () => { setFinding(false) })
  const openFind = () => {
    if (!handle || handle.editor.isDestroyed || !canFind()) return
    setFinding(true)
    const input = notePane.querySelector<HTMLInputElement>('.md-find input')
    input?.focus()
    input?.select()
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || selectionFilePreviewOpen()) return
    if (desktop && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && !event.isComposing && event.key.toLowerCase() === 'n') {
      event.preventDefault()
      if (!event.repeat) void newQuickNote()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && !event.isComposing && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      openNoteSearch()
      return
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.isComposing &&
        event.key.toLowerCase() === 'f' && canFind() && !document.querySelector('dialog[open]')) {
      event.preventDefault()
      openFind()
      return
    }
    if (panelOpen() && (!splitSearch() || event.key === 'Escape' || !(event.target instanceof Element && event.target.closest('.editor-current-content')))) {
      if (event.key === 'Escape' && !event.isComposing && !document.querySelector('dialog[open], .onebox-context-menu')) navigation.back()
      return
    }
    if (event.key === 'Escape' && loading()) {
      event.preventDefault()
      cancelLoad = true
      return
    }
    if (event.key === 'Escape' && preview() && !document.querySelector('dialog[open], .workspace-context-menu, [role="menu"]:popover-open')) {
      if (returnLink()) returnToLink()
      else setPreview(undefined)
      return
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return
    switch (event.key.toLowerCase()) {
      case ',':
        if (desktop) { event.preventDefault(); openSettings() }
        break
      case 'z': {
        // Focus can end up on the page itself (after a menu closes, say). ⌘Z then belongs to the
        // document rather than to nothing; text fields and the editor handle it themselves.
        const active = document.activeElement
        const typing = active instanceof HTMLElement && (active.isContentEditable || active.matches('input, textarea, select'))
        if (event.defaultPrevented || typing || document.querySelector('dialog[open]') || !handle || !editorIsEditable()) break
        event.preventDefault()
        if (event.shiftKey) handle.editor.commands.redo()
        else handle.editor.commands.undo()
        break
      }
      case '\\':
        if (document.querySelector('dialog[open]')) return
        event.preventDefault()
        toggleSidebar()
        break
      case 'o':
        event.preventDefault()
        if (!restoringWorkspace()) void (event.shiftKey ? openWorkspace() : openFile())
        break
      case 'g':
        if (!event.shiftKey || !gallery() || !editorIsEditable()) break
        event.preventDefault()
        gallery()!.toggle()
        break
      case 's':
        event.preventDefault()
        if (event.shiftKey) {
          if (path() && (!emptyAfterDeletion() || preview())) void saveAs()
          break
        }
        showAutoSaveHint()
        break
    }
  }

  onSettled(() => {
    if (!desktop) return
    if (mac) {
      void invoke('set_menu_locale', { locale }).catch(console.error)
      void invoke<number | null>('title_bar_button_center').then((center) => {
        if (!disposed && center !== null && center > 0 && Number.isFinite(center)) setTitleBarButtonCenter(`${center}px`)
      }).catch(() => {})
    }
    if (!restored) {
      void desktopWorkspace.restoreRoot().then(async (current) => {
        if (disposed) return
        if (current) setWorkspace(current)
        const session = takeLanguageSession()
        if (session) {
          const target = session.path
          if (target) await runFileAction(editor => openDocument(editor, target), 'Could not open')
          if (disposed) return
          showSidebar(session.sidebarVisible)
          setPreview(session.preview)
          restorePosition(session)
        } else if (import.meta.env.DEV) {
          const document = await invoke<string | null>('restore_document')
          if (!document || disposed) return
          await runFileAction((editor) => openDocument(editor, document), 'Could not open')
          try {
            const position = JSON.parse(localStorage.getItem('onebox:dev-position') ?? 'null')
            if (position?.path === document) {
              showSidebar(position.sidebarVisible !== false)
              restorePosition(position)
            }
          } catch { /* Older development sessions may have no saved position. */ }
        }
      }).catch(() => { if (!disposed) setFailure(t('Could not load workspace')) }).finally(() => {
        if (disposed) return
        setRestoringWorkspace(false)
        // Notes that were open when the app was closed.
        if (quickNotes.waiting(path()).length) void runFileAction(async () => { await settleQuickNotes(); return true }, 'Could not save')
      })
    }
    // Opening Research or the daily news does not have to wait for its code then.
    const stopMaintenance = scheduleAssetMaintenance(workspaceIdle, maintainAssets)
    const preload = desktop ? setTimeout(() => void loadResearch().catch(() => {}), 3000) : undefined
    const settingsMenu = mac ? listen('onebox-settings', openSettings).catch(() => undefined) : undefined
    window.addEventListener('keydown', onKeydown)
    const stopUpdates = appUpdate.start()
    const stopUpdateNews = appUpdate.listen(state => setNewVersion(state.found?.version))
    const onWindowFocus = () => {
      if (!loading()) handle?.refreshImages()
      scheduleDiskCheck(0)
    }
    window.addEventListener('focus', onWindowFocus)
    const fileDrops = desktop ? listenForFileDrops().catch(() => { setFailure(t('Import failed')) }) : undefined
    let decidingClose = false
    const listener = getCurrentWindow().onCloseRequested(async (event) => {
      if (busy || !handle || decidingClose) {
        event.preventDefault()
        return
      }
      if (researchBusy()) {
        decidingClose = true
        try {
          const yes = t('Minimize and continue')
          const no = t('Stop and quit')
          const choice = await showMessage(t('Research is still running. Quitting Onebox will stop it.'), {
            title: 'Onebox', buttons: { yes, no, cancel: t('Cancel') },
          })
          if (choice !== no && choice !== 'No') {
            event.preventDefault()
            if (choice === yes || choice === 'Yes') await getCurrentWindow().minimize()
            return
          }
        } catch {
          event.preventDefault()
          return
        } finally { decidingClose = false }
      }
      if (!await saveTitle()) {
        event.preventDefault()
        return
      }
      busy = true
      setEditable(handle, false)
      if (await flush()) return

      event.preventDefault()
      busy = false
      setEditable(handle, editorIsEditable())
    }).catch(() => {
      setFailure(t('Could not save'))
    })
    return () => {
      stopMaintenance()
      stopUpdates()
      stopUpdateNews()
      clearTimeout(preload)
      void settingsMenu?.then(unlisten => unlisten?.())
      window.removeEventListener('keydown', onKeydown)
      window.removeEventListener('focus', onWindowFocus)
      void listener.then((unlisten) => unlisten?.())
      void fileDrops?.then((unlisten) => unlisten?.())
    }
  })

  let previousEditor: Pick<DevelopmentSnapshot, 'path' | 'editorState' | 'scrollTop' | 'focused'> | undefined
  let disposeEditorMetrics: (() => void) | undefined
  const onEditorDispose = (editor: EditorHandle) => {
    if (!import.meta.env.DEV || handle !== editor) return
    disposeEditorMetrics?.()
    disposeEditorMetrics = undefined
    if (disposed) return
    const { view, state, isFocused } = editor.editor
    previousEditor = {
      path: loadBefore ? loadBefore.path : path(),
      editorState: loadBefore?.state ?? state,
      scrollTop: loadBefore?.scrollTop ?? view.dom.closest('.editor-scroll')?.scrollTop ?? 0,
      focused: isFocused,
    }
  }

  const onReady = (editor: EditorHandle) => {
    handle = editor
    if (import.meta.env.DEV) {
      const snapshot = previousEditor ?? developmentSession.snapshot
      previousEditor = undefined
      developmentSession.snapshot = undefined
      if (snapshot?.editorState && snapshot.path === path()) {
        const view = editor.editor.view
        const old = snapshot.editorState
        const plugins = view.state.plugins
        const clean = old.doc === savedDoc
        view.updateState(old.schema === view.state.schema
          ? old.reconfigure({ plugins })
          : EditorState.fromJSON({ schema: view.state.schema, plugins }, old.toJSON()))
        if (clean) savedDoc = view.state.doc
        else if (path() && !readonly()) onUpdate(view.state.doc, editedDoc === old.doc)
        const scroller = view.dom.closest('.editor-scroll')
        requestAnimationFrame(() => {
          if (editor.editor.isDestroyed) return
          if (scroller) scroller.scrollTop = snapshot.scrollTop
          if (snapshot.focused && editorIsEditable()) view.focus()
        })
      } else {
        // A freshly mounted editor contains a placeholder. Never save it over the open file.
        const target = path()
        if (target) {
          savedDoc = editor.editor.state.doc
          void runFileAction((handle) => readDocument(handle, target, false), 'Could not open')
        }
      }
    }
    setEditable(editor, !busy && editorIsEditable())
    openPendingEntry()
    if (!import.meta.env.DEV) return

    const dev = window as Window & {
      __oneboxLoad?: (text: string) => void
      __oneboxMetrics?: () => ReturnType<typeof metrics>
    }
    const metrics = () => ({
      ...collectMetrics(editor.editor.view),
      documentNodes: document.querySelectorAll('*').length,
      viewport: { ...editor.viewportMetrics },
    })
    dev.__oneboxLoad = (text) => {
      if (path() || busy) throw new Error('Close the current document before loading a benchmark')
      editor.loadMarkdown(text)
    }
    dev.__oneboxMetrics = metrics
    const interval = setInterval(() => console.debug('[onebox metrics]', metrics()), 2000)
    disposeEditorMetrics = () => {
      clearInterval(interval)
      delete dev.__oneboxLoad
      delete dev.__oneboxMetrics
    }
  }

  onCleanup(() => disposeEditorMetrics?.())
  onCleanup(clearSaveTimers)
  onCleanup(() => clearTimeout(diskCheckTimer))
  onCleanup(() => clearTimeout(autoSaveHintTimer))
  onCleanup(() => clearTimeout(mediaCopyTimer))
  onCleanup(pauseTitle)
  onCleanup(() => { disposed = true; cancelLoad = true })

  function restorePosition(position: EditorPosition) {
    if (!position.path || position.path !== path() || !handle) return
    const editor = handle.editor
    const { doc, tr } = editor.state
    const place = (at: number) => doc.resolve(Math.min(doc.content.size, Math.max(0, at)))
    // The remembered position may be between blocks, where there is no text to select.
    editor.view.dispatch(tr.setSelection(TextSelection.between(place(position.from), place(position.to))))
    const scroller = editor.view.dom.closest('.editor-scroll')
    requestAnimationFrame(() => { if (scroller) scroller.scrollTop = position.scrollTop })
  }

  if (import.meta.hot) {
    const capture = () => {
      const state = loadBefore?.state ?? handle?.editor.state
      developmentSession.snapshot = {
        path: loadBefore ? loadBefore.path : path(),
        readonly: loadBefore?.readonly ?? readonly(),
        workspace: workspace(), preview: preview(), sidebarVisible: sidebarVisible(),
        emptyAfterDeletion: loadBefore?.emptyAfterDeletion ?? emptyAfterDeletion(),
        savedDoc, loadedPath, editedDoc, writer, diskVersion, editorState: state, schemaSource: schema,
        scrollTop: loadBefore?.scrollTop ?? handle?.editor.view.dom.closest('.editor-scroll')?.scrollTop ?? 0,
        focused: handle?.editor.isFocused ?? false,
      } satisfies DevelopmentSnapshot
    }
    const saveSession = async (id: string) => {
      if ((titleDraft() || titleWrite) && !await saveTitle()) throw new Error(t('Could not save the file name. The window is still open.'))
      developmentPreparing = id
      if (handle && !handle.editor.isDestroyed) setEditable(handle, false)
      // Give up before the dev bridge's 30 s timeout so the script reports why instead of a bare timeout.
      const deadline = Date.now() + 20000
      while (busy && !disposed && developmentPreparing === id && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      if (disposed) throw new Error('Wait for the current hot update to finish')
      if (busy) throw new Error('A file operation has not finished after 20 s (busy); restart refused to avoid losing it')
      if (developmentPreparing !== id) throw new Error('Restart cancelled')
      if (!await flush()) throw new Error(t('Could not save. The window is still open.'))
      if (developmentPreparing !== id) throw new Error('Restart cancelled')
      await invoke('remember_document', { path: path() })
      if (developmentPreparing !== id) throw new Error('Restart cancelled')
      localStorage.setItem('onebox:dev-position', JSON.stringify(editorPosition()))
    }
    const prepare = async ({ id }: { id: string }) => {
      try {
        await saveSession(id)
      } catch (error) {
        try {
          resume({ id })
        } finally {
          sendDevelopment('onebox:prepared', { id, error: String(error) })
        }
        return
      }
      sendDevelopment('onebox:prepared', { id })
    }
    const resume = ({ id }: { id?: string }) => {
      if (id && developmentPreparing !== id) return
      developmentPreparing = undefined
      if (handle && !disposed) {
        setEditable(handle, !busy && editorIsEditable())
        resumeFileActions()
      }
    }
    const focus = () => { if (desktop) void invoke('focus_window') }
    const saveForReload = async () => {
      if (developmentPreparing || disposed) return
      const id = crypto.randomUUID()
      try {
        await saveSession(id)
        // A navigation that never starts must not leave the editor read-only.
        setTimeout(() => resume({ id }), 2000)
      } catch (error) {
        resume({ id })
        throw error
      }
    }
    onCleanup(connectDevelopment({ prepare, resume, focus, capture, saveForReload: desktop ? saveForReload : undefined }))
    createEffect(restoringWorkspace, (restoring) => {
      if (!restoring) sendDevelopment('onebox:ready', { native: desktop })
    })
  }

  const renderSidebar = (current?: WorkspaceRoot) => (
    <WorkspaceSidebar
      workspace={current} visible={sidebarVisible()} restoring={restoringWorkspace()}
      active={activeFile() ?? (emptyAfterDeletion() ? lockedNote() : undefined) ?? null} reveal={workspaceReveal()} revision={workspaceRevision()}
      pending={pendingOpen()?.entry.path} rootDrop={rootDrop()}
      importTarget={rootDrop() === 'active' ? undefined : importTarget()}
      displayName={displayedName} renamed={workspaceRename()}
      selectionReset={selectionReset()} onSelectionReady={setWorkspaceSelection}
      onOpen={openWorkspaceEntry} onOpenFile={openFile} onOpenWorkspace={() => void openWorkspace()}
      onSearch={desktop ? openNoteSearch : undefined} onNewNote={desktop ? () => void newQuickNote() : undefined} onSeal={desktop ? entry => void sealNote(entry) : undefined} onLock={vaultOpen() ? () => void lockVault() : undefined} gallery={shownAsGallery}
      aiSession={aiSession} canSummarize={workspaceIdle} updates={updates} aiWorking={file => aiWorking().includes(file) || updates.checking(file)}
      onUpdateFolder={updateFolder}
      onRevealLocation={revealFile}
      onCreate={createWorkspaceEntry} onMove={moveWorkspaceEntry} onTrash={trashWorkspaceEntry} onRename={renameEntry} onRenameRoot={renameRoot}
      onCopy={mac ? copyWorkspaceEntriesToClipboard : undefined} onPaste={pasteWorkspaceEntry}
      onPasteSystem={mac ? pasteWorkspaceClipboard : undefined}
    />
  )

  return (
    <main class={['app', { 'workspace-open': desktop && sidebarVisible(), 'workspace-resizing': resizingSidebar(), 'side-pinned': sidePin() !== undefined && !wechat(), 'side-instant': sideInstant(), 'content-held': contentHold() !== undefined, 'first-sliding': firstSliding() }]}
      style={{ '--workspace-preferred-width': `${sidebarWidth()}px`, '--side-pinned-main': `${sidePin() ?? 0}px`, '--held-content': `${contentHold() ?? 0}px`, '--traffic-light-center': titleBarButtonCenter() }}>
      <Show when={desktop}>
        <header class={['window-bar', { 'window-bar-mac': mac }]} inert={selectionFilePreviewOpen()}>
          <div class="window-drag-region" data-tauri-drag-region="" aria-hidden="true" />
          <button type="button" class="sidebar-toggle" ref={sidebarToggle} data-activate-on-release
            aria-label={sidebarLabel()} aria-expanded={sidebarVisible() ? 'true' : 'false'} aria-controls="workspace-sidebar"
            title={`${sidebarLabel()}（${mac ? '⌘' : 'Ctrl+'}\\）`} onClick={toggleSidebar}>
            <span class="sidebar-toggle-symbol" aria-hidden="true" />
          </button>
          <Show when={!!researchActivity() || panelOpen() || (!preview() && !selectionPreview() && !openingEntry())}>
            <Show when={news}><button type="button" class="daily-news-toggle" data-activate-on-release
              aria-expanded={navigation.view() === 'news' ? 'true' : 'false'} onClick={toggleNews}
              aria-label={newsUnread() ? t('New daily brief') : t('Daily news')}>
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round">
                <rect x="2" y="2.5" width="12" height="11" rx="1.6" /><path d="M4.5 5.5h7M4.5 8h7m-7 2.5H9" />
              </svg>
              {t('Daily news')}
              <Show when={newsUnread()}><span class="news-unread" title={t('New daily brief')} /></Show>
            </button></Show>
            <button type="button" class="daily-news-toggle reader-toggle" data-activate-on-release
              aria-expanded={navigation.view() === 'reader' ? 'true' : 'false'} onClick={toggleReader}>
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
                <path d="M3 3a10 10 0 0 1 10 10M3 7.2A5.8 5.8 0 0 1 8.8 13" /><circle cx="3.9" cy="12.1" r="1.1" fill="currentColor" stroke="none" />
              </svg>
              {t('Subscriptions')}
              <Show when={reader?.news() && navigation.view() !== 'reader'}><span class="news-unread" role="img" aria-label={t('New articles')} title={t('New articles')} /></Show>
            </button>
            <Show when={research.enabled}>
              <button type="button" class="source-search-toggle" data-activate-on-release
                aria-expanded={navigation.view() === 'search' ? 'true' : 'false'} title={researchLabel()} aria-label={researchLabel()}
                onClick={() => toggleSearch('home')}>
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
                  <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
                </svg>
                Research
                <Show when={researchActivity()}><ResearchMark /></Show>
              </button>
            </Show>
          </Show>
        </header>
      </Show>
      <div class="editor-layout">
        <Show when={desktop}>
          <div class="workspace-slot" ref={workspaceSlot} inert={selectionFilePreviewOpen()}>
            <Show when={workspace()} keyed fallback={renderSidebar()}>
              {(current) => renderSidebar(current)}
            </Show>
            <Show when={sidebarVisible() && !selectionFilePreviewOpen()}>
              <WorkspaceResizeHandle width={sidebarWidth()} onWidth={resizeFirst} onResize={resizing => { setResizingSidebar(resizing); holdDivider(resizing) }} />
            </Show>
          </div>
        </Show>
        <div class={['editor-content', { 'editor-search-split': splitSearch() }]}>
          <Show when={researchOpened()}>
            <Loading>
              <ResearchPanels navigation={navigation} siteSearch={mac} news={news} xBriefs={xBriefs} reader={reader} saveArticle={saveReaderArticle} noteFolder={() => { const root = noteRoot(); return root && inbox.folder(root) }} openNote={openReaderNote} widen={windowGrowth && widenReader}
                onActivity={searchActivity} onInsert={insertClip}
                onExternal={url => void desktopAttachments.openWeb(url).catch(() => setFailure(t('Could not open')))} />
            </Loading>
          </Show>
          <Show when={splitSearch()}>
            <div class="research-divider">
              <PanelDivider label={t('Resize Research and Markdown')} controls="research-note"
                onResizing={resizeNote} onResizeBy={delta => {
                  if (splitWidth) setNoteShare(Math.max(0.25, Math.min(0.7, (startWidth + delta) / splitWidth)))
                }} />
            </div>
          </Show>
          <div ref={notePane} id="research-note" style={{ '--note-share': `${noteShare() * 100}%` }}
            inert={(panelOpen() && !splitSearch()) || !!selectionPreview()}
            class={['editor-current-content', { 'editor-current-content-covered': (panelOpen() && !splitSearch()) || !!selectionPreview() }]}>
            <div class="editor-document" style={{
              '--wechat-width': `${wechatWidth}px`, '--ai-width': `${aiWidth()}px`,
              '--wechat-main': wechat() && wechatMain() ? `${wechatMain()}px` : undefined,
              '--wechat-reveal': wechatReveal() === undefined ? undefined : `${wechatReveal()}px`,
              '--ai-document-limit': aiDocumentLimit() ? `${aiDocumentLimit()}px` : undefined,
            }} inert={!!preview() || !!openingEntry() || emptyAfterDeletion()}
              hidden={!!preview() || !!openingEntry() || emptyAfterDeletion()}>
              <div class="editor-document-main">
                <Show when={path()}>
                  <header class="file-preview-toolbar">
                    <Show when={isSealed(path() ?? '')}><button type="button" class="file-lock" title={t('Lock now')} aria-label={t('Lock now')} onClick={() => void lockVault()}><WorkspaceEntryIcon lock /></button></Show>
                    <FileName name={plainName(nameOf(path() ?? ''))} back={fileBackAction(path())} edit={desktop && path() ? titleEdit(fileEntry(path()!)) : undefined} />
                    <div class="file-save-hint" role="status">{autoSaveMessage()}</div>
                    <Show when={desktop}>
                      <div class="file-preview-actions document-actions">
                      <div class="document-gallery-tools" ref={setGalleryTools} />
                      <Show when={isNote(path() ?? '')}>
                        {/* The gallery shows no body text to search. */}
                        <Show when={!gallery()?.layout()}>
                          <button type="button" class="md-find-toggle" title={t('Find in document')}
                            aria-label={t('Find in document')} aria-expanded={finding() ? 'true' : 'false'} disabled={!canFind()} onClick={openFind}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                              <circle cx="6.7" cy="6.7" r="4.6" /><path d="M10.2 10.2 14 14" stroke-linecap="round" />
                            </svg>
                          </button>
                        </Show>
                        <Show when={aiAllowed()}><MarkdownExport path={path()!} disabled={loading() || !!openingEntry()} status={setExportStatus}
                          onWechat={openWechat}
                          snapshot={() => handle && documentWithoutEmptyContinuation(handle.editor.state)} /></Show>
                      </Show>
                      <Show when={aiAllowed()}><AiSidebarToggle open={aiOpen()} onOpen={openAi} onClose={closeAi}
                        ref={(button) => { aiToggle = button }} /></Show>
                      </div>
                    </Show>
                  </header>
                </Show>
                <Show when={desktop && externalChange() && externalChange() === path() ? path() : undefined}>{(document) => (
                  <div class="external-change" role="alert">
                    <span>{t('This file changed outside Onebox. You have unsaved edits.')}</span>
                    <div class="external-change-actions">
                      <button type="button" onClick={() => void reloadFromDisk(document())}>{t('Load external version')}</button>
                      <button type="button" class="external-change-primary" onClick={() => void keepLocalVersion(document())}>{t('Keep my version')}</button>
                    </div>
                  </div>
                )}</Show>
                <Show when={canFind() && handle?.editor && finding()} keyed>
                  {start => <DocumentFind editor={handle!.editor} start={start === true ? undefined : start} close={() => setFinding(false)} />}
                </Show>
                {/* The note is left to the AI meanwhile. It can still be read, searched and copied. */}
                <Show when={!preview() && path() && (updates.checking(path()!) ? 'check' : aiWorking().includes(path()!) && 'write')}>{task =>
                  <div class="editor-ai-busy" role="status">
                    <i aria-hidden="true" />
                    <span>{task() === 'check' ? t('The AI is checking for updates. The text can be edited again afterwards.') : t('The AI is writing. The text can be edited again afterwards.')}</span>
                    <button type="button" onClick={() => { const file = path()!; if (updates.checking(file)) void updates.check(fileEntry(file)); else aiStops.get(file)?.() }}>{t('Stop')}</button>
                  </div>
                }</Show>
                <EditorShell
                  markdown=""
                  onReady={onReady}
                  onDispose={onEditorDispose}
                  onUpdate={onUpdate}
                  onWordCount={(read) => setWordCount({ read })}
                  onQuoteSelection={desktop && path() && aiAllowed() && !loading() && !preview() && !openingEntry() ? sendToAiSidebar : undefined}
                  onInsertAttachment={desktop ? pickAttachment : undefined}
                  onInsertFiles={desktop ? insertFiles : undefined}
                  attachmentStatus={showAttachmentHint() ? attachmentMessage() : undefined}
                  onPasteImages={desktop ? pasteImages : undefined}
                  imageContext={path}
                  onGallery={setGallery}
                  galleryTools={galleryTools}
                  resolveVideo={desktop ? (href) => desktopAttachments.videoUrl(path() ?? '', href) : undefined}
                  readImage={desktop ? (href, document) => {
                    return document ? desktopAttachments.readImage(document, href) : Promise.resolve(undefined)
                  } : undefined}
                  readThumbnail={desktop ? (href, document) => document
                    ? desktopAttachments.readThumbnail(document, href) : Promise.resolve(undefined) : undefined}
                  imageVersion={desktop ? (href, document) => document
                    ? desktopAttachments.imageVersion(document, href) : Promise.resolve('') : undefined}
                  openResource={desktop ? followLink : undefined}
                  onCopyMedia={mac ? copyMedia : undefined}
                  onMediaDetails={desktop ? mediaDetails : undefined}
                  onCopyPreview={canCopyImage ? copyPreview : undefined}
                  mountFilePreview={desktop ? mountFilePreview : undefined}
                  readWebPreview={desktop ? desktopAttachments.webPreview : undefined}
                  sideBrowser={sideBrowserAvailable}
                />
              </div>
              <Show when={wechat()}>{current => <div class="wechat-drawer">
                <Loading fallback={<aside class="wechat-panel">{t('Loading WeChat layout…')}</aside>}><WechatPreview path={current().path} doc={current().doc}
                  close={closeWechat} /></Loading>
              </div>}</Show>
              <Show when={browser()}>{(current) => <BrowserPanel request={current().request} source={current().source}
                onResizing={holdDivider} onResizeBy={resizeSideBy}
                onSource={revealSource} onClose={closeBrowser}
                onExternal={(url) => void desktopAttachments.openWeb(url).catch(() => setFailure(t('Could not open')))} />}</Show>
              <For each={desktop ? [...new Set([...aiWorking(), ...updates.running(), ...(path() && aiAllowed() ? [path()!] : [])])] : []}>
                {(document) => <AiSidebar active={document === path()} open={aiOpen() && document === path()} loading={loading()}
                  onWorking={(working, stop) => { if (stop) aiStops.set(document, stop); setAiWorking((all) => working ? [...new Set([...all, document])] : all.filter((other) => other !== document)) }} title={nameOf(document)} path={document} history={aiHistory(document)}
                  onResumed={() => { if (document === path()) openAi() }}
                  check={updates.checks()[document]} onStopCheck={() => void updates.check(fileEntry(document))}
                  editor={() => loading() || document !== path() ? undefined : handle?.editor}
                  quote={aiQuote()?.path === document ? aiQuote()?.reference : undefined}
                  pickReference={pickAiReference} onQuoteConsumed={consumeAiQuote} onClose={closeAi}
                  onResizing={holdAiDivider} onResizeBy={resizeAiBy} />}
              </For>
            </div>
            <Show when={!openingEntry() && preview()}>
              <FilePreview canRun={sideBrowserAvailable} root={preview()?.workspaceRoot} entry={preview()} back={fileBackAction(preview()?.path)}
                titleEdit={preview() && preview()?.accessible !== false ? titleEdit(preview()!) : undefined}
                onOpenExternal={(application) => {
                  const entry = preview()
                  if (entry) openWorkspaceAttachment(entry, application)
                }}
                onSaveHint={showAutoSaveHint} saveHint={autoSaveMessage()}
                onClose={() => setPreview(undefined)} />
            </Show>
            <Show when={openingEntry()}>{(entry) => (
              <section class="file-preview" aria-label={t('Opening file')}>
                <header class="file-preview-toolbar">
                  <FileName name={entry().name} />
                  <div class="file-save-hint" role="status">{autoSaveMessage()}</div>
                </header>
                <div class={['preview-surface', { 'preview-surface-text': entry().markdown || /\.txt$/iu.test(entry().name) }]}>
                  <PreviewLoading label={t('Opening file…')} />
                </div>
              </section>
            )}</Show>
            <Show when={emptyAfterDeletion() && !preview() && !openingEntry()}>
              <Show when={lockedNote()} fallback={<div class="editor-empty" role="status">{t('No file open')}</div>}>{note => (
                <div class="editor-empty" role="status"><div class="editor-locked">
                  <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8 10.5V7.500a4 4 0 0 1 8 0v3" /></svg>
                  <span>{t('“{0}” is locked', plainName(nameOf(note())))}</span>
                  <button type="button" class="ob-button ob-button-primary" onClick={() => void unlockNote(note())}>{t('Unlock')}</button>
                </div></div>
              )}</Show>
            </Show>
          </div>
          <Show when={selectionPreview()} keyed>{(selection) => (
            <WorkspaceSelectionPreview selection={selection} folderFor={folderFor}
              onFilePreviewOpenChange={setSelectionFilePreviewOpen}
              onOpenExternal={(entry, application) => openWorkspaceAttachment({ ...entry, workspaceRoot: folderFor(entry.path) }, application)}
              onSaveHint={showAutoSaveHint} saveHint={autoSaveMessage()} />
          )}</Show>
        </div>
      </div>
      <Show when={noticeVisible() && !panelOpen() && !selectionPreview() && !!researchActivity()}>
        <div class="research-notice" role="status">
          <button type="button" onClick={() => toggleSearch('results')}>
            <ResearchMark />
            {researchLabel()} <span aria-hidden="true">→</span>
          </button>
          <button type="button" aria-label={t('Dismiss notification')} onClick={() => setNoticeVisible(false)}>×</button>
        </div>
      </Show>
      <Show when={noteSearch()} keyed>{scope => (
        <WorkspaceSearch unlock={() => openVault()} folder={scope.folder} close={() => setNoteSearch(undefined)} onOpen={openFoundNote}
          prepare={() => runFileAction(flush, 'Could not save')} />
      )}</Show>
      <footer class="statusbar" role="status">
        <span title={openingEntry()?.path ?? activeFile() ?? undefined}>{openingEntry()?.name ?? (activeFile() ? nameOf(activeFile()!) : '')}</span>
        <span>{loadingStatus() && (openingEntry() || loading()) ? t('Loading') : saving() ? t('Saving') : workspaceMoving() ? t('Moving') : workspaceImporting() ? t('Importing') : activeFile() && (preview() || readonly()) ? t('Read-only') : ''}</span>
        <span>{mediaCopyMessage() ?? failure() ?? (updates.message() || (importMessage() ?? exportStatus()))}</span>
        <Show when={!panelOpen() && (!desktop || path()) && !selectionPreview() && !preview() && !openingEntry() && !loading() && !emptyAfterDeletion()}>
          <span class="document-word-count" title={t('Counts individual Chinese characters and English words')}>{wordCount().read().toLocaleString(locale)} {t('words')}</span>
        </Show>
        <Show when={desktop}>
          <button type="button" class="plugin-settings-button" aria-label={newVersion() ? t('Settings. Version {0} is available.', newVersion()!) : t('Settings')} title={newVersion() ? t('Version {0} is available.', newVersion()!) : t('Settings')} onClick={openSettings}>
            <Show when={newVersion()}><span class="news-unread" /></Show>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3.4"/>
              <path d="M9.8 2h4.4l.7 2.5 2.1 1.2 2.5-.6 2.2 3.8-1.8 1.9v2.4l1.8 1.9-2.2 3.8-2.5-.6-2.1 1.2-.7 2.5H9.8l-.7-2.5L7 18.3l-2.5.6-2.2-3.8 1.8-1.9v-2.4L2.3 8.9l2.2-3.8 2.5.6 2.1-1.2Z"/>
            </svg>
          </button>
        </Show>
      </footer>
    </main>
  )
}
