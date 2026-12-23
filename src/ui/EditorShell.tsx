import { t } from '../i18n'
import { changeGallery, galleryAction, galleryImageCount } from '../core/imageGallery'
import { BlockRangeSelection } from '../core/blockSelection'
import { insertLinkDialog } from './insertLinkDialog'
import { markedVideo, sharedVideoLink, toggleAnimation } from '../core/video'
import { clipboardFiles, pastedImageSources } from '../core/pastedImages'
import { pastedArticleLink, pastedImageLink } from '../core/mediaLinks'
import { mediaInsertion } from './mediaInsertion'
import type { JSONContent, Range } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Node as DocumentNode, Slice } from '@tiptap/pm/model'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, onSettled, Show } from 'solid-js'
import { Portal } from '@solidjs/web'
import { captureAiReference, highlightAiSource, type AiReference } from '../core/aiDocument'
import { mediaTargetAt, type MenuPanel, type MediaResource, type MediaTarget } from '../core/attachmentLinks'
import {
  blockCommands, chartCommands, dividerCommand, headingCommands, listCommands, otherBlockCommands, paragraphCommand, insertCommands, mermaidCommand, slashTrigger, tableCommands,
  endOfDocument, type CommandItem, type MenuItem,
} from '../core/blockCommands'
import { createEditor, type EditorHandle } from '../core/editor'
import { linkPosition, type LinkPreviewOptions } from '../core/footnoteNavigation'
import { linkRangeAt, type BrowserSource } from '../core/browserSource'
import { asWebAddress, bareUrlAt } from '../core/linkText'
import { caretAtEditorPoint, nearestCaret, removeMediaNode, removeMediaReference } from '../core/editorCaret'
import { listTextSelectionRects } from '../core/listSelection'
import { trackMenuPress } from '../core/menuPress'
import { openSourceDialog } from '../core/sourceDialog'
import DocumentOutline from './DocumentOutline'
import GalleryView from './GalleryView'
import { setGallery, suggestsGallery } from '../core/galleryModel'
import type { GalleryLayout } from '../core/markdown'
import { summarizeDocument } from '../core/documentOutline'
import BlockMenu from './BlockMenu'
import InlineAiEditor from './InlineAiEditor'
import SelectionToolbar, { inlineFormatMarks, selectionToolbarFormat, selectionToolbarHeight, selectionToolbarWidth } from './SelectionToolbar'

export type AttachmentKind = 'image' | 'file'

interface Popup {
  x: number
  y: number
  above: number
  trigger?: NonNullable<ReturnType<typeof slashTrigger>>
  searchHint?: { x: number; y: number }
  inTable: boolean
  contextMenu?: { range?: Range; kind?: 'selection' | 'block'; link?: BrowserSource; bareUrl?: BrowserSource }
  media?: MediaTarget
  videoScroll?: { top: number; left: number }
  selection: Selection
}


type Submenu = MenuItem & { children: readonly Action[]; panel?: MenuPanel }
type Action = (MenuItem & { gallery: 'group' | 'split' }) | CommandItem | (MenuItem & { attachment: AttachmentKind | 'video' | 'link' | 'article' }) | (MenuItem & { ai: 'quote' | 'edit' }) |
  (MenuItem & { mark: string }) | Submenu | (MenuItem & { mediaAction: 'open' | 'copy' | 'cut' | 'copy-merged' | 'animation' | 'export' | 'remove' }) |
  (MenuItem & { galleryMode: true }) | (MenuItem & { unlink: true }) | (MenuItem & { linkify: true }) | (MenuItem & { addLink: true })

const quoteAction: Action = { label: t('Send to AI sidebar'), search: '引用 侧边栏 quote sidebar', icon: 'ai-quote', ai: 'quote' }
const editAction: Action = { label: t('Edit inline'), search: 'AI 编辑 正文', icon: 'ai-edit', ai: 'edit' }
const unlinkAction: Action = { label: t('Unlink'), search: '取消链接 移除链接 unlink', icon: '⊘', unlink: true }
const linkifyAction: Action = { label: t('Convert to link'), search: '转为链接 网址 link', icon: '↗', linkify: true }
const addLinkAction: Action = { label: t('Add link…'), search: '添加链接 超链接 link', icon: '↗', addLink: true }
const formatActions: readonly Action[] = inlineFormatMarks.map(({ name, symbol, mark }) =>
  ({ label: name, search: name, icon: symbol, mark }))
const chartsAction: Submenu = { label: t('ECharts chart'), search: '数据图表 chart', icon: 'charts', children: chartCommands }
const listsAction: Submenu = { label: t('List'), search: 'list', icon: '☷', children: listCommands }
const compactBlocks = [paragraphCommand, ...headingCommands, listsAction, ...otherBlockCommands, dividerCommand]
const searchBlocks = [...blockCommands, dividerCommand]
const openMediaAction: Action = { label: t('Open'), search: '', icon: '↗', mediaAction: 'open' }
const copyMediaAction: Action = { label: t('Copy'), search: '', icon: 'copy', mediaAction: 'copy' }
const cutMediaAction: Action = { label: t('Cut'), search: '', icon: 'cut', mediaAction: 'cut' }
const exportVideoAction: Action = { label: t('Export'), search: '', icon: 'export', mediaAction: 'export' }
const removeMediaAction: Action = { label: t('Delete'), search: '', icon: 'trash', mediaAction: 'remove' }
const matchesQuery = (item: MenuItem, query: string) => {
  const keys = `${item.label} ${item.search} ${item.shortcut ?? ''}`.toLowerCase()
  return query.split(' ').every((word) => keys.includes(word))
}
const commandQuery = (trigger?: Popup['trigger']) => trigger?.query.trim().toLowerCase().replace(/\s+/gu, ' ') ?? ''
const typedSlash = 'onebox-typed-slash'
const contextMenuFormat = 'onebox:context-menu-format'

const attachmentItems: readonly Action[] = [
  { label: t('Hyperlink'), search: '超链接 链接 link url', icon: '↗', attachment: 'link' },
  { label: t('Video'), search: '插入视频 video', icon: '▷', attachment: 'video' },
  {
    label: t('Image'), search: '插入图片 image photo', icon: '▧',
    attachment: 'image',
  },
  {
    label: t('Attachment'), search: 'attachment file', icon: '▤',
    attachment: 'file',
  },
  { label: t('Article'), search: '插入文章 x 推特 twitter article 长文', icon: '≡', attachment: 'article' },
]

const insertOrder = [t('Image'), t('Video'), t('Table'), t('Hyperlink'), t('Article')]
const commonInserts = [...insertCommands, ...attachmentItems].filter(item => insertOrder.includes(item.label))
  .sort((a, b) => insertOrder.indexOf(a.label) - insertOrder.indexOf(b.label))
