import { t } from '../i18n'
import { Editor, Extension, type JSONContent } from '@tiptap/core'
import { Fragment, Mark } from '@tiptap/pm/model'
import type { Node } from '@tiptap/pm/model'
import { EditorState, NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state'
import { CellSelection } from '@tiptap/pm/tables'
import type { EditorProps, EditorView } from '@tiptap/pm/view'
import { isRelativeResource, mediaLinkSelector } from './attachmentLinks'
import { isClickFromRelease, isReorderedPointerRelease, OWN_INPUT_ATTRIBUTE, reachesDragThreshold } from './buttonClickTolerance'
import { aiDocumentPlugin, aiInlineSourcePlugin, aiSelectionPlugin, aiWorkPlugin } from './aiDocument'
import { imageRangeSelectionPlugin, isBlockSelection } from './blockSelection'
import { HeadingShortcuts, MarkdownTaskInput, slashHintPlugin, ViewportGroupEditing } from './blockCommands'
import { createBlockPresentation, keepTableCaretVisible } from './blockPresentation'
import { followFootnote, footnoteMarker, linkNavigationPlugin, linkPosition, type LinkPreviewOptions } from './footnoteNavigation'
import { documentFindPlugin } from './documentFind'
import { headingSectionsPlugin } from './headingSections'
import { browserSourcePlugin } from './browserSource'
import { editorImage, type ImageDimensions } from './editorImage'
import { ImageAssetCache, type ImageReader, type ImageVersion, type WatchImage } from './imageAssetCache'
import { createCodeHighlight } from './codeHighlight'
import { developmentSession } from './developmentSession'
import {
  caretAtEditorPoint, clickMediaGutter, continueAfterBlock, deleteDivider, enterAfterMedia, documentWithoutEmptyContinuation, emptyContinuationPlugin, isGutterPress,
  mediaGutterAt, nearestCaret, openMediaGap, placeCaretInGutter, removeMediaReference, taskCaretAtPoint,
} from './editorCaret'
import { parseMarkdown, serializeMarkdown } from './markdown'
import type { ViewportMetrics } from './metrics'
import { MarkdownImage, MarkdownMath } from './markdownNodes'
import { EditorMath } from './mathNode'
import { previewSelectedObject } from './previewActivation'
import { richLanguage } from './richBlock'
import { extensions, schema } from './schema'
import { listMarkerCharacters } from './listLayout'
import { listSelectionPlugin } from './listSelection'
import { blockNodeViews, type ViewportObserver } from './viewport/blockNodeView'
import { HeightCache } from './viewport/heights'
import { createViewportObserver } from './viewport/observer'
import { markedVideo, videoBlockPlugin } from './video'
import { videoRowsPlugin } from './videoRows'
import { createVisibilityPlugin } from './viewport/visibility'

export interface EditorHandle {
  editor: Editor
  viewportMetrics?: ViewportMetrics
  loadMarkdown(text: string): void
  loadBlocks(blocks: JSONContent[], grouped?: boolean, attrs?: Record<string, unknown>): void
  appendBlocks(blocks: JSONContent[]): void
  resetDocument(doc: Node): void
  restoreState(state: EditorState): void
  refreshImages(): void
  toMarkdown(): string
  /** The editor's image cache, shared so other views of the document decode each image once. */
  watchImage?: WatchImage
  /** The same images at the size of a gallery tile. */
  watchThumbnail?: WatchImage
  destroy(): void
}

const BLOCKS_PER_GROUP = 64

function isCaretClick(view: EditorView, event: MouseEvent) {
  return view.editable && !view.composing && event.button === 0 &&
    !event.defaultPrevented && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
    !(event.target as Element | null)?.closest?.('button, input, [contenteditable="false"], p[data-standalone-image]')
}

function canCollapseSelection(view: EditorView, event: MouseEvent) {
  const { selection } = view.state
  return isCaretClick(view, event) && !selection.empty &&
    (selection instanceof TextSelection || selection instanceof CellSelection || isBlockSelection(selection))
}

function collapseClickedSelection(view: EditorView, caret: Selection | undefined) {
  if (!(caret instanceof TextSelection) || !caret.empty) return false
  if (!caret.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(caret))
  view.focus()
  return true
}

function nativeTextRange(view: EditorView) {
  const selection = view.dom.ownerDocument.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed || !view.dom.contains(selection.anchorNode) ||
    !view.dom.contains(selection.focusNode)) return
  return selection.getRangeAt(0)
}

function nativeRangeChanged(view: EditorView, before: Range | undefined) {
  const range = nativeTextRange(view)
  return !!range && (!before || range.startContainer !== before.startContainer || range.startOffset !== before.startOffset ||
    range.endContainer !== before.endContainer || range.endOffset !== before.endOffset)
}

