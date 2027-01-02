import { folderId, folderPath, namesOf, pathsOf, reorder, sameName } from '../core/noteOrder'
import { onRestore } from '../io/newsBackup'
import { noteOrder } from '../io/noteOrder'
import { t } from '../i18n'
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onSettled, Show, createStore, reconcile, untrack } from 'solid-js'
import { NameField, onInlineNameBlur } from './FileName'
import { showAssets } from '../io/assetMaintenance'
import { automaticAi, type AiSession } from '../io/aiSession'
import { watchNoteSummaries, type NoteDescription } from '../io/noteSummaries'
import WorkspaceEntryIcon from './WorkspaceEntryIcon'
import GalleryStrip from './GalleryStrip'
import ContextMenu, { type ContextAction } from './ContextMenu'
import { isClickFromRelease, reachesDragThreshold } from '../core/buttonClickTolerance'
import { isPrivate, privacyRules, setPrivate } from '../core/aiPrivacy'
import { isSealed } from '../core/sealedNote'
import { desktopWorkspace, workspaceFolderFor, type WorkspaceEntry, type WorkspaceRoot } from '../io/tauri'

interface Directory {
  entries?: WorkspaceEntry[]
  loading: boolean
  error?: string
}

/** Stands for the list of workspace folders, which has no folder of its own. */
const workspaceFolders = '/'
type DropLocation = { folder: string; anchor: string; edge: 'before' | 'after' | 'inside' }

function separator(path: string) {
  return path.startsWith('/') ? '/' : '\\'
}