const otherInserts = insertCommands.filter(item => !insertOrder.includes(item.label))
const otherAttachments = attachmentItems.filter(item => !insertOrder.includes(item.label))
const matchingChildren = (menu: Submenu, query: string) => matchesQuery(menu, query)
  ? menu.children : menu.children.filter(item => matchesQuery(item, query))

/** Gallery mode of the open document, handed to the title bar. */
export interface GalleryControl {
  layout: () => GalleryLayout | null
  /** The document looks like a photo album (many images, little else). */
  suggested: () => boolean
  /** Turns gallery mode on (in original-ratio rows) or off. */
  toggle: () => void
}

export default function EditorShell(props: {
  markdown: string
  onReady: (handle: EditorHandle) => void
  onDispose?: (handle: EditorHandle) => void
  onUpdate: (doc: DocumentNode) => void
  /** Receives, once, a reader for the live word count (read it where it is shown, no relay). */
  onWordCount?: (count: () => number) => void
  onInsertAttachment?: (kind: AttachmentKind, range?: Range) => void
  onPasteImages?: (slice: Slice, sources: Map<string, string>) => void
  onInsertFiles?: (files: (File | string)[], range?: Range | 'end') => void
  attachmentStatus?: string
  onQuoteSelection?: (range?: Range, kind?: 'selection' | 'block') => void
  inlineAi?: boolean
  showSelectionToolbar?: boolean
  resolveVideo?: (href: string) => Promise<string>
  readImage?: Parameters<typeof createEditor>[0]['readImage']
  imageVersion?: Parameters<typeof createEditor>[0]['imageVersion']
  imageContext?: () => string | null
  /** Receives live gallery-mode state and a toggle while the editor is mounted, then undefined. */
  onGallery?: (gallery: GalleryControl | undefined) => void
  /** Where the gallery puts its controls: a slot in the document title bar. */
  galleryTools?: () => HTMLElement | undefined
  mountFilePreview?: LinkPreviewOptions['mountFilePreview']
  openResource?: LinkPreviewOptions['openResource']
  /** Copies the file, and with `node` how the document shows it. Resolves to whether it worked. */
  onCopyMedia?: (media: MediaResource, node?: JSONContent) => Promise<boolean>
  onCopyPreview?: (kind: 'math' | 'mermaid' | 'echarts', snapshot: () => Promise<Blob>) => void
  readWebPreview?: LinkPreviewOptions['readWebPreview']
  sideBrowser?: boolean
}) {
  let linkDialog: HTMLDialogElement | undefined
  let videoTray!: HTMLDivElement
  let imageImport: ReturnType<typeof mediaInsertion> | undefined
  let videoImport: ReturnType<typeof mediaInsertion> | undefined
  let articleImport: ReturnType<typeof mediaInsertion> | undefined
  let scrollRoot!: HTMLDivElement
  let element!: HTMLDivElement
  let popupElement: HTMLDivElement | undefined
  let selectionElement: HTMLDivElement | undefined
  let handle: EditorHandle | undefined
  let selectionRects: { selection: Selection; rects: DOMRect[] } | undefined
  let selectionFrame = 0
  let menuPress: ReturnType<typeof trackMenuPress>
  let sourceInsert: ReturnType<typeof openSourceDialog> | undefined

  // Like `editable`, reported from ProseMirror's plugin view lifecycle, including during teardown.
  const [doc, setDoc] = createSignal<DocumentNode | undefined>(undefined, { ownedWrite: true })
  const summary = createMemo(() => {
    const current = doc()
    return current && summarizeDocument(current)
  })
  const gallery = (): GalleryLayout | null => doc()?.attrs.gallery ?? null
  const suggestGallery = createMemo(() => {
    const current = doc()
    return !!current && !current.attrs.gallery && suggestsGallery(current)
  })
  // Follows the editor itself: it turns read-only while a document loads, after the last doc change.
  // Reported by the editor whenever ProseMirror (re)creates its plugin views, which also happens
  // while a component tears down an insert plugin: a lifecycle notification, written on purpose.
  const [editable, setEditable] = createSignal(false, { ownedWrite: true })
  const toggleGallery = () => {
    const editor = handle?.editor
    if (!editor?.isEditable) return
    editor.view.dispatch(setGallery(editor.state, gallery() ? null : 'rows'))
  }
  /** Leaves gallery mode; with a position, puts the editor's selection there. */
  const exitGallery = (pos?: number) => {
    const editor = handle?.editor
    if (!editor) return
    const tr = editor.isEditable && gallery() ? setGallery(editor.state, null) : editor.state.tr
    if (pos !== undefined && pos <= tr.doc.content.size) {
      const node = tr.doc.nodeAt(pos)
      tr.setSelection(node?.type.name === 'image' ? NodeSelection.create(tr.doc, pos) : Selection.near(tr.doc.resolve(pos)))
    }
    editor.view.dispatch(tr.scrollIntoView())
    requestAnimationFrame(() => { if (!editor.isDestroyed) editor.view.focus() })
  }
  const addGalleryImage = () => {
    imageImport?.begin('end')
  }
  const pasteLink = (text: string, target: Range | 'end') => {
    const image = pastedImageLink(text)
    if (image && imageImport?.begin(target, image)) return true
    const video = sharedVideoLink(text, true)
    if (video && videoImport?.begin(target, video)) return true
    const article = pastedArticleLink(text)
    if (article && articleImport?.begin(target, article)) return true
    const href = asWebAddress(text)
    const editor = handle?.editor
    if (!href || href !== text.trim() || !editor) return false
    const link = { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }
    return target === 'end'
      ? editor.commands.insertContentAt(endOfDocument(editor.state.doc), { type: 'paragraph', content: [link] }, { updateSelection: false })
      : editor.commands.insertContentAt(target, link)
  }
  props.onWordCount?.(() => summary()?.words ?? 0)

  const [popup, setPopup] = createSignal<Popup>()
  // ProseMirror can dispatch several transactions before Solid commits a render.
  let currentPopup: Popup | undefined
  const updatePopup = (next: Popup | undefined) => {
    currentPopup = next
    setPopup(next)
  }
  const [selectionMenu, setSelectionMenu] = createSignal<{
    x: number; y: number; above: boolean; width: number; maxHeight: number; selection: Selection
  }>()
  const [inlineEdit, setInlineEdit] = createSignal<AiReference & { anchor: number }>()
  const [highlighted, setHighlighted] = createSignal(0)
  const [submenu, setSubmenu] = createSignal<{ menu: Submenu; active: number }>()
  const [keyboardHighlight, setKeyboardHighlight] = createSignal(true)
  const menuId = createUniqueId()
  const query = () => commandQuery(popup()?.trigger)
  const children = createMemo(() => {
    const open = submenu()
    return open ? matchingChildren(open.menu, query()) : []
  })
  const currentHeading = (item: MenuItem) => !!item.headingLevel && !!handle?.editor.isActive('heading', { level: item.headingLevel })
  const highlightChild = (active: number) => setSubmenu(open => open && { ...open, active })
  const submenuView = createMemo(() => {
    const open = submenu()
    if (!open) return
    return { label: open.menu.label, items: children(), active: open.active, panel: open.menu.panel, close: closeMenu }
  })
  const mediaActions = (media: MediaTarget) => {
    const { kind, href, openPreview, snapshot, pos } = media
    const actions: Action[] = []
    if (openPreview || (href && props.openResource)) actions.push(openMediaAction)
    if ((href && props.onCopyMedia) || (snapshot && props.onCopyPreview)) {
      actions.push(copyMediaAction)
      if ((kind === 'image' || kind === 'video') && href && props.onCopyMedia && pos !== undefined && handle?.editor.isEditable) actions.push(cutMediaAction)
    }
    if (kind === 'video' && media.captions) {
      actions.push({ label: t('Captions'), search: '', icon: 'CC', children: [], panel: media.captions })
    }
    if (kind === 'video' && pos !== undefined && handle?.editor.isEditable) {
      const block = handle.editor.state.doc.nodeAt(pos)
      const animated = block && markedVideo(block)?.animated
      actions.push({ label: animated ? t('Show as video') : t('Show as animated image'), search: '', icon: '↻', mediaAction: 'animation' })
    }
    if (media.kind === 'video' && media.exportVideo) {
      actions.push(media.copyMerged ? { ...exportVideoAction, label: t('Merge and export') } : exportVideoAction)
      if (media.copyMerged) actions.push({ label: t('Merge and copy'), search: '', icon: 'copy', mediaAction: 'copy-merged' })
    }
    if (kind !== 'math' && pos !== undefined && handle?.editor.isEditable) actions.push(removeMediaAction)
    return actions
  }
  const galleryMenuItem = (current: Popup): Action | undefined => {
    if (!handle?.editor.isEditable || (current.media && current.media.kind !== 'image')) return
    const action = galleryAction(current.selection, current.media?.pos)
    if (action) return { gallery: action.kind, label: action.kind === 'group' ? t('Combine into grid') : t('Split into images'), icon: '▦', search: '' }
  }
  const galleryModeAction: Action = { label: t('Gallery mode'), search: '画廊 gallery 相册', icon: '▦', galleryMode: true }
  const getGroups = (current: Popup | undefined) => {
    if (!current) return []
    // Leads the context menu, on media too, but only where a gallery makes sense.
    const offerGallery = !!handle?.editor.isEditable && suggestGallery()
    if (current.media) {
      const labels = { image: t('Image'), video: t('Video'), mermaid: 'Mermaid', echarts: 'ECharts', math: t('Equation') }
      if (current.media.kind === 'video' && current.media.pos !== undefined) {
        const block = handle?.editor.state.doc.nodeAt(current.media.pos)
        if (block && markedVideo(block)?.animated) labels.video = t('Animated image')
      }
      const actions = mediaActions(current.media)
      const gallery = galleryMenuItem(current)
      if (gallery) actions.unshift(gallery)
      const entry = (item: Action, index: number) => ({ item, index, applied: false, current: false })
      return [
        ...(offerGallery ? [{ label: t('Gallery mode'), layout: 'bare' as const, items: [entry(galleryModeAction, 0)] }] : []),
        { label: labels[current.media.kind], layout: undefined,
          items: actions.map((item, index) => entry(item, index + (offerGallery ? 1 : 0))) },
      ]
    }
    const search = commandQuery(current.trigger)
    const sections: [string, readonly Action[], ('inline' | 'bare')?][] = current.inTable
      ? [[t('Table actions'), tableCommands]]
      : [
        [t('Convert block'), search ? searchBlocks : compactBlocks],
        [t('Charts, math and attachments'), [mermaidCommand, chartsAction, ...otherInserts, ...(props.onInsertAttachment ? otherAttachments : [])]],
      ]
    const { selection, contextMenu } = current
    const gallery = contextMenu && galleryMenuItem(current)
    if (gallery) sections.unshift([t('Image'), [gallery]])
    if (selection instanceof TextSelection && !selection.empty && !selection.$from.parent.type.spec.code) {
      sections.unshift([t('Inline formatting'), formatActions, 'inline'])
    }
    // Links lead the menu: unlink one, turn a typed address into one, or link the selected text.
    if (contextMenu && handle?.editor.isEditable) {
      const linkActions = contextMenu.link ? [unlinkAction] : contextMenu.bareUrl ? [linkifyAction]
        : contextMenu.kind === 'selection' && !selection.$from.parent.type.spec.code ? [addLinkAction] : []
      // After the inline formats when text is selected, otherwise at the top.
      const formats = sections.findIndex(([label]) => label === t('Inline formatting'))
      if (linkActions.length) sections.splice(formats + 1, 0, [t('Link'), linkActions])
    }
    const actions = []
    if (contextMenu && props.onQuoteSelection) actions.push(quoteAction)
    if (contextMenu?.range && props.inlineAi && !inlineEdit()) actions.push(editAction)
    // The item labels already say AI, so the group has no heading.
    if (actions.length) sections.unshift(['AI', actions, 'bare'])
    // The everyday inserts lead the menu as one 「插入 ›」 entry; a search lists the matches directly.
    if (!current.inTable) {
      const inserts = commonInserts.filter(item => !('attachment' in item) || props.onInsertAttachment)
      sections.unshift(search ? [t('Insert'), inserts] : [t('Insert'), [{ label: t('Insert'), search: '', icon: '＋', children: inserts }], 'bare'])
    }
    if (contextMenu && !current.inTable && offerGallery) sections.unshift([t('Gallery mode'), [galleryModeAction], 'bare'])
    let index = 0
    return sections.flatMap(([label, commands, layout]) => {
      const matches = commands.filter((item) => 'children' in item ? matchingChildren(item, search).length > 0 : matchesQuery(item, search))
      const exact = matches.findIndex((item) => item.shortcut === search)
      if (exact > 0) matches.unshift(...matches.splice(exact, 1))
      return matches.length ? [{
        label, layout, items: matches.map((item) => ({
          item, index: index++, applied: 'mark' in item && !!handle?.editor.isActive(item.mark),
          current: !current.trigger && currentHeading(item),
        })),
      }] : []
    })
  }
  const groups = createMemo(() => getGroups(popup()))
  const items = createMemo(() => groups().flatMap((group) => group.items))

  const closeMenu = () => {
    if (menuPress?.active(popupElement)) menuPress.clear()
    setSubmenu(undefined)
    updatePopup(undefined)
  }

  const confirmLiteralSlash = (from: number, to: number) => {
    const trigger = currentPopup?.trigger
    if (trigger?.query !== '' || from !== trigger.to || to !== trigger.to) return false
    closeMenu()
    return true
  }

  const closeSelectionMenu = () => {
    if (menuPress?.active(selectionElement)) menuPress.clear()
    setSelectionMenu(undefined)
  }

  const resetSelectionMenu = () => {
    selectionRects = undefined
    closeSelectionMenu()
  }

  const closeInlineEdit = (restoreFocus: boolean) => {
    if (restoreFocus) handle?.editor.view.focus()
    setInlineEdit(undefined)
  }

  const startInlineEdit = (range: Range, kind: 'selection' | 'block' = 'selection') => {
    const editor = handle?.editor
    if (!props.inlineAi || !editor?.isEditable || inlineEdit()) return false
    const reference = captureAiReference(editor, kind, '', range)
    if (!reference || reference.anchor === undefined) return false
    closeSelectionMenu()
    highlightAiSource(editor, reference.anchor)
    setInlineEdit({ ...reference, anchor: reference.anchor })
    return true
  }

  const showSelectionMenu = (x: number, y: number, afterSelection = false) => {
    const view = handle?.editor.view
    if (!view?.editable || !view.hasFocus() || view.composing || inlineEdit() || currentPopup) return
    const { selection } = view.state
    if (!(selection instanceof TextSelection) || selection.empty) return
    if (selectionMenu()?.selection.eq(selection)) return
    if (!selectionRects?.selection.eq(selection)) {
      const native = window.getSelection()
      if (!native?.rangeCount || native.isCollapsed || !view.dom.contains(native.anchorNode) ||
        !view.dom.contains(native.focusNode)) return
      selectionRects = { selection, rects: listTextSelectionRects(view) ?? Array.from(native.getRangeAt(0).getClientRects()) }
    }
    const rects = selectionRects.rects.filter((rect) => rect.width > 0)
    if (!rects.length) return
    if (!afterSelection && !rects.some((rect) => x >= rect.left && x <= rect.right &&
      y >= rect.top && y <= rect.bottom)) return
    let topEdge = rects[0].top
    let bottomEdge = rects[0].bottom
    for (const rect of rects) {
      topEdge = Math.min(topEdge, rect.top)
      bottomEdge = Math.max(bottomEdge, rect.bottom)
    }
    const bounds = scrollRoot.getBoundingClientRect()
    const width = Math.min(selectionToolbarWidth, Math.max(0, bounds.width - 8))
    const minY = bounds.top + 4
    const maxY = bounds.bottom - 4
    const aboveY = topEdge - 5
    const belowY = bottomEdge + 5
    const aboveSpace = aboveY - minY
    const belowSpace = maxY - belowY
    const nearEnd = Math.abs(y - bottomEdge) <= Math.abs(y - topEdge)
    const above = aboveSpace >= selectionToolbarHeight ? !nearEnd || belowSpace < selectionToolbarHeight
      : belowSpace < selectionToolbarHeight && aboveSpace > belowSpace
    const minHeight = Math.min(selectionToolbarHeight, maxY - minY)
    const anchor = above ? Math.max(minY + minHeight, Math.min(aboveY, maxY))
      : Math.min(maxY - minHeight, Math.max(minY, belowY))
    setSelectionMenu({
      x: Math.max(bounds.left + 4, Math.min(x - width / 2, bounds.right - width - 4)),
      y: anchor, above, width, maxHeight: Math.min(360, above ? anchor - minY : maxY - anchor),
      selection,
    })
  }

  const hoverSelection = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.buttons === 0 && event.target instanceof Node &&
      handle?.editor.view.dom.contains(event.target)) showSelectionMenu(event.clientX, event.clientY)
  }

  const hoverAfterSelection = (event: PointerEvent) => {
    if (event.button !== 0 || (event.target as Element | null)?.closest?.('button, input, textarea, [contenteditable="false"]')) return
    cancelAnimationFrame(selectionFrame)
    // A drag can end past the last selected glyph, especially with wide characters.
    const show = () => showSelectionMenu(event.clientX, event.clientY, true)
    selectionFrame = requestAnimationFrame(() => {
      show()
      if (!selectionMenu()) selectionFrame = requestAnimationFrame(show)
    })
  }

  const showMenu = (next: Omit<Popup, 'selection'>) => {
    const editor = handle?.editor
    if (!editor) return
    closeSelectionMenu()
    if (!next.trigger || currentPopup?.trigger?.query !== next.trigger.query) {
      setSubmenu(undefined)
      setKeyboardHighlight(true)
      setHighlighted(0)
    }
    const current = { ...next, selection: editor.state.selection }
    updatePopup(current)
    if (!next.trigger) {
      const heading = getGroups(current).flatMap((group) => group.items).find((option) => option.current)
      if (heading) setHighlighted(heading.index)
    }
  }

  const openSubmenu = (menu: Submenu) => {
    if (submenu()?.menu === menu) return
    setSubmenu({ menu, active: 0 })
  }

  const hoverItem = (index: number) => {
    setKeyboardHighlight(false)
    setHighlighted(index)
    const item = items()[index]?.item
    if (item && 'children' in item) openSubmenu(item)
    else setSubmenu(undefined)
  }

  const runItem = (index: number, child = false) => {
    const current = currentPopup
    const item = child ? children()[index] : items()[index]?.item
    if (item && 'ai' in item && item.ai === 'quote') {
      // As good as the AI button: nothing about the document keeps the sidebar from opening.
      const { range, kind } = current?.contextMenu ?? {}
      closeMenu()
      props.onQuoteSelection?.(range, kind)
      return
    }
    const editor = handle?.editor
    if (!current || !item || !editor || editor.view.composing || current.selection.$from.doc !== editor.state.doc) return
    if ('gallery' in item) {
      const action = galleryAction(current.selection, current.media?.pos)
      closeMenu()
      if (editor.isEditable && action?.kind === item.gallery) {
        editor.view.dispatch(changeGallery(editor.state, action))
        editor.view.focus()
      }
      return
    }
    if ('linkify' in item) {
      closeMenu()
      const url = current.contextMenu?.bareUrl
      const range = url && editor.isEditable ? bareUrlAt(editor.state, url.from) : undefined
      if (range && range.from === url!.from && range.href === url!.href) {
        editor.view.dispatch(editor.state.tr.addMark(range.from, range.to, editor.schema.marks.link.create({ href: range.href })))
        editor.view.focus()
      }
      return
    }
    if ('addLink' in item) {
      const range = current.contextMenu?.range
      closeMenu()
      if (range && editor.isEditable) linkDialog = insertLinkDialog(editor, range, editor.state.doc.textBetween(range.from, range.to, ' '))
      return
    }
    if ('unlink' in item) {
      closeMenu()
      const link = current.contextMenu?.link
      // The link may have moved or gone since the menu opened; find it again where it was.
      const range = link && editor.isEditable ? linkRangeAt(editor.state, link.from) : undefined
      if (range && range.href === link!.href) {
        editor.view.dispatch(editor.state.tr.removeMark(range.from, range.to, editor.schema.marks.link))
        editor.view.focus()
      }
      return
    }
    if ('mediaAction' in item && current.media) {
      closeMenu()
      const { kind, href, pos, openPreview, snapshot } = current.media
      if (item.mediaAction === 'remove') {
        if (pos !== undefined) removeMediaReference(editor.view, pos)
      } else if (item.mediaAction === 'copy-merged') {
        if (current.media.kind === 'video') current.media.copyMerged?.()
      } else if (item.mediaAction === 'animation') {
        if (pos !== undefined) toggleAnimation(editor.view, pos)
      } else if (item.mediaAction === 'export') {
        if (current.media.kind === 'video') current.media.exportVideo?.()
      } else if (item.mediaAction === 'open') {
        if (openPreview) openPreview()
        else if (href) props.openResource?.(href)
      } else if (snapshot) props.onCopyPreview?.(kind, snapshot)
      else if (href && (kind === 'image' || kind === 'video')) {
        const node = pos === undefined ? undefined : editor.state.doc.nodeAt(pos)
        const copied = props.onCopyMedia?.({ kind, href }, node?.toJSON())
        if (item.mediaAction === 'cut' && node) void copied?.then(ok => { if (ok && !editor.isDestroyed) removeMediaNode(editor.view, node) })
      }
      return
    }
    if (!editor.isEditable || 'mediaAction' in item) return
    if ('galleryMode' in item) {
      closeMenu()
      toggleGallery()
      return
    }
    if ('children' in item) {
      setHighlighted(index)
      openSubmenu(item)
      return
    }
    if ('mark' in item) {
      editor.chain().command(({ tr }) => {
        closeHistory(tr)
        tr.setSelection(current.selection)
        tr.setMeta(contextMenuFormat, true)
        return true
      }).toggleMark(item.mark).run()
      return
    }
    closeMenu()
    if ('ai' in item) {
      const { range, kind } = current.contextMenu ?? {}
      if (range) startInlineEdit(range, kind)
      return
    }
    if ('attachment' in item) {
      const { from, to } = current.selection
      const range = current.trigger ?? { from, to }
      if (item.attachment === 'link') {
        linkDialog = insertLinkDialog(editor, range, current.trigger ? '' : editor.state.doc.textBetween(from, to, ' '))
        return
      }
      // Like other slash commands, remove the typed command at once. The picker, download or
      // conversion that follows may take a while and must not leave "/视频" in the text.
      let target = range
      if (current.trigger) {
        const removed = editor.chain().command(({ tr }) => {
          closeHistory(tr)
          tr.setSelection(current.selection)
          return true
        }).deleteRange(current.trigger).run()
        if (removed) target = { from: current.trigger.from, to: current.trigger.from }
      }
      if (item.attachment === 'video') videoImport?.begin(target)
      else if (item.attachment === 'image' && imageImport) imageImport.begin(target)
      else if (item.attachment === 'article') articleImport?.begin(target)
      else props.onInsertAttachment?.(item.attachment, target)
      return
    }
    const insert = (source?: string) => {
      if (!editor.isEditable || editor.state.doc !== current.selection.$from.doc) return
      let chain = editor.chain().focus().command(({ tr }) => {
        closeHistory(tr)
        tr.setSelection(current.selection)
        return true
      })
      if (current.trigger) chain = chain.deleteRange(current.trigger)
      item.run(chain, source).run()
    }
    if (item.source) requestSource(item.source.label, item.source.initial, insert)
    else insert()
  }

  const handleMenuNavigation = (key: string) => {
    const count = items().length
    switch (key) {
      case 'Escape':
        closeMenu()
        return true
      case 'ArrowDown':
      case 'ArrowUp':
        if (!count) return false
        setKeyboardHighlight(true)
        setHighlighted((index) => (index + (key === 'ArrowDown' ? 1 : count - 1)) % count)
        return true
      case 'Enter':
        if (!count) return false
        runItem(highlighted())
        return true
      default:
        return false
    }
  }

  function requestSource(label: string, initial: string, insert: (source: string) => void) {
    if (sourceInsert?.dialog.open) return
    sourceInsert = openSourceDialog(scrollRoot, label, initial, false, (value) => {
      sourceInsert = undefined
      if (value?.trim()) insert(value)
      handle?.editor.view.focus()
    }, label === t('LaTeX source') ? { rows: 8 } : undefined)
  }

  onSettled(() => {
    const document = scrollRoot.ownerDocument
    menuPress = trackMenuPress(document, (menu) => {
      if (menu === popupElement) closeMenu()
      else resetSelectionMenu()
    })
    handle = createEditor({
      element,
      scrollRoot,
      markdown: props.markdown,
      onUpdate: props.onUpdate,
      onDocumentChange: setDoc,
      onEditableChange: setEditable,
      resolveVideo: props.resolveVideo,
      readImage: props.readImage,
      imageVersion: props.imageVersion,
      imageContext: props.imageContext,
      openResource: props.openResource,
      mountFilePreview: props.mountFilePreview,
      readWebPreview: props.readWebPreview,
      sideBrowser: props.sideBrowser,
      handlePaste(view, event, slice) {
        if (!props.onInsertFiles || !view.editable || !event.clipboardData) return false
        const files = clipboardFiles(event.clipboardData)
        const { from, to, $from } = view.state.selection
        if (!files.length) {
          if (props.onPasteImages) {
            const sources = pastedImageSources(slice)
            if (sources.size) { props.onPasteImages(slice, sources); return true }
          }
          const text = event.clipboardData.getData('text/plain')
          if (!$from.parent.isTextblock || $from.parent.type.spec.code ||
              (view.state.storedMarks ?? $from.marks()).some(mark => mark.type.spec.code)) return false
          return pasteLink(text, { from, to })
        }
        props.onInsertFiles(files, { from, to })
        return true
      },
      handleDrop(view, event, _slice, moved) {
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (!props.onInsertFiles || !view.editable || moved || !files.length) return false
        const point = view.posAtCoords({ left: event.clientX, top: event.clientY })
        if (point) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(point.pos))))
        props.onInsertFiles(files)
        return true
      },
      handleTextInput(view, from, to, text, insert) {
        if (text !== '/' || view.composing) return false
        if (confirmLiteralSlash(from, to)) {
          // Text-input-only paths can update the DOM before ProseMirror sees the slash.
          view.dispatch(view.state.tr.setSelection(view.state.selection).setMeta('addToHistory', false))
          return true
        }
        view.dispatch(insert().setMeta(typedSlash, from))
        return true
      },
      handleKeyDown(view, event) {
        if (!view.editable || view.composing || event.isComposing) return false
        if (event.key === 'Escape' && selectionMenu()) {
          closeSelectionMenu()
          return true
        }
        if ((event.metaKey || event.ctrlKey) && event.key === '/') {
          const { selection } = view.state
          const { left, bottom, top } = view.coordsAtPos(selection.head)
          showMenu({
            x: left, y: bottom + 4, above: top - 4, inTable: handle!.editor.isActive('table'),
          })
          return true
        }
        if (event.key === '/' && !event.altKey &&
          confirmLiteralSlash(view.state.selection.from, view.state.selection.to)) return true
        if (!currentPopup) return false
        const open = submenu()
        if (open) {
          switch (event.key) {
            case 'Escape':
            case 'ArrowLeft':
              setSubmenu(undefined)
              return true
            case 'ArrowDown':
            case 'ArrowUp': {
              const count = children().length
              highlightChild((open.active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
              return true
            }
            case 'Enter':
              runItem(open.active, true)
              return true
          }
        }
        switch (event.key) {
          case 'ArrowLeft':
          case 'ArrowRight': {
            const current = items()[highlighted()]?.item
            if (current && 'children' in current && event.key === 'ArrowRight') {
              if (!submenu()) runItem(highlighted())
              return true
            }
            if (!current || !('mark' in current)) return false
            const next = highlighted() + (event.key === 'ArrowLeft' ? -1 : 1)
            const target = items()[next]?.item
            if (target && 'mark' in target) {
              setKeyboardHighlight(true)
              setHighlighted(next)
            }
            return true
          }
          default:
            return handleMenuNavigation(event.key)
        }
      },
    })

    const { editor } = handle
    if (props.resolveVideo && props.imageContext) {
      const insertFiles = props.onInsertFiles && ((files: string[], range: Range | 'end') => props.onInsertFiles?.(files, range))
      videoImport = mediaInsertion('video', editor, props.imageContext, videoTray, insertFiles)
      imageImport = mediaInsertion('image', editor, props.imageContext, videoTray, insertFiles)
      articleImport = mediaInsertion('article', editor, props.imageContext, videoTray)
    }
    // Block ranges are stored in document order. Keep the actual first click
    // so extending a range backwards and then shrinking it keeps the anchor.
    const imageAnchors = new WeakMap<Selection, number>()
    const selectImageRange = (event: MouseEvent) => {
      if (!event.shiftKey || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey ||
        !editor.isEditable || editor.view.composing || event.defaultPrevented) return
      if (event instanceof PointerEvent && (!event.isPrimary || event.pointerType !== 'mouse')) return
      const target = event.target
      if (!(target instanceof Element) || !editor.view.dom.contains(target)) return
      const media = mediaTargetAt(target)
      if (media?.kind !== 'image' || media.pos === undefined) return
      const { selection, doc } = editor.state
      const start = imageAnchors.get(selection) ?? (selection instanceof NodeSelection &&
        selection.node.type.name === 'image' ? selection.from : undefined)
      if (start === undefined) return
      const anchor = doc.resolve(start)
      const hit = doc.resolve(media.pos)
      if (anchor.parent.type.name !== 'paragraph' || hit.parent.type.name !== 'paragraph') return
      let range: Selection
      if (start === hit.pos) range = NodeSelection.create(doc, start)
      else {
        const sameParagraph = anchor.sameParent(hit)
        if (sameParagraph && !galleryImageCount(hit.parent)) return
        const blocks = !sameParagraph && BlockRangeSelection.between(doc.resolve(anchor.before()), doc.resolve(hit.before()))
        if (!sameParagraph && (!blocks || galleryAction(blocks)?.kind !== 'group')) return
        // Within a gallery the clicked image can be in the middle of a paragraph.
        range = blocks && anchor.parent.childCount === 1 && hit.parent.childCount === 1 ? blocks :
          TextSelection.create(doc, start + Number(start > hit.pos), hit.pos + Number(hit.pos > start))
      }
      event.preventDefault()
      event.stopPropagation()
      if (!range.eq(selection)) {
        imageAnchors.set(range, start)
        editor.view.dispatch(editor.state.tr.setSelection(range))
      }
    }
    const openContextMenu = (event: MouseEvent) => {
      const { view } = editor
      if (view.state.doc.attrs.gallery) return
      const target = event.target instanceof Element ? event.target : null
      if (view.composing ||
        (event.type !== 'contextmenu' && event.button !== 2 && !(event.button === 0 && event.ctrlKey)) ||
        target?.closest('input, textarea, select, math-field, dialog')) return
      const { clientX: x, clientY: y } = event
      // Keep the original media target if a compatibility event arrives at the same point.
      const followsMediaPress = event.type !== 'pointerdown' && currentPopup?.media &&
        Math.abs(currentPopup.x - x) < 1 && Math.abs(currentPopup.y - y) < 1
      const media = view.dom.contains(target) ? mediaTargetAt(target) : undefined
      const hasMediaActions = media && mediaActions(media).length > 0
      if (!hasMediaActions && !followsMediaPress && !view.editable) return
      // Handle the secondary press before WebKit can select the empty line.
      event.preventDefault()
      event.stopPropagation()
      if (followsMediaPress) return
      if (hasMediaActions) {
        // Refocusing the editor can scroll its existing selection into view and dismiss the menu.
        const videoScroll = media.kind === 'video' ? { top: scrollRoot.scrollTop, left: scrollRoot.scrollLeft } : undefined
        showMenu({ x, y, above: y, media, videoScroll, inTable: false })
        return
      }
      if (currentPopup?.contextMenu && currentPopup.x === x && currentPopup.y === y) return

      const { selection, doc, schema } = view.state
      const paragraph = target?.closest('p')
      const hit = paragraph && view.dom.contains(paragraph) ? doc.resolve(view.posAtDOM(paragraph, 0)) : undefined
      const blank = hit?.parent.type === schema.nodes.paragraph && !hit.parent.content.size ? hit : undefined
      const point = blank ? { pos: blank.pos } : view.posAtCoords({ left: x, top: y })
      const selectedNode = selection instanceof NodeSelection ? view.nodeDOM(selection.from) : null
      const insideSelection = !selection.empty && (selectedNode?.contains(event.target as Node) ||
        (point && point.pos >= selection.from && point.pos <= selection.to))
      const contextMenu: NonNullable<Popup['contextMenu']> = {}
      const anchor = target?.closest('a[href]')
      if (anchor && view.dom.contains(anchor) && !anchor.matches('[data-footnote-ref], [data-footnote-back]')) {
        const at = linkPosition(view, anchor)
        contextMenu.link = at === undefined ? undefined : linkRangeAt(view.state, at)
      }
      if (insideSelection) {
        contextMenu.range = { from: selection.from, to: selection.to }
        contextMenu.kind = selection instanceof TextSelection ? 'selection' : 'block'
      } else {
        const caret = blank ? new TextSelection(blank)
          : point ? nearestCaret(view, point.pos, y) : caretAtEditorPoint(view, x, y)
        if (caret instanceof TextSelection && !caret.eq(selection)) view.dispatch(view.state.tr.setSelection(caret))
      }
      // No link under the pointer: the one holding the caret, if any. No selection needed.
      if (!contextMenu.link && view.state.selection.empty) contextMenu.link = linkRangeAt(view.state, view.state.selection.from)
      // Or an address typed as plain text around the caret.
      if (!contextMenu.link && view.state.selection.empty) contextMenu.bareUrl = bareUrlAt(view.state, view.state.selection.from)
      if (!view.hasFocus()) view.focus()
      showMenu({ x, y, above: y, contextMenu, inTable: editor.isActive('table') })
    }
    editor.on('transaction', ({ transaction }) => {
      const current = currentPopup
      if (!transaction.docChanged && !transaction.selectionSet) return
      const menu = selectionMenu()
      const selection = editor.state.selection
      const selected = menu?.selection ?? selectionRects?.selection
      const selectionInUse = menuPress.active(selectionElement) || selectionElement?.contains(document.activeElement)
      if (!(selection instanceof TextSelection)) {
        resetSelectionMenu()
      } else if (transaction.docChanged && menu && transaction.getMeta(selectionToolbarFormat) && !selection.empty) {
        selectionRects = undefined
        setSelectionMenu({ ...menu, selection })
      } else if (transaction.docChanged || (selected && !selected.eq(selection) && !selectionInUse)) {
        resetSelectionMenu()
      }
      if (current && transaction.getMeta(contextMenuFormat)) {
        updatePopup({ ...current, selection })
        return
      }
      if (current && menuPress.active(popupElement)) {
        if (transaction.docChanged) closeMenu()
        return
      }
      if (current && !current.trigger) {
        if (transaction.docChanged || (!current.media && !current.selection.eq(selection))) closeMenu()
        return
      }
      const typedAt = transaction.getMeta(typedSlash)
      if (!current && typedAt === undefined) return
      const previous = current?.trigger && transaction.mapping.mapResult(current.trigger.from, 1)
      const activeFrom = previous && !previous.deleted && (transaction.docChanged || current?.selection.eq(selection))
        ? previous.pos : undefined
      const trigger = editor.isEditable && editor.isFocused ? slashTrigger(editor.state, activeFrom) : null
      const continues = activeFrom !== undefined && trigger?.from === activeFrom
      if (!trigger || (trigger.from !== typedAt && !continues)) {
        closeMenu()
        return
      }
      const { left, bottom, top } = editor.view.coordsAtPos(trigger.from)
      const { $from } = editor.state.selection
      const caret = !trigger.query && $from.parentOffset === $from.parent.content.size
        ? editor.view.coordsAtPos(trigger.to) : undefined
      const searchHint = caret ? { x: caret.right, y: (caret.top + caret.bottom) / 2 } : undefined
      showMenu({ x: left, y: bottom + 4, above: top - 4, trigger, searchHint, inTable: editor.isActive('table') })
    })
    editor.on('blur', () => { if (currentPopup?.trigger) closeMenu() })

    const dismissPopupOutside = (path: EventTarget[]) => {
      if (!currentPopup) return
      if (popupElement && path.includes(popupElement)) return popupElement
      closeMenu()
    }
    const closeOutside = (event: PointerEvent) => {
      const path = event.composedPath()
      // Reordered gutter taps may already be handled by the editor at window capture.
      const menu = dismissPopupOutside(path)
      if (event.defaultPrevented) return
      cancelAnimationFrame(selectionFrame)
      const inSelection = selectionMenu() && selectionElement && path.includes(selectionElement)
      if (selectionMenu() && !inSelection) closeSelectionMenu()
      menuPress.start(event, menu ?? (inSelection ? selectionElement : undefined))
    }
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.button === 0 && !event.ctrlKey) dismissPopupOutside(event.composedPath())
    }
    const closeOnBlur = () => {
      if (currentPopup) closeMenu()
      resetSelectionMenu()
    }
    const handleMediaMenuKey = (event: KeyboardEvent) => {
      if (!currentPopup?.media || event.defaultPrevented || editor.view.composing || event.isComposing) return
      if (event.key === 'Tab') {
        closeMenu()
        return
      }
      const selected = items()[highlighted()]?.item
      if (event.key === 'ArrowRight' && selected && 'children' in selected) {
        event.preventDefault()
        event.stopPropagation()
        openSubmenu(selected)
        return
      }
      if (submenu()?.menu.panel && ['Escape', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape' || event.key === 'ArrowLeft') {
          setSubmenu(undefined)
          return
        }
        const options = [...popupElement?.querySelectorAll<HTMLButtonElement>('.video-cc-menu button:enabled') ?? []]
        const index = options.findIndex(el => el.classList.contains('highlighted'))
        if (event.key === 'Enter') options[Math.max(0, index)]?.click()
        else if (options.length) {
          const next = event.key === 'ArrowDown' ? (index + 1) % options.length : (index < 1 ? options.length : index) - 1
          options.forEach((el, i) => el.classList.toggle('highlighted', i === next))
          options[next].scrollIntoView({ block: 'nearest' })
        }
        return
      }
      // Read the menu navigation here while leaving focus and the editor selection in place.
      if (handleMenuNavigation(event.key)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const updateLayout = () => {
      // Keep the button mounted through the native click, even if scrolling or resizing occurs during the press.
      selectionRects = undefined
      if (!menuPress.active(selectionElement) && !selectionElement?.contains(document.activeElement)) closeSelectionMenu()
    }
    const closeOnScroll = (event: Event) => {
      // Captured player scrolls and queued scroll events need not move the document.
      const origin = currentPopup?.videoScroll
      if (origin && event.type === 'scroll' && origin.top === scrollRoot.scrollTop && origin.left === scrollRoot.scrollLeft) return
      cancelAnimationFrame(selectionFrame)
      if (currentPopup && !menuPress.active(popupElement)) closeMenu()
      updateLayout()
    }
    const layout = new ResizeObserver(updateLayout)
    layout.observe(scrollRoot, { box: 'border-box' })
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('click', closeOnOutsideClick, true)
    document.addEventListener('keydown', handleMediaMenuKey, true)
    scrollRoot.addEventListener('pointerdown', selectImageRange, true)
    scrollRoot.addEventListener('mousedown', selectImageRange, true)
    scrollRoot.addEventListener('pointerdown', openContextMenu, true)
    scrollRoot.addEventListener('mousedown', openContextMenu, true)
    scrollRoot.addEventListener('contextmenu', openContextMenu, true)
    scrollRoot.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', closeOnScroll)
    window.addEventListener('blur', closeOnBlur)
    props.onReady(handle)
    props.onGallery?.({ layout: gallery, suggested: suggestGallery, toggle: toggleGallery })
    return () => {
      props.onGallery?.(undefined)
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('click', closeOnOutsideClick, true)
      document.removeEventListener('keydown', handleMediaMenuKey, true)
      scrollRoot.removeEventListener('pointerdown', selectImageRange, true)
      scrollRoot.removeEventListener('mousedown', selectImageRange, true)
      scrollRoot.removeEventListener('pointerdown', openContextMenu, true)
      scrollRoot.removeEventListener('mousedown', openContextMenu, true)
      scrollRoot.removeEventListener('contextmenu', openContextMenu, true)
      menuPress.destroy()
      scrollRoot.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', closeOnScroll)
      window.removeEventListener('blur', closeOnBlur)
      layout.disconnect()
      cancelAnimationFrame(selectionFrame)
    }
  })
  onCleanup(() => {
    linkDialog?.close()
    imageImport?.destroy()
    videoImport?.destroy()
    articleImport?.destroy()
    sourceInsert?.destroy()
    if (!handle) return
    props.onDispose?.(handle)
    handle?.destroy()
  })

  createEffect(() => [props.imageContext?.(), props.inlineAi] as const, () => {
    closeMenu()
    closeInlineEdit(false)
    resetSelectionMenu()
  }, { defer: true })

  createEffect(() => popup()?.trigger, (trigger) => {
    const view = handle?.editor.view
    if (!trigger || !view || view.composing || !globalThis.CSS?.highlights || !globalThis.Highlight) return
    const start = view.domAtPos(trigger.from, 1)
    const end = view.domAtPos(trigger.to, -1)
    const range = view.dom.ownerDocument.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    const highlight = new Highlight(range)
    CSS.highlights.set('onebox-slash-query', highlight)
    return () => {
      if (CSS.highlights.get('onebox-slash-query') === highlight) CSS.highlights.delete('onebox-slash-query')
    }
  })

  createEffect(() => {
    const index = highlighted()
    return { current: popup(), active: items()[index], child: submenu()?.active, index }
  }, ({ current, active, child, index }) => {
    const dom = handle?.editor.view.dom
    if (!dom) return
    if (current) dom.setAttribute('aria-controls', child === undefined ? menuId : `${menuId}-submenu`)
    else dom.removeAttribute('aria-controls')
    if (child !== undefined) dom.setAttribute('aria-activedescendant', `${menuId}-submenu-${child}`)
    else if (active) dom.setAttribute('aria-activedescendant', `${menuId}-${index}`)
    else dom.removeAttribute('aria-activedescendant')
    if (current?.searchHint) dom.setAttribute('aria-describedby', `${menuId}-search-hint`)
    else dom.removeAttribute('aria-describedby')
  })

  return (
    <div class="editor-shell">
      <Show when={props.attachmentStatus}>
        <div class="attachment-status" role="status">
          <span class="preview-spinner" aria-hidden="true" />
          {props.attachmentStatus}
        </div>
      </Show>
      <div class="video-job-tray" ref={videoTray} />
      <div class="editor-scroll" ref={scrollRoot}
        onPointerMove={props.showSelectionToolbar ? hoverSelection : undefined}
        onPointerUp={props.showSelectionToolbar ? hoverAfterSelection : undefined}>
        <div class="editor-mount" ref={element} hidden={!!gallery()} />
        <Show when={gallery()}>{(layout) => (
          <GalleryView doc={doc()!} layout={layout()} view={handle!.editor.view} editable={editable()}
            context={() => props.imageContext?.()} watchImage={handle!.watchImage}
            onPasteFiles={props.onInsertFiles ? files => props.onInsertFiles?.(files, 'end') : undefined}
            onPasteLink={text => pasteLink(text, 'end')}
            resolveVideo={props.resolveVideo}
            onAddVideo={props.resolveVideo && props.imageContext ? () => videoImport?.begin('end') : undefined}
            onCopyMedia={props.onCopyMedia}
            onAddImage={props.imageContext ? addGalleryImage : undefined} onExit={exitGallery} toolbarHost={props.galleryTools} />
        )}</Show>
      </div>
      <Show when={summary()?.headings.length}>
        <DocumentOutline headings={summary()!.headings} view={handle!.editor.view} scroller={scrollRoot} />
      </Show>
      <Show when={selectionMenu()}>
        {(current) => (
          <Portal>
            <SelectionToolbar {...current()} editor={handle!.editor} onClose={closeSelectionMenu}
              ref={(element) => { selectionElement = element }}
              onInsertMath={(draft, display) => {
                const { selection } = current()
                const editor = handle!.editor
                closeSelectionMenu()
                requestSource(t('LaTeX source'), draft, (value) => {
                  if (!editor.isEditable || editor.state.doc !== selection.$from.doc) return
                  const formula = { type: 'math', attrs: { latex: value.trim(), display } }
                  editor.chain().command(({ tr }) => {
                    closeHistory(tr)
                    tr.setSelection(selection)
                    return true
                  }).insertContent(display ? { type: 'paragraph', content: [formula] } : formula).run()
                })
              }}
            />
          </Portal>
        )}
      </Show>
      <Show when={inlineEdit()} keyed>
        {(edit) => <Portal><InlineAiEditor editor={handle!.editor} reference={edit}
          scrollRoot={scrollRoot} close={closeInlineEdit} /></Portal>}
      </Show>
      <Show when={popup()?.searchHint}>
        {(point) => <Portal><span class="editor-slash-search-hint" id={`${menuId}-search-hint`}
          style={{ '--slash-hint-x': `${point().x}px`, top: `${point().y}px` }}>{t('Type to search')}</span></Portal>}
      </Show>
      <Show when={popup()}>
        {(current) => (
          <Portal><BlockMenu
            id={menuId}
            anchor={current()}
            query={current().trigger ? commandQuery(current().trigger) : undefined}
            groups={groups()}
            active={highlighted()}
            submenu={submenuView()}
            keyboardHighlight={keyboardHighlight()}
            isPressing={() => menuPress.active(popupElement)}
            onHighlight={hoverItem}
            onChoose={(index) => runItem(index)}
            onDismiss={current().media ? undefined : closeMenu}
            onChooseSubmenu={(index) => runItem(index, true)}
            onHighlightSubmenu={highlightChild}
            ref={(el) => { popupElement = el }}
          /></Portal>
        )}
      </Show>
    </div>
  )
}