function linkHref(link: Element | null) {
  const href = link?.getAttribute('data-image-href') ?? link?.getAttribute('data-video-href') ?? link?.getAttribute('href')
  return href && (isRelativeResource(href) || /^https?:\/\//i.test(href)) ? href : undefined
}

export function createEditor(opts: {
  element: HTMLElement
  scrollRoot: HTMLElement
  markdown: string
  editable?: boolean
  onUpdate: (doc: Node) => void
  onDocumentChange?: (doc: Node) => void
  /** Reports when the editor becomes editable or read-only (loading, read-only files, dev restarts). */
  onEditableChange?: (editable: boolean) => void
  handleKeyDown?: NonNullable<EditorProps['handleKeyDown']>
  handleTextInput?: EditorProps['handleTextInput']
  handleDrop?: EditorProps['handleDrop']
  handlePaste?: EditorProps['handlePaste']
  resolveVideo?: (href: string) => Promise<string>
  readImage?: ImageReader
  readThumbnail?: ImageReader
  imageVersion?: ImageVersion
  imageContext?: () => string | null
} & LinkPreviewOptions): EditorHandle {
  const heights = new HeightCache()
  const highlight = createCodeHighlight(opts.scrollRoot)
  const localImages = new Set<() => void>()
  const imageCache = opts.readImage && new ImageAssetCache(opts.readImage, opts.imageVersion)
  const thumbnailCache = opts.readThumbnail && new ImageAssetCache(opts.readThumbnail, opts.imageVersion)
  const watching = (cache?: ImageAssetCache): WatchImage | undefined => cache && ((href, context, listener) => {
    const { refresh, release } = cache.watch(href, context, listener)
    localImages.add(refresh)
    return () => { localImages.delete(refresh); release() }
  })
  const watchImage = watching(imageCache)
  const watchThumbnail = watching(thumbnailCache)
  const presentation = createBlockPresentation(highlight, heights, opts.resolveVideo, opts.imageContext, watchImage)
  const viewportMetrics = import.meta.env.DEV
    ? { created: 0, destroyed: 0, transactions: 0, lastTransactionMs: 0, maxTransactionMs: 0 }
    : undefined
  let observer: ViewportObserver | null = null
  const nodeViews = () => blockNodeViews(heights, () => observer, presentation.present)
  let mousePress: { x: number; y: number; selection: Selection; nativeRange?: Range; dragged: boolean } | undefined
  const finishesDrag = (view: EditorView) => !!mousePress &&
    (mousePress.dragged || nativeRangeChanged(view, mousePress.nativeRange) ||
      (!view.state.selection.empty && !view.state.selection.eq(mousePress.selection)))
  const linkAt = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return null
    const footnote = target.closest<HTMLElement>(footnoteMarker)
    if (footnote) return footnote
    const link = target.closest(`a[href], ${mediaLinkSelector}`)
    return opts.openResource && linkHref(link) ? link : null
  }
  // ⌘ + click opens a web link in the side browser; ⌘⇧ + click hands it to the default browser.
  const followLink = (view: EditorView, link: Element, external = false) => {
    if (link instanceof HTMLElement && link.matches(footnoteMarker)) return followFootnote(view, link)
    const href = linkHref(link)
    if (href) opts.openResource?.(href, external ? { external } : { from: linkPosition(view, link) })
  }
  const commandLink = (event: MouseEvent) => event.button === 0 &&
    (event.metaKey || event.ctrlKey) && !event.altKey ? linkAt(event.target) : null
  let handledLink: PointerEvent | undefined
  let lastLinkClick: { link: Element; event: MouseEvent } | undefined
  const followClickedLink = (view: EditorView, link: Element, event: MouseEvent, moved: boolean) => {
    const media = link.matches(mediaLinkSelector)
    if (handledLink && isClickFromRelease(event, handledLink)) {
      event.preventDefault()
      return true
    }
    if (event.button !== 0 || event.altKey || (event.shiftKey && !event.metaKey && !event.ctrlKey) || (moved && !media) ||
      ((view.editable || media) && !event.metaKey && !event.ctrlKey)) return false
    event.preventDefault()
    if (!moved) {
      lastLinkClick = { link, event }
      followLink(view, link, event.shiftKey)
    }
    return true
  }
  const imageDimensions = new WeakMap<Node, ImageDimensions>()
  const typeAtMediaGap = (view: EditorView, text: string) => {
    if (!openMediaGap(view)) return false
    const { from, to } = view.state.selection
    const insert = () => view.state.tr.insertText(text)
    if (!opts.handleTextInput?.(view, from, to, text, insert)) view.dispatch(insert().scrollIntoView())
    return true
  }
  const viewport = Extension.create({
    name: 'oneboxViewport',
    addProseMirrorPlugins() {
      // Tiptap 在创建 EditorView 时会覆盖 editorProps.nodeViews。
      return [
        createVisibilityPlugin(),
        videoRowsPlugin(),
        emptyContinuationPlugin(),
        linkNavigationPlugin(opts),
        slashHintPlugin(),
        aiDocumentPlugin(),
        aiInlineSourcePlugin(),
        aiSelectionPlugin(),
        aiWorkPlugin(),
        browserSourcePlugin(),
        documentFindPlugin(),
        headingSectionsPlugin(),
        listSelectionPlugin(opts.scrollRoot),
        imageRangeSelectionPlugin(),
        new Plugin({
          props: { nodeViews: nodeViews() },
          view(view) {
            opts.onDocumentChange?.(view.state.doc)
            let editable = view.editable
            opts.onEditableChange?.(editable)
            return {
              update(view, previous) {
                if (view.state.doc !== previous.doc) opts.onDocumentChange?.(view.state.doc)
                if (view.editable === editable) return
                editable = view.editable
                presentation.setEditable(editable)
                opts.onEditableChange?.(editable)
              },
            }
          },
        }),
      ]
    },
  })
  const inlineImage = MarkdownImage.extend({
    addNodeView() {
      return ({ node, view, getPos }) => editorImage(node, view, getPos, {
        watch: watchImage, context: opts.imageContext, dimensions: imageDimensions,
      })
    },
  })
  const editor = new Editor({
    element: opts.element,
    editable: opts.editable ?? true,
    extensions: [
      ...extensions.map(extension => {
        if (extension === MarkdownImage) return inlineImage
        if (extension === MarkdownMath) return EditorMath
        return extension
      }),
      MarkdownTaskInput,
      ViewportGroupEditing,
      HeadingShortcuts,
      viewport,
      // Runs before the default Backspace and Delete, which would merge text into a video block.
      Extension.create({ name: 'oneboxVideoBlock', priority: 1000, addProseMirrorPlugins: () => [videoBlockPlugin()] }),
    ],
    content: parseMarkdown(opts.markdown, schema).toJSON(),
    onBeforeCreate: ({ editor }) => {
      if (!import.meta.env.DEV) return
      const snapshot = developmentSession.snapshot
      // A new Tiptap instance normally creates new node types. Reuse the schema
      // when its source is unchanged so document and undo history stay in memory.
      if (snapshot?.editorState && snapshot.schemaSource === schema) {
        editor.schema = snapshot.editorState.schema
        editor.extensionManager.schema = editor.schema
      }
    },
    editorProps: {
      attributes: state => ({
        style: `--md-marker-chars: ${listMarkerCharacters(state.doc)}`,
        'aria-label': opts.editable === false ? t('Markdown preview') : t('Markdown editor'),
        'aria-multiline': 'true', role: 'textbox',
        autocorrect: 'off', autocapitalize: 'none',
      }),
      clipboardTextSerializer: (slice, view) =>
        serializeMarkdown(view.state.schema.topNodeType.create(null, slice.content)),
      handleKeyDown(view, event) {
        if (opts.handleKeyDown?.(view, event)) return true
        if (previewSelectedObject(view, event)) return true
        if (!view.editable || view.composing || event.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
          event.shiftKey) return false
        const { selection } = view.state
        if ((event.key === 'Backspace' || event.key === 'Delete') && deleteDivider(view, event.key === 'Backspace')) return true
        if (event.key === 'Enter' && enterAfterMedia(view)) return true
        if ((event.key === 'Backspace' || event.key === 'Delete') && selection instanceof NodeSelection &&
          removeMediaReference(view, selection.from)) return true
        if (event.key !== 'Escape' && event.key !== 'Enter') return false
        if (!isBlockSelection(selection)) return false
        const caret = Selection.findFrom(selection.$from, 1, true)
        if (caret && caret.from < selection.to) view.dispatch(view.state.tr.setSelection(caret))
        else if (event.key === 'Escape') {
          const exit = Selection.findFrom(selection.$to, 1, true) ?? Selection.findFrom(selection.$from, -1, true)
          view.dispatch(view.state.tr.setSelection(exit ?? Selection.near(selection.$to)))
        }
        return true
      },
      handleClickOn(_view, _pos, node, _nodePos, event) {
        // ProseMirror's coordinate hit test can resolve the divider from its surrounding margin.
        return node.type.name === 'horizontalRule' && !(event.target as Element | null)?.closest?.('hr')
      },
      handleClick(view, pos, event) {
        if (finishesDrag(view) || !isCaretClick(view, event)) return false
        const taskCaret = taskCaretAtPoint(view, event.clientX, event.clientY)
        return collapseClickedSelection(view, taskCaret ??
          (canCollapseSelection(view, event) ? nearestCaret(view, pos, event.clientY) : undefined))
      },
      handleDrop: opts.handleDrop,
      handlePaste(view, event, slice) {
        if (slice.content.size || event.clipboardData?.files.length || event.clipboardData?.items.length) openMediaGap(view)
        return opts.handlePaste?.(view, event, slice) ?? false
      },
      handleTextInput(view, from, to, text, insert) {
        return typeAtMediaGap(view, text) || opts.handleTextInput?.(view, from, to, text, insert) || false
      },
      handleScrollToSelection(view) {
        keepTableCaretVisible(view)
        return false
      },
      handleDOMEvents: {
        beforeinput(view, event) {
          if (view.editable && !view.composing && !event.isComposing && event.cancelable &&
            ((event.inputType === 'insertParagraph' && enterAfterMedia(view)) ||
            (['deleteContentBackward', 'deleteContentForward'].includes(event.inputType) && deleteDivider(view, event.inputType === 'deleteContentBackward')))) {
            event.preventDefault()
            return true
          }
          if (event.inputType === 'insertCompositionText' || event.isComposing ||
            (event.inputType === 'insertText' && !event.cancelable)) {
            openMediaGap(view)
            return false
          }
          if (event.inputType !== 'insertText' || !event.data || !typeAtMediaGap(view, event.data)) return false
          event.preventDefault()
          return true
        },
        mousedown(_view, event) {
          // ProseMirror 1.44 selects leaf nodes on mousedown, before handleClickOn.
          const target = event.target as Element | null
          if (target?.matches?.('.onebox-block') && target.firstElementChild?.matches('hr')) {
            event.preventDefault()
            return true
          }
          if (!commandLink(event)) return false
          // Keep ProseMirror's modifier-click node selection from retargeting this link.
          event.preventDefault()
          return true
        },
        click(view, event) {
          const moved = !!mousePress?.dragged
          const dragged = event.detail > 0 && finishesDrag(view)
          mousePress = undefined
          const target = event.target as Element | null
          const anchor = target?.closest?.('a[href]')
          if (anchor && view.editable) event.preventDefault()
          const link = linkAt(event.target)
          if (link && followClickedLink(view, link, event, moved)) return true
          const button = target?.closest?.('[data-task-toggle]')
          const item = button?.closest('li')
          if (!item || !view.editable) {
            if (dragged || event.detail !== 1 || !isCaretClick(view, event)) return false
            const caret = canCollapseSelection(view, event) ? caretAtEditorPoint(view, event.clientX, event.clientY)
              : taskCaretAtPoint(view, event.clientX, event.clientY)
            return collapseClickedSelection(view, caret)
          }
          if (event.detail > 0 && moved) return true
          const $pos = view.state.doc.resolve(view.posAtDOM(item, 0))
          for (let depth = $pos.depth; depth > 0; depth--) {
            const node = $pos.node(depth)
            if (node.type.name !== 'listItem') continue
            view.dispatch(view.state.tr.setNodeAttribute($pos.before(depth), 'checked', !node.attrs.checked))
            return true
          }
          return false
        },
      },
    },
    onUpdate: ({ editor, transaction, appendedTransactions }) => {
      if (transaction.docChanged || appendedTransactions.some((tr) => tr.docChanged && !tr.getMeta('preventUpdate'))) {
        opts.onUpdate(documentWithoutEmptyContinuation(editor.state))
      }
    },
  })

  observer = createViewportObserver(editor.view, opts.scrollRoot, { metrics: viewportMetrics })
  for (const child of editor.view.dom.children) observer.observe(child)
  const scrollRoot = opts.scrollRoot
  type SelectionPress = { event: MouseEvent; selection: Selection; nativeRange?: Range }
  type SelectionPointer = SelectionPress & { event: PointerEvent; received: number }
  // `text` is a single press on text, where the browser selects. It is watched in case that goes wrong.
  // `start` is where the text begins when a checkbox was pressed, where the browser selects nothing.
  type Drag = { press?: SelectionPress; text?: SelectionPress; anchor?: TextSelection; recovered?: boolean; waited?: boolean; start?: TextSelection }
  let pointerDown: (Drag & { event: PointerEvent; mouseHeld?: boolean }) | undefined
  let mouseOnlyDrag: Drag | undefined
  let releasedTapPointer: number | undefined
  let earlyRelease: SelectionPointer | undefined
  let handledMediaRelease: PointerEvent | undefined
  let latestEditorPress = -Infinity
  let latestPointerRelease = -Infinity
  // The last release was on something else, such as a menu that closed and left the text under the pointer.
  let releasedOutside = false
  // Keep editor press recovery away from the player's controls. Modifier link taps have their own path.
  const ownsInput = (event: Event) => event.target instanceof Element && !!event.target.closest(`[${OWN_INPUT_ATTRIBUTE}]`)
  const insideEditor = (event: Event) => event.target instanceof globalThis.Node && scrollRoot.contains(event.target) && !ownsInput(event)
  const insideLinkEditor = (event: Event) => event.target instanceof globalThis.Node && editor.view.dom.contains(event.target)
  const dismissObjectSelection = (event: MouseEvent) => {
    const view = editor.view
    const target = event.target
    const { selection } = view.state
    if (!(selection instanceof NodeSelection) || event.defaultPrevented || event.button !== 0 ||
      event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || view.composing || !(target instanceof Element) ||
      target.closest('dialog[open]')) return
    const inDocument = view.dom.contains(target)
    if (inDocument && target.closest('hr, .chart-surface, .markdown-math, .editor-image img, .editor-image-controls, .editor-image-resize, .video-frame, .video-captions, .editor-video-resize')) return

    const isChart = (node: Node) => node.type.name === 'codeBlock' && richLanguage(String(node.attrs.language ?? '')) !== undefined
    const video = !!markedVideo(selection.node)
    const divider = selection.node.type.name === 'horizontalRule'
    if (!video && !divider && !isChart(selection.node) && selection.node.type.name !== 'image' && selection.node.type.name !== 'math') return
    const { scrollTop, scrollLeft } = scrollRoot

    const inEditor = insideEditor(event)
    const clicked = inEditor && isCaretClick(view, event) ? caretAtEditorPoint(view, event.clientX, event.clientY) : undefined
    const after = Selection.findFrom(selection.$to, 1, true)
    const before = Selection.findFrom(selection.$from, -1, true)
    const caret = [clicked, after, before].find((candidate) => candidate instanceof TextSelection &&
      !isChart(candidate.$head.parent) && !markedVideo(candidate.$head.parent))
    if (caret) view.dispatch(view.state.tr.setSelection(caret))
    else if (video || divider) {
      if (inDocument) continueAfterBlock(view, selection.from)
    } else if (!inEditor || !isChart(selection.node) || !continueAfterBlock(view, selection.from)) {
      const fallback = after ?? before ?? Selection.findFrom(selection.$from, 1, true)
      if (fallback) view.dispatch(view.state.tr.setSelection(fallback))
    }
    if (scrollRoot.scrollTop !== scrollTop) scrollRoot.scrollTop = scrollTop
    if (scrollRoot.scrollLeft !== scrollLeft) scrollRoot.scrollLeft = scrollLeft
  }
  const discardStaleMouseEvent = (event: MouseEvent) => {
    if (event.button !== 0 || event.timeStamp >= latestEditorPress || !insideEditor(event)) return false
    // A late release/click from the previous tap must not finish the next drag.
    event.preventDefault()
    event.stopImmediatePropagation()
    return true
  }
  const selectionPress = (event: MouseEvent): SelectionPress | undefined => {
    const view = editor.view
    const target = event.target
    if (!(target instanceof Element) || !insideEditor(event) || !isCaretClick(view, event) ||
      (!canCollapseSelection(view, event) && !isGutterPress(view, event, scrollRoot) && !target.closest('li[data-checked]'))) return
    return { event, selection: view.state.selection, nativeRange: nativeTextRange(view)?.cloneRange() }
  }
  const textPress = (event: MouseEvent): SelectionPress | undefined => {
    const view = editor.view
    const target = event.target
    if (!(target instanceof Element) || event.detail > 1 || !insideLinkEditor(event) || !isCaretClick(view, event) ||
      !target.closest('p,h1,h2,h3,h4,h5,h6,li') || target.closest('td,th,pre')) return
    return { event, selection: view.state.selection, nativeRange: nativeTextRange(view)?.cloneRange() }
  }
  /** The start of the task whose checkbox is pressed. A tap ticks it, but a drag from there selects its text: the box
   *  is so close to the first letter that it is easily what gets pressed. */
  const taskStart = (event: MouseEvent) => {
    const view = editor.view
    const toggle = event.target instanceof Element ? event.target.closest('[data-task-toggle]') : null
    // A press that shows up as a movement has no button of its own, which is -1.
    if (!toggle || !view.editable || view.composing || event.button > 0 || event.defaultPrevented || !view.dom.contains(toggle) ||
      event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return
    const text = toggle.parentElement?.querySelector(':scope > div > p')
    return text ? TextSelection.create(view.state.doc, view.posAtDOM(text, 0)) : undefined
  }
  const taskPress = (event: MouseEvent): Pick<Drag, 'text' | 'start'> => {
    const start = taskStart(event)
    return start ? { start, text: { event, selection: editor.view.state.selection, nativeRange: nativeTextRange(editor.view)?.cloneRange() } } : {}
  }
  const collapseTap = (press: SelectionPress, release: PointerEvent) => {
    const view = editor.view
    const { event, selection } = press
    const current = view.state.selection
    if (selection.$from.doc !== view.state.doc || (!current.empty && !selection.eq(current)) || nativeRangeChanged(view, press.nativeRange) ||
      reachesDragThreshold(release.clientX - event.clientX, release.clientY - event.clientY)) return false
    if (selection.empty) {
      return placeCaretInGutter(view, release, scrollRoot) ||
        collapseClickedSelection(view, taskCaretAtPoint(view, release.clientX, release.clientY))
    }
    return collapseClickedSelection(view, caretAtEditorPoint(view, release.clientX, release.clientY))
  }
  const finishLinkTap = (down: PointerEvent, up: PointerEvent) => {
    const link = commandLink(down)
    if (!link || !insideLinkEditor(down) || !insideLinkEditor(up) || link !== linkAt(up.target) ||
      up.altKey || mousePress?.dragged ||
      reachesDragThreshold(up.clientX - down.clientX, up.clientY - down.clientY)) return
    handledLink = up
    if (lastLinkClick?.link !== link || !isClickFromRelease(lastLinkClick.event, up)) followLink(editor.view, link, up.shiftKey)
    return true
  }
  const finishMediaTap = (down: PointerEvent, up: PointerEvent) => {
    const view = editor.view
    const row = mediaGutterAt(view, down)
    if (!row || row !== mediaGutterAt(view, up) || mousePress?.dragged ||
      reachesDragThreshold(up.clientX - down.clientX, up.clientY - down.clientY)) return false
    handledMediaRelease = up
    clickMediaGutter(view, row)
    return true
  }
  // WebKit can deliver a trackpad tap with its release first. It then takes the button for held, so the next press
  // does not arrive at all, only movements. That is so wherever the tap was, also on a checkbox or outside the editor.
  // The press can also come only after the drag, or not at all, which the first drag has no warning of. A movement
  // with the button held that nothing announced is then the drag itself. It began where the pointer rested.
  let pressed = false
  let looseRelease: PointerEvent | undefined
  let rest: PointerEvent | undefined
  let heldUnannounced = false
  const startSelectionTap = (event: PointerEvent) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0) return
    const late = !!looseRelease && event.timeStamp <= looseRelease.timeStamp
    looseRelease = undefined
    pressed = !late
    beginSelectionTap(event)
    if (!late) return
    // The rest of a tap on a menu that has closed is no press on the text below it.
    if (releasedOutside && insideEditor(event)) event.preventDefault()
    pointerDown = undefined
    releasedTapPointer = event.pointerId
  }
  const beginSelectionTap = (event: PointerEvent) => {
    const drag = pointerDown
    if (drag?.recovered && event.timeStamp < latestEditorPress && insideEditor(event) &&
      Math.hypot(event.clientX - drag.event.clientX, event.clientY - drag.event.clientY) <= 40) {
      // The press of the drag that is already going on. It knows best where that began.
      const { start } = taskPress(event)
      const anchor = drag.anchor && (start ?? caretForDrag(editor.view, event))
      if (anchor instanceof TextSelection) drag.anchor = anchor
      else if (drag.press) drag.press = { ...drag.press, event }
    }
    if (discardStaleMouseEvent(event)) return
    const onCommandLink = !!commandLink(event) && insideLinkEditor(event)
    const onMediaGutter = !!mediaGutterAt(editor.view, event)
    if (onCommandLink || onMediaGutter) {
      mousePress = { x: event.clientX, y: event.clientY, selection: editor.state.selection, dragged: false }
    }
    if (!onMediaGutter) dismissObjectSelection(event)
    if (insideEditor(event) || onMediaGutter) latestEditorPress = event.timeStamp
    const release = earlyRelease
    releasedTapPointer = undefined
    earlyRelease = undefined
    mouseOnlyDrag = undefined
    if (event.defaultPrevented) {
      // A control may already have paired this delayed press with its release.
      pointerDown = undefined
      return
    }
    const press = selectionPress(event)
    if (release && (insideEditor(event) || onCommandLink || onMediaGutter) &&
      isReorderedPointerRelease(event, release.event, performance.now() - release.received)) {
      // WKWebView can deliver pointerup before pointerdown. The gesture has already ended.
      pointerDown = undefined
      releasedTapPointer = event.pointerId
      if (finishLinkTap(event, release.event) || finishMediaTap(event, release.event) ||
        (press && press.selection.eq(release.selection) && collapseTap(press, release.event))) event.preventDefault()
      return
    }
    pointerDown = { event, press, text: textPress(event), ...taskPress(event) }
  }
  // Past the left or right edge, a drag means "from (to) the start or end of the line", not the page middle
  // that a tap in the padding resolves to; otherwise dragging leftwards past a short line selects nothing.
  const caretForDrag = (view: EditorView, event: MouseEvent) => {
    const bounds = view.dom.getBoundingClientRect()
    const style = getComputedStyle(view.dom)
    const start = bounds.left + (parseFloat(style.paddingLeft) || 0) + 1
    const end = bounds.right - (parseFloat(style.paddingRight) || 0) - 1
    const x = bounds.width > 2 && end > start ? Math.max(start, Math.min(end, event.clientX)) : event.clientX
    return caretAtEditorPoint(view, x, event.clientY)
  }
  const extendTextDrag = (anchor: TextSelection, event: MouseEvent) => {
    const view = editor.view
    if (!view.editable || view.composing || anchor.$anchor.doc !== view.state.doc) return
    const head = caretForDrag(view, event)
    if (!(head instanceof TextSelection)) return
    const range = TextSelection.create(view.state.doc, anchor.anchor, head.head)
    if (!range.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(range).setMeta('pointer', true))
  }
  const finishSelectionTap = (event: PointerEvent) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0) return
    looseRelease = pressed ? undefined : event
    releasedOutside = !insideEditor(event)
    pressed = heldUnannounced = false
    if (discardStaleMouseEvent(event)) return
    const down = pointerDown
    if (down && (down.event.pointerId !== event.pointerId || event.timeStamp < down.event.timeStamp)) return
    if (down && mediaGutterAt(editor.view, down.event)) updateMousePress(event)
    latestPointerRelease = event.timeStamp
    pointerDown = undefined
    releasedTapPointer = undefined
    const completed = down ?? mouseOnlyDrag
    mouseOnlyDrag = undefined
    // A quick flick can end before the browser has selected anything.
    if (completed && !completed.anchor && completed.text) moveTextDrag(completed, event, true)
    // A drag that came back to where it began is still no tap.
    if (completed?.waited) completed.press = completed.text = undefined
    if (completed?.anchor) {
      extendTextDrag(completed.anchor, event)
      return
    }
    if (down && (finishLinkTap(down.event, event) || finishMediaTap(down.event, event))) {
      earlyRelease = undefined
      return
    }
    // Also remembered for plain text: a press that arrives after this must not count as still held.
    const release = selectionPress(event) ?? textPress(event) ?? ((linkAt(event.target) && insideLinkEditor(event)) || mediaGutterAt(editor.view, event)
      ? { event, selection: editor.state.selection } : undefined)
    earlyRelease = !completed && release ? { ...release, event, received: performance.now() } : undefined
    if (release && down?.press) collapseTap(down.press, event)
  }
  const cancelSelectionTap = () => {
    releasedTapPointer = undefined
    pointerDown = undefined
    mouseOnlyDrag = undefined
    earlyRelease = undefined
  }
  const updateMousePress = (event: MouseEvent) => {
    if (mousePress && event.timeStamp >= latestEditorPress &&
      reachesDragThreshold(event.clientX - mousePress.x, event.clientY - mousePress.y)) {
      mousePress.dragged = true
    }
  }
  /** Whether the browser's selection starts where the pointer was pressed. */
  const startsAt = (view: EditorView, anchor: TextSelection) => {
    const native = view.dom.ownerDocument.getSelection()
    if (!native?.anchorNode) return false
    try { return Math.abs(view.posAtDOM(native.anchorNode, native.anchorOffset) - anchor.anchor) <= 1 }
    catch { return false }
  }
  const moveTextDrag = (down: Drag, event: MouseEvent, last = false) => {
    if (down.anchor) {
      extendTextDrag(down.anchor, event)
      return
    }
    const press = down.press ?? down.text
    if (!press || !reachesDragThreshold(event.clientX - press.event.clientX, event.clientY - press.event.clientY)) return
    const view = editor.view
    const settle = () => { down.press = down.text = undefined }
    if (!view.editable || view.composing || press.selection.$from.doc !== view.state.doc) return settle()
    const { clientX, clientY } = press.event
    const ownAnchor = down.start ?? (down.recovered || isGutterPress(view, press.event, scrollRoot)
      ? caretForDrag(view, press.event) : taskCaretAtPoint(view, clientX, clientY))
    const anchor = ownAnchor ?? (down.text && caretAtEditorPoint(view, clientX, clientY))
    if (!(anchor instanceof TextSelection)) return settle()
    if (nativeRangeChanged(view, press.nativeRange)) {
      // Keep a native selection that has already grown, unless it starts in another place: pressed inside
      // selected text, WebKit now and then begins only where the pointer has got to.
      if (!down.text || startsAt(view, anchor)) return settle()
    } else if (!view.state.selection.empty && !view.state.selection.eq(press.selection)) return settle()
    else if (!ownAnchor && !down.waited && !last) {
      // The browser selects after this event. Take over only when it has not done so by the next one.
      down.waited = true
      return
    }
    settle()
    down.anchor = anchor
    mousePress ??= { x: press.event.clientX, y: press.event.clientY, selection: press.selection,
      nativeRange: press.nativeRange, dragged: true }
    mousePress.dragged = true
    if (!view.hasFocus()) view.focus()
    extendTextDrag(anchor, event)
  }
  const moveSelectionTap = (event: PointerEvent) => {
    if (event.isPrimary && event.pointerType === 'mouse' && event.buttons === 0) rest = event
    // After an up-before-down tap, WKWebView can report the next three-finger
    // press as a pointermove with buttons=1. Hover coordinates belong to neither drag.
    const again = releasedTapPointer === event.pointerId
    if (event.isPrimary && event.pointerType === 'mouse' && event.buttons !== 0 && (again || (!pressed && !pointerDown && !heldUnannounced))) {
      releasedTapPointer = undefined
      heldUnannounced = true
      const view = editor.view
      const near = !!rest && Math.hypot(event.clientX - rest.clientX, event.clientY - rest.clientY) <= 40
      // Something dragged in from elsewhere passes over the text without having begun there.
      const own = again || near || !rest
      const origin = near ? rest! : event
      const target = origin.target
      if (own && event.buttons === 1 && !event.defaultPrevented && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
        view.editable && !view.composing && target instanceof Element && scrollRoot.contains(target) &&
        (taskStart(origin) || !target.closest('button,input,textarea,a,[contenteditable="false"],td,th')) &&
        (target.closest('p,h1,h2,h3,h4,h5,h6,li') || target === scrollRoot || target === view.dom || target === view.dom.parentElement)) {
        latestEditorPress = event.timeStamp
        mousePress = undefined
        const task = taskPress(origin)
        pointerDown = { event: origin, recovered: true, text: textPress(origin), press: task.start ? undefined : { event: origin, selection: view.state.selection,
          nativeRange: nativeTextRange(view)?.cloneRange() }, ...task }
      }
    }
    const down = pointerDown
    if (!down || event.pointerId !== down.event.pointerId || event.timeStamp < down.event.timeStamp) return
    // A primary pointerdown is itself a press, even before a compatibility mousedown.
    if (down.mouseHeld !== false) {
      updateMousePress(event)
      moveTextDrag(down, event)
    }
  }
  const moveMousePress = (event: MouseEvent) => {
    updateMousePress(event)
    if (event.timeStamp < latestEditorPress) return
    // WebKit may deliver movement through either stream. A matching mousedown
    // remains held until release, including dragged events reporting buttons=0.
    const down = pointerDown?.mouseHeld ? pointerDown : mouseOnlyDrag
    if (!down) return
    moveTextDrag(down, event)
    if (down.anchor) event.preventDefault()
  }
  const endMousePress = (event: MouseEvent) => {
    if (event.button !== 0 || discardStaleMouseEvent(event)) return
    const anchor = pointerDown?.anchor ?? mouseOnlyDrag?.anchor
    if (anchor) extendTextDrag(anchor, event)
    mouseOnlyDrag = undefined
    if (pointerDown && event.timeStamp >= pointerDown.event.timeStamp) pointerDown.mouseHeld = false
    updateMousePress(event)
    const view = editor.view
    if (mousePress && !finishesDrag(view) && insideEditor(event) && !mediaGutterAt(view, event)) {
      placeCaretInGutter(view, event, scrollRoot)
    }
  }
  const resetMousePress = () => {
    mousePress = undefined
    pressed = heldUnannounced = false
    looseRelease = rest = undefined
    releasedOutside = false
    handledLink = undefined
    handledMediaRelease = undefined
    lastLinkClick = undefined
    latestEditorPress = -Infinity
    latestPointerRelease = -Infinity
    cancelSelectionTap()
  }
  const recordMousePress = (event: MouseEvent) => {
    if (ownsInput(event) || mediaGutterAt(editor.view, event) || discardStaleMouseEvent(event)) return
    // A delayed compatibility press for a completed tap must not arm a hover drag.
    if (event.button === 0 && !pointerDown && event.timeStamp <= latestPointerRelease) {
      if (releasedOutside && insideEditor(event)) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      return
    }
    // A second press means that the release of the first one was missed.
    if (pointerDown?.mouseHeld === false || (pointerDown?.mouseHeld && event.timeStamp > pointerDown.event.timeStamp)) pointerDown = undefined
    mousePress = undefined
    mouseOnlyDrag = undefined
    const target = event.target as Element | null
    // Task toggles use the native button click. Text and gutter presses still track drag selection.
    if (event.button === 0 && !target?.closest?.('[data-task-toggle]')) {
      latestEditorPress = event.timeStamp
      if (pointerDown && event.timeStamp >= pointerDown.event.timeStamp) pointerDown.mouseHeld = true
      else if (!pointerDown) mouseOnlyDrag = { press: selectionPress(event), text: textPress(event) }
      mousePress = { x: event.clientX, y: event.clientY, selection: editor.state.selection,
        nativeRange: nativeTextRange(editor.view)?.cloneRange(), dragged: false }
    } else if (event.button === 0) {
      if (pointerDown && event.timeStamp >= pointerDown.event.timeStamp) pointerDown.mouseHeld = true
      else if (!pointerDown) mouseOnlyDrag = { ...taskPress(event) }
    }
  }
  // Pressing selected text and pausing would drag the text itself away instead of selecting anew.
  const keepSelecting = (event: DragEvent) => {
    const down = pointerDown ?? mouseOnlyDrag
    if ((down?.text || down?.anchor) && editor.view.state.selection instanceof TextSelection) event.preventDefault()
  }
  const discardStaleClick = (event: MouseEvent) => { if (event.detail > 0) discardStaleMouseEvent(event) }
  const cancelPointerTap = (event: PointerEvent) => {
    pressed = heldUnannounced = false
    if (!pointerDown || (event.pointerId === pointerDown.event.pointerId && event.timeStamp >= pointerDown.event.timeStamp)) {
      cancelSelectionTap()
    }
  }
  const linkEvents = new AbortController()
  {
    let overLink: Element | null = null
    const syncCursor = (event: KeyboardEvent | MouseEvent) => {
      const follow = !!overLink && !event.altKey && (!event.shiftKey || event.metaKey || event.ctrlKey) &&
        (event.metaKey || event.ctrlKey || (!overLink.matches(mediaLinkSelector) && !editor.view.editable))
      scrollRoot.toggleAttribute('data-follow-link', follow)
    }
    const track = (event: MouseEvent) => {
      overLink = linkAt(event.target)
      syncCursor(event)
    }
    const clear = () => {
      overLink = null
      scrollRoot.removeAttribute('data-follow-link')
    }
    const listen = { capture: true, signal: linkEvents.signal }
    // Handle explicit media targets before ProseMirror can infer a nearby block from the coordinates.
    scrollRoot.addEventListener('mousedown', (event) => {
      if (!commandLink(event)?.matches(mediaLinkSelector) && !mediaGutterAt(editor.view, event)) return
      event.preventDefault()
      event.stopPropagation()
    }, listen)
    scrollRoot.addEventListener('click', (event) => {
      // A drag that began on a checkbox and came back to it has selected, not ticked.
      if (mousePress?.dragged && event.detail > 0 && event.target instanceof Element && event.target.closest('[data-task-toggle]')) {
        mousePress = undefined
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      const row = mediaGutterAt(editor.view, event)
      if (row) {
        if (!mousePress?.dragged && !(handledMediaRelease && isClickFromRelease(event, handledMediaRelease))) {
          clickMediaGutter(editor.view, row)
        }
        mousePress = undefined
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const link = linkAt(event.target)
      if (!link?.matches(mediaLinkSelector) ||
        !followClickedLink(editor.view, link, event, !!mousePress?.dragged)) return
      mousePress = undefined
      event.stopPropagation()
    }, listen)
    editor.view.dom.addEventListener('dragstart', keepSelecting, listen)
    editor.view.dom.addEventListener('mouseover', track, listen)
    editor.view.dom.addEventListener('mousemove', track, listen)
    editor.view.dom.addEventListener('mouseleave', clear, listen)
    window.addEventListener('keydown', syncCursor, listen)
    window.addEventListener('keyup', syncCursor, listen)
    window.addEventListener('blur', (event) => {
      if (event.target === window) scrollRoot.removeAttribute('data-follow-link')
    }, listen)
  }
  scrollRoot.addEventListener('mousedown', recordMousePress, true)
  scrollRoot.addEventListener('click', discardStaleClick, true)
  window.addEventListener('pointerdown', startSelectionTap, true)
  window.addEventListener('pointerup', finishSelectionTap, true)
  window.addEventListener('pointermove', moveSelectionTap, true)
  window.addEventListener('pointercancel', cancelPointerTap, true)
  document.addEventListener('mousemove', moveMousePress, true)
  document.addEventListener('mouseup', endMousePress, true)
  window.addEventListener('blur', resetMousePress)

  let documentContext = opts.imageContext?.()
  const restoreState = (state: EditorState) => {
    resetMousePress()
    const context = opts.imageContext?.()
    if (context !== documentContext) {
      documentContext = context
      // Relative assets and interactive chart state belong to the document that mounted them.
      const view = editor.view
      view.setProps({ state, nodeViews: { ...view.props.nodeViews, ...nodeViews() } })
    } else editor.view.updateState(state)
  }
  const owner = opts.scrollRoot.ownerDocument
  const colorScheme = owner.defaultView?.matchMedia('(prefers-color-scheme: dark)')
  colorScheme?.addEventListener('change', presentation.refreshChartTheme)
  const chartTheme = new MutationObserver(presentation.refreshChartTheme)
  chartTheme.observe(owner.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  const load = (doc: Node) => {
    restoreState(EditorState.create({ doc, plugins: editor.state.plugins }))
    opts.scrollRoot.scrollTop = 0
  }
  const decodeNode = (block: JSONContent): Node => {
    const { schema } = editor
    const marks = (block.marks ?? []).reduce(
      (set, mark) => schema.markFromJSON(mark).addToSet(set), Mark.none,
    )
    if (block.type === 'text') return schema.text(block.text!, marks)
    return schema.node(block.type!, block.attrs, block.content?.map(decodeNode), marks)
  }
  const decodeBlocks = (blocks: JSONContent[], grouped: boolean) => {
    const nodes = blocks.map(decodeNode)
    if (!grouped) return nodes
    const groups: Node[] = []
    for (let index = 0; index < nodes.length; index += BLOCKS_PER_GROUP) {
      groups.push(editor.schema.nodes.viewportGroup.createChecked(null, nodes.slice(index, index + BLOCKS_PER_GROUP)))
    }
    return groups
  }

  return {
    editor,
    viewportMetrics,
    loadMarkdown(text) {
      load(parseMarkdown(text, editor.schema))
    },
    loadBlocks(blocks, groupBlocks = false, attrs) {
      load(editor.schema.topNodeType.createChecked(attrs ?? null, decodeBlocks(blocks, groupBlocks)))
    },
    appendBlocks(blocks) {
      const { state } = editor
      const grouped = state.doc.lastChild?.type.name === 'viewportGroup'
      const insert = state.tr.insert(state.doc.content.size, Fragment.fromArray(decodeBlocks(blocks, grouped)))
      editor.view.updateState(state.apply(insert.setMeta('addToHistory', false)))
    },
    resetDocument(doc) {
      load(doc)
    },
    restoreState,
    refreshImages() {
      if (opts.imageContext?.() !== documentContext) restoreState(editor.state)
      for (const refresh of localImages) refresh()
    },
    toMarkdown: () => serializeMarkdown(documentWithoutEmptyContinuation(editor.state)),
    watchImage,
    watchThumbnail,
    destroy() {
      linkEvents.abort()
      scrollRoot.removeAttribute('data-follow-link')
      scrollRoot.removeEventListener('mousedown', recordMousePress, true)
      scrollRoot.removeEventListener('click', discardStaleClick, true)
      window.removeEventListener('pointerdown', startSelectionTap, true)
      window.removeEventListener('pointerup', finishSelectionTap, true)
      window.removeEventListener('pointermove', moveSelectionTap, true)
      window.removeEventListener('pointercancel', cancelPointerTap, true)
      document.removeEventListener('mousemove', moveMousePress, true)
      document.removeEventListener('mouseup', endMousePress, true)
      window.removeEventListener('blur', resetMousePress)
      observer?.disconnect()
      observer = null
      chartTheme.disconnect()
      colorScheme?.removeEventListener('change', presentation.refreshChartTheme)
      editor.destroy()
      presentation.clearPreviews()
      imageCache?.clear()
      thumbnailCache?.clear()
      highlight?.destroy()
    },
  }
}