function childOf(path: string, parent: string, includeSelf = false) {
  const sep = separator(parent)
  return (includeSelf && path === parent) || path.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

function ancestors(root: string, path: string) {
  if (!childOf(path, root) || path === root) return []
  const sep = separator(root)
  let folder = root.endsWith(sep) ? root.slice(0, -1) : root
  return path.slice(folder.length + 1).split(sep).slice(0, -1).map((part) => folder += sep + part)
}

const nameOf = (path: string) => path.split(/[/\\]/u).filter(Boolean).at(-1) ?? path

const isAssetsFolder = (entry: WorkspaceEntry) => entry.directory && entry.name.toLowerCase() === 'assets'

interface SidebarContext {
  view?: boolean
  x: number
  y: number
  trigger: HTMLElement
  toggle?: HTMLElement
  entry?: WorkspaceEntry
}

interface Creation {
  folder: string
  directory: boolean
  trigger: HTMLElement
}

interface ClipboardEntry {
  entry: WorkspaceEntry
  parent: string
}

interface ClipboardNotice {
  paths: ReadonlySet<string>
  message: string
}

export interface WorkspaceSelection {
  selectOnly: (path: string) => void
  entries: () => WorkspaceEntry[]
  showOverview: () => boolean
  remove: (path: string) => void
  copy: (cut: boolean) => void
  canCopy: () => boolean
  cutPaths: () => ReadonlySet<string>
  message: () => string | undefined
  onKeyDown: (event: KeyboardEvent) => void
}

const mac = navigator.platform.startsWith('Mac')
const newNoteKeys = mac ? '⌘N' : 'Ctrl+N'
const searchKeys = mac ? '⇧⌘F' : 'Ctrl+Shift+F'

export default function WorkspaceSidebar(props: {
  workspace?: WorkspaceRoot
  visible: boolean
  restoring: boolean
  active: string | null
  pending?: string
  reveal?: string
  revision: number
  rootDrop?: 'available' | 'active'
  importTarget?: string
  onOpen: (entry: WorkspaceEntry) => void
  updates?: {
    checking: (path: string) => boolean
    check: (entry: WorkspaceEntry) => void
  }
  /** Whether a note is in gallery mode, where the window knows better than the file. */
  gallery?: (entry: WorkspaceEntry) => boolean
  /** Whether the AI is at work on a note, also while another one is open. */
  aiWorking?: (path: string) => boolean
  aiSession?: AiSession
  canSummarize?: () => boolean
  onOpenFile: (folder?: string) => Promise<string | undefined>
  onUpdateFolder?: (removePath?: string) => Promise<void>
  /** Renames a root folder on disk; resolves to its new path. */
  onRenameRoot?: (folder: string, name: string) => Promise<string | undefined>
  onOpenWorkspace: () => void
  onSearch?: (folder?: string) => void
  onNewNote?: () => void
  /** Encrypts a note with its pictures, or decrypts it. */
  onSeal?: (entry: WorkspaceEntry) => void
  /** Locks the encrypted notes. Only given while they are open. */
  onLock?: () => void
  onRevealLocation: (path: string) => Promise<void>
  onCreate: (folder: string, name: string, directory: boolean, onCreated: (entry: WorkspaceEntry) => void) => Promise<void>
  onTrash: (entry: WorkspaceEntry) => Promise<void>
  onRename: (entry: WorkspaceEntry, stem: string) => Promise<string>
  displayName?: (entry: WorkspaceEntry) => string
  renamed?: { source: string; destination: string; name: string }
  selectionReset?: number
  onSelectionReady?: (selection?: WorkspaceSelection) => void
  onMove: (entry: WorkspaceEntry | WorkspaceEntry[], target: string) => Promise<void>
  onCopy?: (entries: WorkspaceEntry[]) => Promise<number>
  onPaste: (entry: WorkspaceEntry, target: string, cut: boolean) => Promise<void>
  onPasteSystem?: (target: string, localChangeCount?: number) => Promise<'local' | 'empty' | 'pasted'>
}) {
  const root = props.workspace?.root ?? ''
  const rootEntriesId = createUniqueId()
  const savedRootOpen = (path: string, fallback: boolean) => {
    try {
      const saved = localStorage.getItem(`onebox:workspace-root-collapsed:${path}`)
      return saved === null ? fallback : saved !== 'true'
    } catch { return fallback }
  }
  const rememberExpanded = (path: string, open: boolean) => {
    try { localStorage.setItem(`onebox:workspace-root-collapsed:${path}`, String(!open)) } catch { /* Keep session state. */ }
  }
  /** Which folders are open as the other computers know it, or will. A change from this is the reader's. */
  const agreed = new Map<string, boolean>([[root, savedRootOpen(root, true)]])
  const [rootExpanded, setRootExpanded] = createSignal(savedRootOpen(root, true))
  const setRootOpen = (open: boolean) => {
    setRootExpanded(open)
    rememberExpanded(root, open)
    if (agreed.get(root) !== open) decide([[root, open]])
  }
  const linked: WorkspaceEntry[] = (props.workspace?.folders ?? []).map(path => ({
    name: nameOf(path), path, directory: true, markdown: false,
  }))
  const roots: WorkspaceEntry[] = root ? [
    { name: nameOf(root), path: root, directory: true, markdown: false }, ...linked,
  ] : []
  const rootPaths = roots.map(entry => entry.path)
  const isRoot = (path: string) => roots.some(entry => entry.path === path)
  const isLinked = (path: string) => linked.some(entry => entry.path === path)
  const owner = (path: string) => workspaceFolderFor(props.workspace, path)
  const parents = (path: string) => {
    const folder = owner(path)
    if (!folder || path === folder) return []
    return folder === root ? ancestors(root, path) : [folder, ...ancestors(folder, path)]
  }
  const [directories, setDirectory] = createStore<Record<string, Directory>>(
    props.workspace ? { [root]: { entries: props.workspace.entries, loading: false } } : {},
  )
  // Which folders are open is kept across launches, below the roots, which remember theirs on their own.
  const expandedKey = `onebox:workspace-expanded:${root}`
  const remembered = (() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(expandedKey) ?? 'null')
      return Array.isArray(saved) ? saved.filter((path): path is string => typeof path === 'string' && !!owner(path) && !isRoot(path)) : undefined
    } catch { return undefined }
  })()
  const [expanded, setExpanded] = createSignal(new Set<string>(remembered))
  for (const path of remembered ?? []) agreed.set(path, true)
  createEffect(expanded, (open) => {
    if (!root) return
    const changes = [...new Set([...open, ...agreed.keys()])].filter((path) => path !== root && open.has(path) !== (agreed.get(path) ?? false))
    if (changes.length) decide(changes.map((path) => [path, open.has(path)]))
    try { localStorage.setItem(expandedKey, JSON.stringify([...open].filter((path) => !isRoot(path)).slice(-300))) } catch { /* Keep session state. */ }
  }, { defer: true })
  const [dragged, setDragged] = createSignal<WorkspaceEntry>()
  const [dropTarget, setDropTarget] = createSignal<DropLocation>()
  const orderKey = `onebox:workspace-order:${root}`
  const [orders, setOrders] = createSignal<Record<string, string[]>>((() => {
    try { return JSON.parse(localStorage.getItem(orderKey) ?? '{}') ?? {} }
    catch { return {} }
  })())
  const rootsKey = 'onebox:workspace-roots'
  /** The names of the workspace folders in the order the reader gave them. */
  const [rootNames, setRootNames] = createSignal<string[]>((() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(rootsKey) ?? '[]')
      return Array.isArray(saved) ? saved.filter((name): name is string => typeof name === 'string') : []
    } catch { return [] }
  })())
  const orderedRoots = createMemo(() => {
    const ranks = new Map(rootNames().map((name, index) => [name, index]))
    const rank = (entry: WorkspaceEntry) => ranks.get(sameName(entry.name)) ?? ranks.size
    return [...roots].sort((first, second) => rank(first) - rank(second))
  })
  const [moving, setMoving] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [selection, setSelection] = createSignal(new Set<string>())
  const selectedFolders = createMemo(() => new Set([...selection()].flatMap((path) => parents(path))))
  const [keepOverview, setKeepOverview] = createSignal(false)
  const [clipboard, setClipboard] = createSignal<{ entries: ClipboardEntry[]; cut: boolean; systemWriteFailed?: boolean }>()
  const [cutMarked, setCutMarked] = createSignal(false)
  const cutPaths = createMemo(() => {
    const item = clipboard()
    return new Set(cutMarked() && item?.cut ? item.entries.map(({ entry }) => entry.path) : [])
  })
  const [clipboardHint, setClipboardHint] = createSignal<ClipboardNotice & { label: string; fromOverview?: boolean }>()
  const [overviewCopyError, setOverviewCopyError] = createSignal<ClipboardNotice>()
  const [pasting, setPasting] = createSignal(false)
  const modeKey = 'onebox:workspace-summaries:' + JSON.stringify([...rootPaths].sort())
  const [summaryMode, setSummaryMode] = createSignal(localStorage.getItem(modeKey) === 'true')
  const [descriptions, setDescriptions] = createSignal(new Map<string, NoteDescription>())
  const [updatingSummaries, setUpdatingSummaries] = createSignal(new Set<string>())
  const [summaryRevision, refreshSummaries] = createSignal(0)
  const chooseMode = (summaries: boolean) => {
    setSummaryMode(summaries)
    localStorage.setItem(modeKey, String(summaries))
  }
  const [context, setContext] = createSignal<SidebarContext>()
  const [creation, setCreation] = createSignal<Creation>()
  const [renaming, setRenaming] = createSignal<string>()
  const [trashEntry, setTrashEntry] = createSignal<WorkspaceEntry>()
  const [renamingRoot, setRenamingRoot] = createSignal<WorkspaceEntry>()
  let tree!: HTMLElement
  let selectionAnchor: string | undefined
  let controlClick: string | undefined
  let lastRowClick: { button: HTMLButtonElement; count: number; repeat: boolean } | undefined
  let systemCopy = Promise.resolve()
  let systemClipboardChangeCount: number | undefined
  let clipboardHintTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
    clearTimeout(clipboardHintTimer)
    props.onSelectionReady?.(undefined)
  })

  const requests = new Map<string, number>()
  const load = async (path: string, refresh = false) => {
    const state = directories[path]
    if (!refresh && (state?.loading || state?.entries)) return
    const cutAtStart = clipboard()
    const generation = (requests.get(path) ?? 0) + 1
    requests.set(path, generation)
    // Set the flag on an existing folder; replacing it would re-run every reader of its entries.
    setDirectory((draft) => {
      const folder = draft[path]
      if (folder) folder.loading = true
      else draft[path] = { entries: undefined, loading: true }
    })
    try {
      const entries = await desktopWorkspace.entries(owner(path) ?? root, path)
      if (disposed || requests.get(path) !== generation) return
      setDirectory((draft) => {
        const folder = draft[path]
        if (folder.entries) reconcile(entries, 'path')(folder.entries)
        else folder.entries = entries
        folder.loading = false
      })
      const item = clipboard()
      if (item?.cut && cutAtStart?.cut && !pasting()) {
        const paths = new Set(entries.map((entry) => entry.path))
        const remaining = item.entries.filter((source) =>
          source.parent !== path || !cutAtStart.entries.includes(source) || paths.has(source.entry.path))
        if (remaining.length !== item.entries.length) {
          setClipboard(remaining.length ? { ...item, entries: remaining } : undefined)
        }
      }
    } catch {
      if (disposed || requests.get(path) !== generation) return
      setDirectory((draft) => {
        draft[path].loading = false
        draft[path].error = t('Could not read directory')
      })
    }
  }

  createEffect(() => [props.active, props.reveal], (paths) => {
    if (!root) return
    // The document of the last launch does not reopen a folder that was closed on purpose.
    if (remembered && untrack(() => props.restoring) && !paths[1]) return
    const folders = new Set(paths.flatMap((path) => path ? parents(path) : []))
    if (!folders.size) return
    setExpanded((open) => new Set([...open, ...folders]))
    for (const folder of folders) void untrack(() => load(folder))
  })

  // The folder is resolved where the workspace is tracked; the callback only writes, through updaters.
  let applied: typeof props.renamed
  createEffect(() => props.renamed && { rename: props.renamed, parent: parents(props.renamed.source).at(-1) ?? root }, (change) => {
    if (!change || change.rename === applied) return
    applied = change.rename
    const { rename, parent } = change
    discardClipboard(rename.source)
    setDirectory((draft) => {
      const entry = draft[parent]?.entries?.find((entry) => entry.path === rename.source)
      if (entry) Object.assign(entry, { path: rename.destination, name: rename.name })
    })
    updateOrders((current) => {
      const order = current[parent]
      return order?.includes(rename.source)
        ? { ...current, [parent]: order.map((path) => path === rename.source ? rename.destination : path) }
        : current
    })
  }, { defer: true })

  const refresh = () => {
    if (!root) return
    void load(root, true)
    const open = expanded()
    const folders = new Set(selectedFolders())
    for (const path of open) {
      if (parents(path).every((parent) => open.has(parent))) folders.add(path)
    }
    for (const path of folders) void load(path, true)
  }
  createEffect(() => props.revision, () => untrack(refresh), { defer: true })

  // Keep the tree in sync with changes made outside Onebox: watch the root and every visible folder.
  const visibleFolders = () => {
    if (!root) return ''
    const open = expanded()
    const folders = [root]
    for (const path of open) {
      if (parents(path).every((parent) => open.has(parent))) folders.push(path)
    }
    return folders.sort().join('\n')
  }
  createEffect(visibleFolders, (key) => {
    if (!key) return
    const folders = key.split('\n')
    const watched = new Set(folders)
    const sep = separator(root)
    const due = new Set<string>()
    let summariesChanged = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let watching = true
    let stop: (() => Promise<void>) | undefined
    const queue = (changed: Iterable<string>) => {
      for (const folder of changed) due.add(folder)
      clearTimeout(timer)
      timer = setTimeout(() => {
        for (const folder of due) void load(folder, true)
        due.clear()
        if (summariesChanged) {
          summariesChanged = false
          refreshSummaries(n => n + 1)
        }
      }, 120)
    }
    void desktopWorkspace.watchDirectories(folders, ({ paths, type }) => {
      if (!watching || (typeof type === 'object' && 'access' in type)) return
      const changed = new Set<string>()
      for (const path of paths) {
        if (watched.has(path)) changed.add(path)
        const parent = path.slice(0, path.lastIndexOf(sep))
        if (watched.has(parent)) changed.add(parent)
      }
      if (summaryMode() && paths.some(path => /\.(md|markdown)$/iu.test(path))) summariesChanged = true
      // The watcher may report a different spelling of the path (for example a resolved symlink).
      queue(changed.size ? changed : folders)
    }).then((unwatch) => {
      if (!watching) return unwatch()
      stop = unwatch
    }).catch(() => { /* Window focus still refreshes the tree. */ })
    return () => {
      watching = false
      clearTimeout(timer)
      if (stop) void stop().catch(() => {})
    }
  })
  const refreshOnFocus = () => untrack(refresh)
  window.addEventListener('focus', refreshOnFocus)
  onCleanup(() => window.removeEventListener('focus', refreshOnFocus))
  createEffect(clipboard, (item) => {
    if (!props.onCopy || !item?.cut) return
    const sources = new Map(item.entries.map(({ entry, parent }) => [entry.path, parent]))
    const folders = new Set(sources.values())
    let watching = true
    let stop: (() => Promise<void>) | undefined
    const refreshCutSource = () => {
      for (const folder of folders) void load(folder, true)
    }
    window.addEventListener('focus', refreshCutSource)
    void desktopWorkspace.watchDirectories([...folders], ({ paths, type }) => {
      if (!watching || (typeof type === 'object' && 'access' in type)) return
      if (!paths.length) {
        refreshCutSource()
        return
      }
      const changed = new Set(paths.map((path) => folders.has(path) ? path : sources.get(path)))
      for (const folder of changed) {
        if (folder !== undefined) void load(folder, true)
      }
    }).then((unwatch) => {
      if (!watching) return unwatch()
      stop = unwatch
      // Catch a move that happened before the native watcher was attached.
      refreshCutSource()
    }).catch(() => { /* Refresh on focus if the filesystem cannot be watched. */ })
    return () => {
      watching = false
      window.removeEventListener('focus', refreshCutSource)
      if (stop) void stop().catch(() => {})
    }
  })

  createEffect(() => {
    const file = props.reveal
    if (!props.visible || !root || !file || !owner(file)) return
    const chain = [root, ...parents(file), file]
    if (chain.slice(1).every((path, index) =>
      (isLinked(path) || directories[chain[index]]?.entries?.some((entry) => entry.path === path)))) return file
  }, (file) => {
    if (!file) return
    const frame = requestAnimationFrame(() => {
      const row = tree.querySelector(`[data-workspace-entry="${CSS.escape(file)}"]`)
      row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  })

  const expand = (path: string) => {
    setExpanded((open) => new Set([...open, path]))
    void load(path)
  }

  onSettled(() => {
    for (const folder of linked) {
      if (!savedRootOpen(folder.path, false) && props.reveal !== folder.path) continue
      // As it was left, which is nothing new.
      agreed.set(folder.path, savedRootOpen(folder.path, false))
      expand(folder.path)
    }
    if (remembered?.length) void Promise.all(remembered.map((path) => load(path))).then(() => {
      if (disposed) return
      // Deleted or moved since.
      const gone = remembered.filter((path) => directories[path]?.error)
      for (const path of gone) agreed.delete(path)
      if (gone.length) setExpanded((open) => new Set([...open].filter((path) => !gone.includes(path))))
    })
  })

  const toggle = (path: string) => {
    if (isRoot(path)) rememberExpanded(path, !expanded().has(path))
    if (!expanded().has(path)) return expand(path)
    const open = new Set(expanded())
    open.delete(path)
    setExpanded(open)
  }

  const canMoveTo = (entry: WorkspaceEntry, target: string) => {
    const sep = separator(entry.path)
    const parent = entry.path.slice(0, entry.path.lastIndexOf(sep))
    const destination = target.endsWith(sep) ? target.slice(0, -1) : target
    return destination !== parent && (!entry.directory || !childOf(target, entry.path, true))
  }

  const orderedEntries = (folder: string) => {
    // Saved orders also include automatically placed entries, so keep assets last
    // even when an older order ranks it ahead of newly added documents.
    const entries: WorkspaceEntry[] = []
    const assets: WorkspaceEntry[] = []
    for (const entry of directories[folder]?.entries ?? []) {
      if (entry.name === '.DS_Store') continue
      if (!isAssetsFolder(entry)) entries.push(entry)
      else if (showAssets()) assets.push(entry)
    }
    const order = orders()[folder]
    if (Array.isArray(order)) {
      const ranks = new Map(order.map((path, index) => [sameName(path), index]))
      entries.sort((first, second) =>
        (ranks.get(sameName(first.path)) ?? order.length) - (ranks.get(sameName(second.path)) ?? order.length))
    }
    return entries.concat(assets)
  }

  const collectFiles = (
    includeFolder: (path: string) => boolean,
    includeFile: (path: string) => boolean = () => true,
    includeRoot = true,
  ) => {
    const items: ClipboardEntry[] = []
    const visit = (parent: string) => {
      for (const entry of orderedEntries(parent)) {
        if (entry.accessible === false) continue
        if (entry.directory) {
          if (includeFolder(entry.path)) visit(entry.path)
        } else if (includeFile(entry.path)) items.push({ entry, parent })
      }
    }
    for (const folder of orderedRoots()) {
      if (folder.path === root ? includeRoot : includeFolder(folder.path)) visit(folder.path)
    }
    return items
  }
  const visibleFiles = createMemo(() => collectFiles((path) => expanded().has(path), undefined, rootExpanded()))
  const inGallery = (entry: WorkspaceEntry) => entry.markdown && !!(props.gallery?.(entry) ?? entry.gallery)
  /** The notes that get a description. Galleries show their first pictures instead, and encrypted notes stay unread. */
  const summaryPaths = createMemo(() => {
    const paths = new Set<string>()
    if (!summaryMode()) return paths
    summaryRevision()
    void props.revision
    const rules = privacyRules()
    for (const { entry } of visibleFiles()) {
      const folder = owner(entry.path)
      if (folder && entry.markdown && !inGallery(entry) && !isSealed(entry.path) && !isPrivate(entry.path, folder, rules)) paths.add(entry.path)
    }
    return paths
  })
  // Selecting a different file can recreate the expanded-folder set. Keep an
  // in-flight summary batch when the actual list and revision haven't changed.
  createEffect(() => props.visible && !props.restoring && summaryPaths().size
    ? JSON.stringify([props.revision, summaryRevision(), props.aiSession?.automatic() ?? automaticAi(), [...summaryPaths()]]) : '', key => {
    if (!key) return
    const paths = [...untrack(summaryPaths)]
    return watchNoteSummaries(paths, owner, () => !moving() && !pasting() && (props.canSummarize?.() ?? true),
      setDescriptions, { session: props.aiSession, previous: untrack(descriptions), updating: setUpdatingSummaries })
  })
  const summaryTitle = (path: string) => {
    const row = descriptions().get(path)
    if (!row) return ''
    const source = row.stale ? t('Previous summary') : row.generated ? t('AI summaries') : t('Local excerpt')
    return source + ' · ' + row.text
  }
  const selectedEntries = createMemo(() => {
    const paths = selection()
    if (!paths.size) return []
    const folders = selectedFolders()
    return collectFiles((path) => folders.has(path), (path) => paths.has(path))
  })
  const overviewEntries = createMemo(() => selectedEntries().map(({ entry }) => entry))
  const clearSelection = () => {
    selectionAnchor = undefined
    setKeepOverview(false)
    setSelection(new Set<string>())
  }
  createEffect(() => props.selectionReset, clearSelection, { defer: true })

  const removeFromOverview = (path: string) => {
    if (!selection().has(path)) return
    setKeepOverview(true)
    setSelection((paths) => new Set([...paths].filter((selected) => selected !== path)))
    if (selectionAnchor === path) selectionAnchor = selectedEntries().findLast(({ entry }) => entry.path !== path)?.entry.path
  }

  const selectFile = (path: string, event: MouseEvent) => {
    setKeepOverview(false)
    const toggle = event.ctrlKey || event.metaKey
    if (event.shiftKey) {
      const paths = visibleFiles().map(({ entry }) => entry.path)
      const anchor = paths.indexOf(selectionAnchor ?? props.active ?? '')
      const end = paths.indexOf(path)
      if (anchor !== -1 && end !== -1) {
        const range = paths.slice(Math.min(anchor, end), Math.max(anchor, end) + 1)
        setSelection(new Set(toggle ? [...selection(), ...range] : range))
        return
      }
    }
    selectionAnchor = path
    const next = new Set(toggle ? selection() : [])
    if (next.has(path)) next.delete(path)
    else next.add(path)
    setSelection(next)
  }

  const keepOrders = (updated: Record<string, string[]>) => {
    try { localStorage.setItem(orderKey, JSON.stringify(updated)) } catch { /* Keep session order. */ }
  }
  /** Folders put in order here that the kept order does not know about yet. */
  const unsaved = new Map<string, number>()
  /** Passes on what the reader has put in order, so that it is the same on their other computers. */
  function shareOrders(before: Record<string, string[]>, updated: Record<string, string[]>) {
    if (!noteOrder.enabled()) return
    for (const [folder, paths] of Object.entries(updated)) {
      const id = paths !== before[folder] && Array.isArray(paths) && folderId(rootPaths, folder)
      if (!id) continue
      unsaved.set(folder, (unsaved.get(folder) ?? 0) + 1)
      void noteOrder.save(id, namesOf(paths)).catch(() => {}).finally(() => {
        const left = unsaved.get(folder)! - 1
        if (left) unsaved.set(folder, left)
        else unsaved.delete(folder)
      })
    }
  }
  const saveOrders = (updated: Record<string, string[]>) => {
    const before = orders()
    setOrders(updated)
    keepOrders(updated)
    shareOrders(before, updated)
  }
  /** Changes the saved order from its current value without reading the signal here. */
  function updateOrders(change: (current: Record<string, string[]>) => Record<string, string[]>) {
    setOrders((current) => {
      const updated = change(current)
      if (updated !== current) {
        keepOrders(updated)
        queueMicrotask(() => shareOrders(current, updated))
      }
      return updated
    })
  }
  /** Takes over the order that was set last, here or on another computer. */
  async function followOrders() {
    const known = Object.fromEntries(Object.entries(untrack(orders)).flatMap(([folder, paths]) => {
      const id = Array.isArray(paths) && folderId(rootPaths, folder)
      return id ? [[id, namesOf(paths)]] : []
    }))
    if (roots.length > 1) known[workspaceFolders] = untrack(rootNames).length ? untrack(rootNames) : namesOf(rootPaths)
    const kept = await noteOrder.load(known).catch(() => undefined)
    if (!kept || disposed) return
    const folders = kept[workspaceFolders]
    if (folders && !rootsUnsaved && folders.join('/') !== untrack(rootNames).join('/')) keepRoots(folders)
    setOrders((current) => {
      const updated = { ...current }
      let changed = false
      for (const [id, names] of Object.entries(kept)) {
        const folder = folderPath(rootPaths, id)
        if (!folder || unsaved.has(folder) || namesOf(current[folder] ?? []).join('/') === names.join('/')) continue
        updated[folder] = pathsOf(folder, names)
        changed = true
      }
      if (!changed) return current
      keepOrders(updated)
      return updated
    })
  }
  let decisions = 0
  let deciding = Promise.resolve()
  /** Passes on which folders the reader opened and closed. */
  function decide(changes: [string, boolean][]) {
    for (const [path, open] of changes) agreed.set(path, open)
    if (!noteOrder.enabled()) return
    const folders = Object.fromEntries(changes.flatMap(([path, open]) => { const id = folderId(rootPaths, path); return id ? [[id, open]] : [] }))
    if (!Object.keys(folders).length) return
    decisions++
    deciding = deciding.then(() => noteOrder.open(folders)).catch(() => {})
  }
  /** Opens and closes what was opened and closed last on another computer. */
  async function followFolders(): Promise<void> {
    await deciding
    const before = decisions
    const isOpen = (path: string) => path === root ? untrack(rootExpanded) : untrack(expanded).has(path)
    // The workspace folders are known either way, the others only when they are open.
    const known = Object.fromEntries([...new Set([...rootPaths, ...untrack(expanded)])].flatMap((path) => { const id = folderId(rootPaths, path); return id ? [[id, isOpen(path)]] : [] }))
    const kept = await noteOrder.opened(known).catch(() => undefined)
    if (!kept || disposed) return
    const wanted = Object.entries(kept).flatMap(([id, open]): [string, boolean][] => { const path = folderPath(rootPaths, id); return path && isOpen(path) !== open ? [[path, open]] : [] })
    // A folder that is still on its way here opens once it is there.
    await Promise.all(wanted.map(([path, open]) => open && path !== root ? load(path) : undefined))
    if (disposed) return
    if (decisions !== before) return followFolders()
    const changes = wanted.filter(([path, open]) => !open || path === root || directories[path]?.entries)
    if (!changes.length) return
    for (const [path, open] of changes) {
      agreed.set(path, open)
      if (isRoot(path)) rememberExpanded(path, open)
      if (path === root) setRootExpanded(open)
    }
    setExpanded((current) => {
      const next = new Set(current)
      for (const [path, open] of changes) if (path !== root) { if (open) next.add(path); else next.delete(path) }
      return next
    })
  }
  onSettled(() => {
    if (!root || !noteOrder.enabled()) return
    const follow = () => { void followOrders(); void followFolders() }
    follow()
    return onRestore(follow)
  })

  const keepRoots = (names: string[]) => {
    setRootNames(names)
    try { localStorage.setItem(rootsKey, JSON.stringify(names)) } catch { /* Keep session order. */ }
  }
  let rootsUnsaved = 0
  function moveRoot(entry: WorkspaceEntry, target: DropLocation) {
    const names = namesOf(orderedRoots().map((folder) => folder.path)).filter((name) => name !== sameName(entry.name))
    const index = names.indexOf(sameName(nameOf(target.anchor)))
    if (index < 0) return
    names.splice(index + (target.edge === 'after' ? 1 : 0), 0, sameName(entry.name))
    // Folders that are only open on another computer keep their place.
    const order = reorder(names, rootNames().filter((name) => name !== sameName(entry.name)))
    keepRoots(order)
    if (!noteOrder.enabled()) return
    rootsUnsaved++
    void noteOrder.save(workspaceFolders, order).catch(() => {}).finally(() => { rootsUnsaved-- })
  }

  const placeFile = (folder: string, path: string) => {
    if (disposed || !owner(path) || (parents(path).at(-1) ?? root) !== folder) return
    const saved = orders()[folder]
    const siblings = orderedEntries(folder).map((entry) => entry.path)
    const paths = [...new Set([...(Array.isArray(saved) ? saved : []), ...siblings])].filter((item) => item !== path)
    paths.unshift(path)
    saveOrders({ ...orders(), [folder]: paths })
  }

  const beginCreation = (folder: string, directory: boolean, trigger: HTMLElement) => {
    if (owner(folder) === root && !rootExpanded()) setRootOpen(true)
    if (folder !== root) expand(folder)
    setCreation({ folder, directory, trigger })
  }

  const closeContext = (restoreFocus: boolean) => {
    const trigger = context()?.trigger
    setContext(undefined)
    if (restoreFocus) trigger?.focus({ preventScroll: true })
  }
  createEffect(() => props.visible, (visible) => { if (!visible) untrack(() => closeContext(false)) })

  const showContext = (event: MouseEvent | KeyboardEvent, entry?: WorkspaceEntry, view = false) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'contextmenu' && entry?.path === controlClick && controlClick !== undefined) return
    if (moving() || pasting() || props.restoring) return
    const target = event.target as HTMLElement
    const trigger = target.closest('button') ?? (event.currentTarget as HTMLElement)
    const toggle = event.type === 'click' ? trigger : undefined
    if (toggle && context()?.toggle === toggle) { closeContext(true); return }
    if (entry && !entry.directory && entry.accessible !== false && !selection().has(entry.path)) {
      selectionAnchor = entry.path
      setKeepOverview(false)
      setSelection(new Set([entry.path]))
    }
    const bounds = trigger.getBoundingClientRect()
    const pointer = 'clientX' in event && event.type === 'contextmenu' && (event.clientX || event.clientY) ? event : undefined
    setContext({
      view,
      x: pointer?.clientX ?? bounds.left,
      y: pointer?.clientY ?? bounds.bottom + 4,
      trigger,
      toggle,
      entry,
    })
  }

  const contextShortcut = (event: KeyboardEvent, entry: WorkspaceEntry) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showContext(event, entry)
    if (event.key === 'F2' && entry && !isRoot(entry.path) && entry.accessible !== false) {
      event.preventDefault()
      setRenaming(entry.path)
    }
  }

  const paste = async (folder: string) => {
    if (moving() || pasting()) return
    setPasting(true)
    setError(undefined)
    setOverviewCopyError(undefined)
    setCutMarked(false)
    if (clipboard()?.cut) setClipboardHint(undefined)
    const failed: ClipboardEntry[] = []
    const errors: string[] = []
    try {
      if (props.onPasteSystem) {
        await systemCopy
        if (disposed) return
        const result = await props.onPasteSystem(folder, systemClipboardChangeCount)
        if (disposed) return
        if (result === 'pasted' || (result === 'empty' && !clipboard()?.systemWriteFailed)) {
          setClipboard(undefined)
          return
        }
      }
      const item = clipboard()
      if (!item) return
      if (item.cut && item.entries.length > 1) {
        // One transaction sees every selected note, including shared assets.
        const batch = item.entries.filter(source => source.parent !== folder).map(source => source.entry)
        if (batch.length) await props.onMove(batch, folder)
        if (clipboard() === item) setClipboard(undefined)
        return
      }
      for (const source of item.entries) {
        if (disposed) return
        const sameFolder = source.parent === folder
        if (item.cut && source.entry.directory && sameFolder) continue
        try {
          await props.onPaste(source.entry, folder, item.cut && !sameFolder)
        } catch (failure) {
          failed.push(source)
          const message = failure instanceof Error ? failure.message : String(failure)
          errors.push(item.entries.length === 1 ? message : `${source.entry.name}：${message}`)
        }
      }
      if (item.cut && clipboard() === item) {
        setClipboard(failed.length ? { ...item, entries: failed } : undefined)
      }
      if (errors.length) setError(errors.join('；'))
    } catch (error) {
      if (!disposed) setError(error instanceof Error ? error.message : String(error))
    } finally {
      setPasting(false)
    }
  }

  const showClipboardHint = (paths: ReadonlySet<string>, label: string, message = label, duration = 1600, fromOverview = false) => {
    clearTimeout(clipboardHintTimer)
    setClipboardHint({ paths, label, message, fromOverview })
    clipboardHintTimer = setTimeout(() => setClipboardHint(undefined), duration)
  }

  const cancelCut = () => {
    setClipboard(undefined)
    setCutMarked(false)
    setClipboardHint(undefined)
    setOverviewCopyError(undefined)
  }

  const copy = (entries: ClipboardEntry[], cut: boolean, fromOverview = false) => {
    setError(undefined)
    setClipboardHint(undefined)
    setOverviewCopyError(undefined)
    const item = { entries: entries.map(({ entry, parent }) => ({ entry: { ...entry }, parent })), cut }
    const paths = new Set(item.entries.map(({ entry }) => entry.path))
    setClipboard(item)
    setCutMarked(cut)
    const onCopy = props.onCopy
    const label = cut ? t('Cut to clipboard') : t('Copied')
    const confirm = () => {
      const message = paths.size > 1 ? t('{0} {1} files', label, paths.size) : label
      const finder = cut && onCopy
      showClipboardHint(paths, label, finder ? t('{0} · Press ⌥⌘V in Finder to move', message) : message, finder ? 3200 : 1600, fromOverview)
    }
    if (!onCopy) {
      confirm()
      return
    }
    systemCopy = systemCopy.then(async () => {
      if (disposed || clipboard() !== item) return
      systemClipboardChangeCount = await onCopy(item.entries.map(({ entry }) => entry))
      if (!disposed && clipboard() === item && (!cut || cutMarked())) confirm()
    }).catch((failure) => {
      if (!disposed && clipboard() === item) {
        const message = failure instanceof Error ? failure.message : String(failure)
        setClipboard({ ...item, systemWriteFailed: true })
        setError(message)
        if (fromOverview) setOverviewCopyError({ paths, message })
      }
    })
  }

  const showOverview = () => overviewEntries().length > 1 || (overviewEntries().length === 1 && keepOverview())

  const clipboardShortcut = (event: KeyboardEvent, options?: { entry?: WorkspaceEntry; parent?: string; fromOverview?: boolean }) => {
    const { entry, parent = root, fromOverview } = options ?? {}
    if (!root || event.defaultPrevented || event.isComposing
      || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
    const key = event.key.toLowerCase()
    if (key !== 'c' && key !== 'x' && key !== 'v') return
    const target = event.target as HTMLElement
    if (target.closest('input, textarea, select, [contenteditable], dialog, [role="menu"]')) return
    if (key === 'v') {
      if (!entry || (!clipboard() && !props.onPasteSystem)) return
      event.preventDefault()
      if (!event.repeat && !pasting() && !moving() && entry?.accessible !== false) {
        void paste(entry?.directory ? entry.path : parent)
      }
    } else {
      const selected = selectedEntries()
      if (entry && isRoot(entry.path)) return
      const focused = entry?.accessible !== false ? entry : undefined
      const useFocused = focused && (focused.directory || !selection().has(focused.path))
      const entries = useFocused ? [{ entry: focused, parent }] : selected
      if (entries.length) {
        event.preventDefault()
        if (!event.repeat && !pasting() && !moving()) copy(entries, key === 'x', fromOverview)
      }
    }
  }

  const cancelCutShortcut = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
      !clipboard()?.cut || pasting() || moving() ||
      target.closest('input, textarea, select, [contenteditable], dialog, [role="menu"]')) return false
    event.preventDefault()
    event.stopPropagation()
    cancelCut()
    return true
  }

  const canCopyOverview = () => selectedEntries().length > 0 && !moving() && !pasting()
  const overviewMessage = () => {
    if (props.visible) return
    const hint = clipboardHint()
    const notice = overviewCopyError() ?? (hint?.fromOverview ? hint : undefined)
    const entries = overviewEntries()
    if (notice?.paths.size === entries.length && entries.every(({ path }) => notice.paths.has(path))) return notice.message
  }
  const selectOnly = (path: string) => {
    selectionAnchor = path
    setKeepOverview(false)
    setSelection(new Set([path]))
  }
  onSettled(() => {
    props.onSelectionReady?.({
      selectOnly,
      entries: overviewEntries,
      showOverview,
      remove: removeFromOverview,
      copy: (cut) => { if (canCopyOverview()) copy(selectedEntries(), cut, true) },
      canCopy: canCopyOverview,
      cutPaths,
      message: overviewMessage,
      onKeyDown: (event) => {
        if (cancelCutShortcut(event)) return
        const key = event.key.toLowerCase()
        if (key === 'c' || key === 'x') clipboardShortcut(event, { fromOverview: true })
      },
    })
  })

  const addFolder = () => {
    if (root && props.onUpdateFolder) void props.onUpdateFolder().catch(reason => setError(String(reason)))
    else props.onOpenWorkspace()
  }

  const actionsFor = ({ entry, trigger, view }: SidebarContext): ContextAction[] => {
    if (view) return [
      { label: t('Standard list'), checked: !summaryMode(), run: () => chooseMode(false) },
      { label: t('AI summaries'), checked: summaryMode(), run: () => chooseMode(true),
        detail: t('Send note excerpts to AI while idle.') },
    ]
    if (!entry) return [{ label: t('Add folder…'), run: addFolder }]
    const actions: ContextAction[] = []
    const available = entry.accessible !== false
    const parent = parents(entry.path).at(-1) ?? root
    const items = !entry.directory && selection().has(entry.path)
      ? selectedEntries() : [{ entry, parent }]
    if (available && items.length === 1) {
      const folder = entry.directory ? entry.path : parent
      actions.push(
        { label: t('New file…'), run: () => beginCreation(folder, false, trigger) },
        { label: t('New folder…'), run: () => beginCreation(folder, true, trigger) },
      )
    }
    if (available && entry.directory) {
      if (props.onSearch) actions.push({ label: t('Search in this folder…'), run: () => props.onSearch!(entry.path) })
      actions.push(
        { label: t('Import files here…'), run: async () => {
          const path = await props.onOpenFile(entry.path)
          if (path) placeFile(entry.path, path)
        } },
      )
      if (clipboard() || props.onPasteSystem) actions.push({ label: t('Paste'), run: () => void paste(entry.path) })
    }
    if (available && !entry.directory && entry.markdown && items.length === 1 && props.updates && !isSealed(entry.path)) {
      const updates = props.updates
      actions.push(
        { label: updates.checking(entry.path) ? t('Cancel AI update check') : t('Check for updates with AI'), separator: true, run: () => updates.check(entry) },
      )
    }
    if (available && !entry.directory && entry.markdown && items.length === 1 && props.onSeal) {
      const lock = isSealed(entry.path) ? props.onLock : undefined
      if (lock) actions.push({ label: t('Lock now'), separator: true, run: lock })
      actions.push({ label: isSealed(entry.path) ? t('Decrypt') : t('Encrypt…'), separator: !lock, run: () => props.onSeal!(entry) })
    }
    // Only for what was kept from the AI before. It stays so until the reader changes it here.
    if (available && props.onSearch && items.length === 1 && (entry.directory || entry.markdown) && owner(entry.path) && !isSealed(entry.path) && isPrivate(entry.path, owner(entry.path)!)) {
      actions.push({ label: t('Allow for Ask AI'), separator: true, run: () => {
        setPrivate(entry.path, false)
        refreshSummaries(n => n + 1)
        showClipboardHint(new Set([entry.path]), t('Ask AI may use this'))
      } })
    }
    if (available && !isRoot(entry.path)) {
      const noun = items.length > 1 ? t('{0} selected files', items.length) : entry.directory ? t('Folder') : t('File')
      actions.push(
        { label: t('Copy {0}', noun), run: () => copy(items, false), separator: actions.length > 0 },
        { label: t('Cut {0}', noun), run: () => copy(items, true) },
      )
      if (items.length > 1) return actions
      actions.push(
        { label: t('Rename…'), run: () => setRenaming(entry.path) },
        { label: t('Delete…'), run: () => setTrashEntry(entry) },
      )
    }
    const copyPath = entry.path
    if (available) actions.push({ label: t('Reveal in Finder'), run: async () => {
      try {
        await props.onRevealLocation(copyPath)
        setError(undefined)
      } catch {
        setError(t('Cannot reveal file'))
      }
    } })
    actions.push({ label: t('Copy path'), run: async () => {
      const previous = clipboard()
      try {
        await navigator.clipboard.writeText(copyPath)
        if (previous?.cut && clipboard() === previous) cancelCut()
        setError(undefined)
        setOverviewCopyError(undefined)
        showClipboardHint(new Set([copyPath]), t('Path copied'))
      } catch {
        setError(t('Cannot copy path'))
      }
    } })
    // A root is a referenced folder: renaming it renames the real folder, so it asks first.
    if (available && isRoot(entry.path) && props.onRenameRoot) {
      actions.push({ label: t('Rename…'), run: () => setRenamingRoot(entry), separator: true })
    }
    if (isRoot(entry.path) && props.onUpdateFolder) actions.push({
      label: t('Remove from workspace'), separator: true,
      run: () => props.onUpdateFolder!(entry.path).catch(reason => setError(String(reason))),
    })
    return actions
  }

  function discardClipboard(path: string) {
    setClipboard((current) => {
      if (!current) return current
      const entries = current.entries.filter(({ entry }) => !childOf(entry.path, path, true))
      return entries.length === current.entries.length ? current : entries.length ? { ...current, entries } : undefined
    })
    setSelection((paths) => new Set([...paths].filter((selected) => !childOf(selected, path, true))))
  }

  const forgetFolder = (entry: WorkspaceEntry) => {
    discardClipboard(entry.path)
    if (!entry.directory) return
    setExpanded((open) => new Set([...open].filter((path) => !childOf(path, entry.path, true))))
    for (const path of Object.keys(directories)) {
      if (!childOf(path, entry.path, true)) continue
      // Invalidate pending loads even if another folder is later created at the same path.
      requests.set(path, (requests.get(path) ?? 0) + 1)
      setDirectory((draft) => { delete draft[path] })
    }
  }

  const rename = async (entry: WorkspaceEntry, stem: string) => {
    const destination = await props.onRename(entry, stem)
    if (destination === entry.path) return
    const folders = [...expanded()].filter((path) => childOf(path, entry.path, true))
    forgetFolder(entry)
    for (const path of folders) expand(destination + path.slice(entry.path.length))
  }

  const dragEntries = (entry: WorkspaceEntry) =>
    !entry.directory && selection().has(entry.path) && selection().size > 1
      ? overviewEntries() : [entry]

  const draggedPaths = createMemo(() => {
    const entry = dragged()
    return new Set(entry ? dragEntries(entry).map(item => item.path) : [])
  })

  const move = async (entries: WorkspaceEntry[], target: string) => {
    if (moving() || pasting() || !entries.length) return false
    setMoving(true)
    setError(undefined)
    try {
      await props.onMove(entries.length === 1 ? entries[0] : entries, target)
      for (const entry of entries) forgetFolder(entry)
      return true
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      return false
    } finally {
      setMoving(false)
    }
  }

  const drop = async (entry: WorkspaceEntry, target: DropLocation) => {
    if (target.folder === workspaceFolders) return moveRoot(entry, target)
    const entries = dragEntries(entry)
    const relocating = entries.filter(item => canMoveTo(item, target.folder))
    if (target.edge === 'inside') {
      await move(relocating, target.folder)
      return
    }
    const selected = new Set(entries.map(item => item.path))
    const paths = orderedEntries(target.folder).map(item => item.path).filter(path => !selected.has(path))
    const index = paths.indexOf(target.anchor)
    if (index < 0) return
    const destinations = pathsOf(target.folder, entries.map(item => item.name))
    if (relocating.length && !await move(relocating, target.folder)) return
    paths.splice(index + (target.edge === 'after' ? 1 : 0), 0, ...destinations)
    const updated = { ...orders(), [target.folder]: reorder(paths, orders()[target.folder]?.filter(path => !selected.has(path))) }
    saveOrders(updated)
  }

  let press: { pointer: number; x: number; y: number; row: HTMLElement; entry: WorkspaceEntry } | undefined
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let dropRelease: PointerEvent | undefined

  const clearDrag = () => {
    press = undefined
    clearTimeout(openTimer)
    setDragged(undefined)
    setDropTarget(undefined)
  }

  const pressRow = (event: PointerEvent, entry: WorkspaceEntry) => {
    if (event.defaultPrevented) return
    controlClick = undefined
    const button = (event.target as Element).closest<HTMLButtonElement>('.workspace-row-button')
    if ((event.button === 0 || event.button === 2) && event.ctrlKey && button && !button.disabled) {
      // macOS can dispatch a context menu instead of a click for Ctrl + left click.
      event.preventDefault()
      controlClick = entry.path
      if (!entry.directory) {
        button.focus({ preventScroll: true })
        selectFile(entry.path, event)
      }
      return
    }
    if (event.button === 2) {
      event.preventDefault()
      return
    }
    if (moving() || pasting() || event.button !== 0 || event.pointerType === 'touch' ||
      event.shiftKey || event.metaKey || event.ctrlKey) return
    if (isRoot(entry.path) ? roots.length < 2 : entry.accessible === false) return
    if (!button || button.disabled) return
    press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, row: event.currentTarget as HTMLElement, entry }
  }

  const locationAt = (event: PointerEvent, entry: WorkspaceEntry): DropLocation | undefined => {
    const hovered = document.elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-workspace-entry], [data-workspace-folder]')
    if (!hovered || !tree.contains(hovered)) return
    if (isRoot(entry.path)) {
      // A workspace folder goes before or after another one, never into it.
      const over = hovered.dataset.workspaceEntry ?? hovered.dataset.workspaceFolder
      const anchor = over && owner(over)
      if (!anchor || anchor === entry.path) return
      const row = hovered.getBoundingClientRect()
      return { folder: workspaceFolders, anchor, edge: over === anchor && event.clientY < row.top + row.height / 2 ? 'before' : 'after' }
    }
    const { workspaceEntry: anchor, workspaceFolder: folder, workspaceParent: parent } = hovered.dataset
    const entries = dragEntries(entry)
    const destinationRoot = owner(folder ?? parent ?? root)
    if (entries.some(item => item.path === anchor || owner(item.path) !== destinationRoot)) return
    const row = hovered.getBoundingClientRect()
    const y = event.clientY - row.top
    // Reserve just the edges for sorting. Root rows have no sibling sort
    // positions when dragging a file, so the whole row accepts it.
    const sortEdge = Math.min(3, row.height * 0.1)
    if (folder && (!anchor || isRoot(anchor) || (y >= sortEdge && y <= row.height - sortEdge))) {
      if (entries.some(item => canMoveTo(item, folder))) return { folder, anchor: folder, edge: 'inside' }
      return
    }
    if (!anchor || isRoot(anchor) || !parent || (entry.directory && childOf(parent, entry.path, true))) return
    // Only advertise drop positions that agree with the sidebar order.
    if (isAssetsFolder(entry)) {
      if (canMoveTo(entry, parent)) return { folder: parent, anchor: parent, edge: 'inside' }
      return
    }
    if (folder && nameOf(folder).toLowerCase() === 'assets') return { folder: parent, anchor, edge: 'before' }
    return { folder: parent, anchor, edge: y < row.height / 2 ? 'before' : 'after' }
  }

  const dragSource = (event: PointerEvent) => {
    if (!press || press.pointer !== event.pointerId) return
    if (dragged()) return press.entry
    if (!reachesDragThreshold(event.clientX - press.x, event.clientY - press.y, event.pointerType)) return
    const row = press.row.getBoundingClientRect()
    if (event.clientY >= row.top && event.clientY < row.bottom &&
      event.clientX >= row.left && event.clientX < row.right) return
    return press.entry
  }

  const movePointer = (event: PointerEvent) => {
    if (!press || press.pointer !== event.pointerId) return
    if (!(event.buttons & 1)) {
      clearDrag()
      return
    }
    const source = dragSource(event)
    if (!source) return
    if (!dragged()) {
      setDragged(source)
      setError(undefined)
    }
    const target = locationAt(event, source)
    const previous = dropTarget()
    if (target?.anchor === previous?.anchor && target?.edge === previous?.edge) return
    setDropTarget(target)
    clearTimeout(openTimer)
    if (target?.edge === 'inside' && target.folder !== root && !expanded().has(target.folder)) {
      openTimer = setTimeout(() => { if (!expanded().has(target.folder)) toggle(target.folder) }, 550)
    }
  }

  const releasePointer = (event: PointerEvent) => {
    if (!press || press.pointer !== event.pointerId) return
    // WebKit can deliver the first movement outside the row with pointerup.
    const source = dragSource(event)
    const target = source && locationAt(event, source)
    clearDrag()
    if (!source) return
    dropRelease = event
    if (target) void drop(source, target)
  }

  onSettled(() => {
    const preventDropClick = (event: MouseEvent) => {
      if (dropRelease && isClickFromRelease(event, dropRelease)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const cancelDrag = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && press) clearDrag()
    }
    window.addEventListener('pointermove', movePointer)
    window.addEventListener('pointerup', releasePointer)
    window.addEventListener('pointercancel', clearDrag)
    window.addEventListener('blur', clearDrag)
    tree.addEventListener('click', preventDropClick, true)
    window.addEventListener('keydown', cancelDrag)
    return () => {
      clearTimeout(openTimer)
      window.removeEventListener('pointermove', movePointer)
      window.removeEventListener('pointerup', releasePointer)
      window.removeEventListener('pointercancel', clearDrag)
      window.removeEventListener('blur', clearDrag)
      tree.removeEventListener('click', preventDropClick, true)
      window.removeEventListener('keydown', cancelDrag)
    }
  })

  const DirectoryStatus = (state: { path: string; empty: string }) => (
    <Show when={directories[state.path]?.error} fallback={
      <span class="workspace-empty">{directories[state.path]?.loading ? t('Reading…') : state.empty}</span>
    }>
      <button type="button" class="workspace-empty" onClick={() => void load(state.path, true)}>{t('Could not load. Retry')}</button>
    </Show>
  )

  const folderExpanded = (path: string) => path === root ? rootExpanded() : expanded().has(path)

  const EntryIcons = ({ entry }: { entry: WorkspaceEntry }) => (
    <>
      <Show when={entry.directory}>
        <span class={{ 'workspace-chevron': true, 'is-open': folderExpanded(entry.path) }} aria-hidden="true" />
      </Show>
      <WorkspaceEntryIcon name={entry.name} directory={entry.directory}
        open={entry.directory && folderExpanded(entry.path)} />
    </>
  )

  const ClipboardHint = (props: { path: string }) => {
    const hint = () => clipboardHint()?.paths.has(props.path) ? clipboardHint() : undefined
    return (
      <Show when={hint()}>{(item) => (
        <span class="workspace-clipboard-hint" aria-hidden="true" title={item().message}>{item().label}</span>
      )}</Show>
    )
  }

  const Rows = (rows: { path: string; depth: number; linkedRoots?: boolean }) => {
    const entries = createMemo(() => rows.linkedRoots ? orderedRoots() : orderedEntries(rows.path))
    const draft = () => !rows.linkedRoots && creation()?.folder === rows.path ? creation() : undefined
    return <ul class={['workspace-rows', { 'workspace-linked-roots': rows.linkedRoots }]}
      style={{ '--workspace-depth': rows.depth }}
      data-workspace-folder={rows.linkedRoots ? undefined : rows.path}>
      <Show when={draft()} keyed>
        {(draft) => <CreateRow draft={draft} />}
      </Show>
      <For each={entries()} fallback={
        <Show when={creation()?.folder !== rows.path}><li><DirectoryStatus path={rows.path} empty={t('Empty folder')} /></li></Show>
      }>
        {(entry) => (<>
          <li class={{
            'workspace-drop-before': dropTarget()?.anchor === entry.path && dropTarget()?.edge === 'before',
            'workspace-drop-after': dropTarget()?.anchor === entry.path && dropTarget()?.edge === 'after',
          }}>
            <div
              class={['workspace-row', {
                'workspace-drop-target': props.importTarget === entry.path || (dropTarget()?.anchor === entry.path && dropTarget()?.edge === 'inside'),
                'workspace-dragged': draggedPaths().has(entry.path),
                'workspace-row-menu-open': context()?.entry?.path === entry.path,
                'workspace-row-cut': cutPaths().has(entry.path),
              }]}
              data-workspace-folder={entry.directory ? entry.path : undefined}
              data-workspace-entry={entry.path} data-workspace-parent={rows.path}
              onPointerDown={(event) => pressRow(event, entry)}
              onContextMenu={(event) => showContext(event, entry)}
              onKeyDown={(event) => {
                clipboardShortcut(event, { entry, parent: rows.path })
                contextShortcut(event, entry)
              }}
            >
              <Show when={renaming() !== entry.path} fallback={
                <div class="workspace-row-rename">
                  <EntryIcons entry={entry} />
                  <NameField name={entry.name} directory={entry.directory} onRename={(stem) => rename(entry, stem)}
                    onClose={() => setRenaming((current) => current === entry.path ? undefined : current)} />
                </div>
              }>
                <button
                  type="button"
                  class={['workspace-row-button', { 'workspace-root-toggle': entry.path === root }]}
                  aria-controls={entry.path === root ? rootEntriesId : undefined}
                  data-activate-on-release="counted"
                  title={isRoot(entry.path) ? entry.path : props.displayName?.(entry) ?? entry.name}
                  disabled={entry.accessible === false}
                  aria-expanded={entry.directory ? (folderExpanded(entry.path) ? 'true' : 'false') : undefined}
                  aria-current={!entry.directory && props.active === entry.path ? 'page' : undefined}
                  aria-pressed={entry.directory ? undefined : selection().has(entry.path) ? 'true' : 'false'}
                  aria-busy={props.pending === entry.path ? 'true' : undefined}
                  onClick={(event) => {
                    const modified = event.shiftKey || event.metaKey || event.ctrlKey
                    // AppKit can count A, B, A as clicks 1, 2, 3 across a row boundary.
                    const button = event.currentTarget
                    const repeat = !entry.directory && event.detail > 1 && lastRowClick?.button === button &&
                      lastRowClick.count + 1 === event.detail
                    lastRowClick = !entry.directory && !modified && event.detail > 0 ? { button, count: event.detail, repeat } : undefined
                    if ((!modified && repeat) || (event.ctrlKey && controlClick === entry.path)) return
                    if (entry.directory && modified) return
                    button.focus({ preventScroll: true })
                    if (entry.directory) {
                      if (entry.path === root) setRootOpen(!rootExpanded())
                      else toggle(entry.path)
                    } else {
                      selectFile(entry.path, event)
                      if (!modified) props.onOpen(entry)
                    }
                  }}
                  onDblClick={(event) => {
                    if (!entry.directory && lastRowClick?.button === event.currentTarget && lastRowClick.repeat) setRenaming(entry.path)
                  }}
                >
                  <EntryIcons entry={entry} />
                  <span class="workspace-entry-label">
                    <span class="workspace-entry-name">{props.displayName?.(entry) ?? entry.name}</span>
                    <Show when={summaryPaths().has(entry.path)}>
                      <Show when={updatingSummaries().has(entry.path)}>
                        <span class="workspace-entry-working workspace-summary-working" role="img"
                          aria-label={t('Updating summary…')} title={t('Updating summary…')} />
                      </Show>
                      <span class="workspace-note-summary" title={summaryTitle(entry.path)}>{descriptions().get(entry.path)?.text ?? ''}</span>
                    </Show>
                    <Show when={summaryMode() && inGallery(entry) && !isSealed(entry.path)}>
                      <GalleryStrip path={entry.path} revision={`${props.revision} ${summaryRevision()}`} />
                    </Show>
                  </span>
                  <ClipboardHint path={entry.path} />
                  <Show when={!entry.directory && props.aiWorking?.(entry.path)}><span class="workspace-entry-working" role="img" aria-label={t('The AI is working on this note')} title={t('The AI is working on this note')} /></Show>
                  <Show when={inGallery(entry)}>
                    <span class="workspace-entry-lock" role="img" aria-label={t('Gallery')} title={t('Gallery')}><WorkspaceEntryIcon gallery /></span>
                  </Show>
                  <Show when={!entry.directory && isSealed(entry.path)}>
                    <span class="workspace-entry-lock" role="img" aria-label={props.onLock ? t('Encrypted, unlocked now') : t('Encrypted')} title={props.onLock ? t('Encrypted, unlocked now') : t('Encrypted')}><WorkspaceEntryIcon lock open={!!props.onLock} /></span>
                  </Show>
                </button>
              </Show>
              <Show when={entry.accessible !== false}>
                <button
                  type="button" class="workspace-row-action" title={t('More actions')} aria-haspopup="menu" data-activate-on-release
                  aria-label={t('Actions for {0}', entry.name)} onClick={(event) => showContext(event, entry)}
                />
              </Show>
            </div>
            <Show when={entry.path === root} fallback={
              <Show when={entry.directory && expanded().has(entry.path)}><Rows path={entry.path} depth={rows.depth + 1} /></Show>
            }>
              <div id={rootEntriesId} class="workspace-root-entries" hidden={!rootExpanded()}><Rows path={root} depth={rows.depth + 1} /></div>
            </Show>
          </li>
        </>)}
      </For>
    </ul>
  }

  const CreateRow = ({ draft }: { draft: Creation }) => {
    let field!: HTMLInputElement
    const [pending, setPending] = createSignal(false)
    const [issue, setIssue] = createSignal<string>()
    const label = draft.directory ? t('Folder name') : t('File name')
    const submit = async () => {
      const name = field.value.trim()
      if (!name || pending()) return
      setPending(true)
      setIssue(undefined)
      try {
        await props.onCreate(draft.folder, name, draft.directory, (entry) => {
          placeFile(draft.folder, entry.path)
        })
        if (disposed) return
        setCreation((current) => current === draft ? undefined : current)
        if (draft.directory) draft.trigger.focus({ preventScroll: true })
      } catch (err) {
        setIssue(err instanceof Error ? err.message : String(err))
      } finally {
        setPending(false)
      }
    }
    onSettled(() => {
      field.focus({ preventScroll: true })
      field.scrollIntoView({ block: 'nearest' })
      return onInlineNameBlur(field, () => {
        if (!pending() && !field.value.trim()) {
          setCreation((current) => current === draft ? undefined : current)
        }
      })
    })
    return (
      <li>
        <div class="workspace-create-row" aria-busy={pending() ? 'true' : undefined}>
          <WorkspaceEntryIcon name={t('File name.md')} directory={draft.directory} />
          <input ref={field} aria-label={label} placeholder={draft.directory ? label : t('File name.md')}
            aria-invalid={issue() ? 'true' : 'false'} readonly={pending()} onInput={() => setIssue(undefined)}
            onContextMenu={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
              event.preventDefault()
              event.stopPropagation()
              if (event.key === 'Enter') void submit()
              else if (!pending()) {
                setCreation(undefined)
                draft.trigger.focus({ preventScroll: true })
              }
            }} />
        </div>
        <Show when={issue()}><p class="workspace-move-error" role="alert">{issue()}</p></Show>
      </li>
    )
  }

  const TrashDialog = ({ entry }: { entry: WorkspaceEntry }) => {
    let dialog!: HTMLDialogElement
    const [pending, setPending] = createSignal(false)
    const [issue, setIssue] = createSignal<string>()
    onSettled(() => dialog.showModal())
    const confirm = async () => {
      if (pending()) return
      setPending(true)
      setIssue(undefined)
      try {
        await props.onTrash(entry)
        forgetFolder(entry)
        const draft = creation()
        if (draft && childOf(draft.folder, entry.path, true)) setCreation(undefined)
        setTrashEntry(undefined)
      } catch (err) {
        setIssue(err instanceof Error ? err.message : String(err))
      } finally {
        setPending(false)
      }
    }
    return (
      <dialog class="workspace-trash-dialog" ref={dialog} aria-label={t('Confirm deletion')}
        onCancel={(event) => { event.preventDefault(); if (!pending()) setTrashEntry(undefined) }}>
        <header><strong>{t('Move to Trash?')}</strong></header>
        <p class="workspace-trash-description">{entry.directory ? t('“{0}” and its contents will be moved to Trash.', entry.name) : t('“{0}” will be moved to Trash.', entry.name)}</p>
        <Show when={issue()}><p class="workspace-move-error" role="alert">{issue()}</p></Show>
        <footer>
          <button type="button" autofocus disabled={pending()} onClick={() => setTrashEntry(undefined)}>{t('Cancel')}</button>
          <button type="button" class="workspace-confirm workspace-trash-confirm" disabled={pending()}
            onClick={() => void confirm()}>{pending() ? t('Deleting…') : t('Move to Trash')}</button>
        </footer>
      </dialog>
    )
  }

  const RootRenameDialog = ({ entry }: { entry: WorkspaceEntry }) => {
    let dialog!: HTMLDialogElement
    let field!: HTMLInputElement
    const [name, setName] = createSignal(entry.name)
    const [pending, setPending] = createSignal(false)
    const [issue, setIssue] = createSignal<string>()
    onSettled(() => {
      dialog.showModal()
      field.focus()
      field.select()
    })
    const unchanged = () => !name().trim() || name().trim() === entry.name
    const confirm = async () => {
      if (pending() || unchanged()) return
      setPending(true)
      setIssue(undefined)
      try {
        const destination = await props.onRenameRoot!(entry.path, name().trim())
        if (destination && destination !== entry.path) forgetFolder(entry)
        setRenamingRoot(undefined)
      } catch (err) {
        setIssue(err instanceof Error ? err.message : String(err))
      } finally {
        setPending(false)
      }
    }
    return (
      <dialog class="workspace-trash-dialog workspace-root-rename-dialog" ref={dialog} aria-label={t('Rename root folder')}
        onCancel={(event) => { event.preventDefault(); if (!pending()) setRenamingRoot(undefined) }}>
        <header><strong>{t('Rename root folder')}</strong></header>
        <form onSubmit={(event) => { event.preventDefault(); void confirm() }}>
          <input ref={field} class="workspace-root-rename-input" type="text" aria-label={t('New name')} spellcheck={false}
            value={name()} disabled={pending()} onInput={(event) => { setName(event.currentTarget.value); setIssue(undefined) }} />
          <p class="workspace-trash-description">
            {t('This will rename the folder on disk: ')}<br /><code>{entry.path}</code><br />
            {t('Sync services and other apps may treat this as a new folder. External links to the old path will break. Documents and relative links inside the folder will be unaffected.')}
          </p>
          <Show when={issue()}><p class="workspace-move-error" role="alert">{issue()}</p></Show>
          <footer>
            <button type="button" disabled={pending()} onClick={() => setRenamingRoot(undefined)}>{t('Cancel')}</button>
            <button type="submit" class="workspace-confirm" disabled={pending() || unchanged()}>
              {pending() ? t('Renaming…') : t('Rename')}</button>
          </footer>
        </form>
      </dialog>
    )
  }

  const RootDropZone = () => (
    <Show when={props.rootDrop}>
      <div class={['workspace-root-drop', { 'is-active': props.rootDrop === 'active' }]}>
        {t('Drop here to add a root folder')}
      </div>
    </Show>
  )

  return (
    <aside class="workspace" id="workspace-sidebar" aria-label={t('Workspace files')} ref={tree}
      inert={!props.visible} onContextMenu={(event) => {
        const target = event.target as HTMLElement
        if (target.matches('.workspace, .workspace-tree, .workspace-start, .workspace-linked-roots')) showContext(event)
        else if (!target.closest('input')) event.preventDefault()
      }}
      onKeyDown={(event) => {
        if (cancelCutShortcut(event)) return
        const target = event.target as HTMLElement
        if (!target.closest('[data-workspace-entry]')) clipboardShortcut(event)
      }}>
      <div
        class={['workspace-title', { 'workspace-drop-target': props.importTarget === '' && !root && !props.rootDrop }]}
      >
        <strong>{t('Workspace')}</strong>
        <button type="button" class="workspace-add-folder" data-activate-on-release
          disabled={moving() || props.restoring} onClick={addFolder}>{t('Add or drop a folder')}</button>
        <Show when={root}>
          <button type="button" class="workspace-view-mode" title={t('List display')} aria-label={t('List display')}
            aria-haspopup="menu" aria-expanded={context()?.view ? 'true' : 'false'} data-activate-on-release
            onClick={event => showContext(event, undefined, true)}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
              <path d={summaryMode() ? 'M2 3h12M2 6h8M2 10h12M2 13h8' : 'M2 4h.5M5.5 4H14M2 8h.5M5.5 8H14M2 12h.5M5.5 12H14'} />
            </svg>
          </button>
        </Show>
      </div>
      <Show when={root} fallback={
        <div class="workspace-start">
          <Show when={props.restoring}><span role="status">{t('Restoring workspace…')}</span></Show>
          <RootDropZone />
        </div>
      }>
        <Show when={props.onNewNote || props.onSearch}><div class="workspace-notes">
          <Show when={props.onNewNote}>
            <button type="button" class="workspace-search" data-activate-on-release title={t('New note') + ' ' + newNoteKeys} onClick={() => props.onNewNote!()}>
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M13 8.5V12a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V4.5A1.5 1.5 0 0 1 4 3h3.5" /><path d="M12.3 2.2a1.1 1.1 0 0 1 1.5 1.5L8.6 9l-2.1.6.6-2.1Z" />
              </svg>
              <span>{t('New note')}</span>
              <kbd>{newNoteKeys}</kbd>
            </button>
          </Show>
          <Show when={props.onSearch}>
            <button type="button" class="workspace-search" data-activate-on-release title={t('Search notes') + ' ' + searchKeys} onClick={() => props.onSearch!()}>
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
                <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
              </svg>
              <span>{t('Search notes')}</span>
              <kbd>{searchKeys}</kbd>
            </button>
          </Show>
        </div></Show>
        <nav class="workspace-tree" aria-label={t('File tree')} tabindex={0} onClick={(event) => {
          if (!(event.target as HTMLElement).closest('[data-workspace-entry], button, input')) {
            event.currentTarget.focus({ preventScroll: true })
          }
        }}>
          <Rows path={root} depth={0} linkedRoots />
          <RootDropZone />
        </nav>
      </Show>
      <Show when={error()}><p class="workspace-move-error" role="alert">{error()}</p></Show>
      <span class="workspace-clipboard-announcement" role="status">{clipboardHint()?.message}</span>
      <Show when={context()} keyed>
        {(current) => <ContextMenu class="workspace-context-menu" at={current} actions={actionsFor(current)} close={closeContext}
          label={current.view ? t('List display') : current.entry ? t('Actions for {0}', current.entry.name) : t('Workspace actions')} />}
      </Show>
      <Show when={trashEntry()} keyed>{(entry) => <TrashDialog entry={entry} />}</Show>
      <Show when={renamingRoot()} keyed>{(entry) => <RootRenameDialog entry={entry} />}</Show>
    </aside>
  )
}
