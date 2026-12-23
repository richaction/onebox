import { closeHistory } from '@tiptap/pm/history'
import { GapCursor } from '@tiptap/pm/gapcursor'
import type { Node, ResolvedPos } from '@tiptap/pm/model'
import { Plugin, PluginKey, NodeSelection, Selection, TextSelection, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { mediaTargetAt } from './attachmentLinks'
import { withEditorScrollPreserved } from './editorScroll'
import { richLanguage } from './richBlock'
import { markedVideo } from './video'

export function isDisplayMath(node: import('@tiptap/pm/model').Node) {
  return node.type.name === 'paragraph' && node.childCount === 1
    && node.firstChild?.type.name === 'math' && node.firstChild.attrs.display
}

const emptyContinuation = new PluginKey<number | null>('onebox-empty-continuation')

function isStandaloneMedia(node: Node | null) {
  return node?.type.name === 'paragraph' && node.childCount === 1 &&
    (node.firstChild?.type.name === 'image' || !!markedVideo(node))
}

export function releaseDocumentFocus(editor: HTMLElement) {
  const document = editor.ownerDocument
  const focused = document.activeElement
  if (focused instanceof HTMLElement && editor.contains(focused)) focused.blur()
  // WebKit can retain a native range after the editor loses focus.
  const selection = document.getSelection()
  if (selection && (editor.contains(selection.anchorNode) || editor.contains(selection.focusNode))) {
    selection.removeAllRanges()
  }
}

export function mediaGutterAt(view: EditorView, event: MouseEvent) {
  const target = event.target
  if (view.composing || event.defaultPrevented || event.button !== 0 ||
    event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || !(target instanceof HTMLElement)) return
  const selector = 'p[data-standalone-image], .document-video'
  let row = target.closest<HTMLElement>(selector)
  if (row) {
    if (target !== row && !(target.parentElement === row && target.matches('a[href]'))) return
  } else {
    // The page padding can be the only blank area beside a full-width video.
    const page = view.dom
    if (target !== page && target !== page.parentElement && target !== page.closest('.editor-scroll') &&
      !(page.contains(target) && target.matches('.onebox-block, .viewport-group'))) return
    const bounds = page.getBoundingClientRect()
    const middle = bounds.left + bounds.width / 2
    if (event.clientX <= middle) return
    row = page.ownerDocument.elementFromPoint(middle, event.clientY)?.closest<HTMLElement>(selector) ?? null
    // Beside videos that share a line, the caret belongs after the last one.
    let item = row?.closest('.video-row-item')
    while (item && !item.classList.contains('video-row-end') && item.nextElementSibling?.classList.contains('video-row-item')) item = item.nextElementSibling
    if (item) row = item.matches(selector) ? item as HTMLElement : item.querySelector<HTMLElement>(selector)
  }
  if (!row || !view.dom.contains(row)) return
  const surface = row.querySelector(':scope > .editor-image, :scope > a > .editor-image, :scope > .video-card')
  if (!surface) return
  const bounds = surface.getBoundingClientRect()
  if (bounds.height > 0 && event.clientX >= bounds.right && event.clientY >= bounds.top && event.clientY < bounds.bottom) return row
}

export function clickMediaGutter(view: EditorView, row: HTMLElement) {
  if (!view.editable) {
    releaseDocumentFocus(view.dom)
    return
  }
  const media = mediaTargetAt(row.querySelector('.editor-image, .video-card'))
  if (media?.pos === undefined) return
  const { doc } = view.state
  const node = doc.nodeAt(media.pos)
  if (!node) return
  const end = doc.resolve(media.pos + node.nodeSize)
  const caret = media.kind === 'video' ? new GapCursor(end) : TextSelection.create(doc, end.pos)
  withEditorScrollPreserved(view.dom, () => {
    view.dispatch(view.state.tr.setSelection(caret))
    view.focus()
  })
}

export function enterAfterMedia(view: EditorView) {
  const { selection, schema } = view.state
  const { $from } = selection
  if (!view.editable || view.composing) return false
  let boundary: ResolvedPos
  if (isMediaGap(view.state)) boundary = $from
  else if (selection instanceof NodeSelection && markedVideo(selection.node)) boundary = selection.$to
  else if (isStandaloneMedia($from.parent) && (selection instanceof NodeSelection && selection.node.type === schema.nodes.image ||
    selection instanceof TextSelection && selection.empty && $from.parentOffset === $from.parent.content.size)) {
    boundary = $from.doc.resolve($from.after())
  } else return false
  const empty = paragraphAfter(boundary, node => node?.type === schema.nodes.paragraph && !node.content.size)
  const tr = view.state.tr
  if (empty === undefined) {
    if (!boundary.parent.canReplaceWith(boundary.index(), boundary.index(), schema.nodes.paragraph)) return false
    closeHistory(tr).insert(boundary.pos, schema.nodes.paragraph.create())
  }
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, empty ?? boundary.pos + 1)).scrollIntoView())
  return true
}

export function deleteDivider(view: EditorView, backwards: boolean) {
  const { selection, schema, doc } = view.state
  let pos = selection.from
  if (selection instanceof TextSelection && selection.$cursor) {
    const caret = selection.$cursor
    if (backwards ? caret.parentOffset !== 0 : caret.parentOffset !== caret.parent.content.size) return false
    pos = backwards ? caret.before() - 1 : caret.after()
  } else if (!(selection instanceof NodeSelection)) return false
  if (pos < 0 || doc.nodeAt(pos)?.type !== schema.nodes.horizontalRule) return false
  withEditorScrollPreserved(view.dom, () => view.dispatch(closeHistory(view.state.tr.delete(pos, pos + 1))))
  return true
}

function paragraphAfter(after: ResolvedPos, accepts: (node: Node | null) => boolean) {
  if (accepts(after.nodeAfter)) return after.pos + 1
  if (!after.nodeAfter && after.parent.type.name === 'viewportGroup') {
    const boundary = after.after()
    const next = after.doc.resolve(boundary).nodeAfter
    if (accepts(next)) return boundary + 1
    if (next?.type.name === 'viewportGroup' && accepts(next.firstChild)) return boundary + 2
  }
}

/** Removes media that may have moved meanwhile, found by the node itself. */
export function removeMediaNode(view: EditorView, node: Node) {
  let at: number | undefined
  view.state.doc.descendants((child, pos) => {
    if (child === node) at = pos
    return at === undefined
  })
  return at !== undefined && removeMediaReference(view, at)
}

export function removeMediaReference(view: EditorView, pos: number) {
  if (!view.editable || view.composing) return false
  const { doc } = view.state
  const $pos = doc.resolve(pos)
  const media = $pos.nodeAfter
  if (!media) return false
  const image = media.type.name === 'image'
  const video = !!markedVideo(media)
  const chart = media.type.name === 'codeBlock' && richLanguage(media.attrs.language ?? '')
  if (!image && !video && !chart) return false

  let from = pos
  let to = pos + media.nodeSize
  if (image && $pos.parent.type.name === 'paragraph' && $pos.parent.childCount === 1) {
    const $paragraph = doc.resolve($pos.before())
    if ($paragraph.parent.canReplace($paragraph.index(), $paragraph.index() + 1)) {
      from = $paragraph.pos
      to = $pos.after()
    }
  } else if (video && !$pos.parent.canReplace($pos.index(), $pos.index() + 1)) {
    // Keep an empty paragraph when it is required by the enclosing block.
    from++
    to--
  }
  view.dispatch(closeHistory(view.state.tr.delete(from, to)))
  return true
}

export function isMediaGap(state: EditorState) {
  return state.selection instanceof GapCursor && isStandaloneMedia(state.selection.$from.nodeBefore)
}

function removeEmptyContinuation(state: EditorState) {
  const pos = emptyContinuation.getState(state)
  if (pos == null) return
  const paragraph = state.doc.nodeAt(pos)!
  return state.tr.delete(pos, pos + paragraph.nodeSize)
    .setMeta(emptyContinuation, null).setMeta('addToHistory', false).setMeta('preventUpdate', true)
}

export function closeEmptyContinuation(view: EditorView, at?: number) {
  if (at !== undefined && emptyContinuation.getState(view.state) !== at) return
  const cleanup = removeEmptyContinuation(view.state)
  if (cleanup) view.dispatch(cleanup)
}

export function documentWithoutEmptyContinuation(state: EditorState) {
  return removeEmptyContinuation(state)?.doc ?? state.doc
}

function openContinuation(view: EditorView, boundary: number) {
  const { tr, schema } = view.state
  const cleanup = removeEmptyContinuation(view.state)
  if (cleanup) for (const step of cleanup.steps) tr.step(step)
  const insert = tr.mapping.map(boundary)
  closeHistory(tr).insert(insert, schema.nodes.paragraph.create())
    .setMeta(emptyContinuation, insert).setMeta('addToHistory', false).setMeta('preventUpdate', true)
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, insert + 1)).scrollIntoView())
}

export function openMediaGap(view: EditorView) {
  if (!view.editable || !isMediaGap(view.state)) return false
  const { $from } = view.state.selection
  if (!$from.parent.canReplaceWith($from.index(), $from.index(), view.state.schema.nodes.paragraph)) return false
  openContinuation(view, $from.pos)
  return true
}

export function emptyContinuationPlugin() {
  return new Plugin<number | null>({
    key: emptyContinuation,
    state: {
      init: () => null,
      apply(tr, previous) {
        const opened = tr.getMeta(emptyContinuation) as number | null | undefined
        if (opened !== undefined) return opened
        if (previous === null || !tr.docChanged) return previous
        const mapped = tr.mapping.mapResult(previous)
        const paragraph = mapped.deleted ? null : tr.doc.nodeAt(mapped.pos)
        return paragraph?.type === tr.doc.type.schema.nodes.paragraph && !paragraph.content.size
          ? mapped.pos : null
      },
    },
    appendTransaction(_transactions, _oldState, state) {
      const pos = emptyContinuation.getState(state)
      const { from, to } = state.selection
      if (pos != null && (from !== pos + 1 || to !== pos + 1)) return removeEmptyContinuation(state)
    },
    props: {
      decorations({ selection, doc }) {
        if (selection instanceof GapCursor) {
          const previous = selection.$from.nodeBefore
          if (!previous || !markedVideo(previous)) return null
          return DecorationSet.create(doc, [Decoration.node(selection.from - previous.nodeSize, selection.from, { class: 'video-end-caret' })])
        }
        if (!(selection instanceof TextSelection) || !selection.$cursor) return null
        const { nodeBefore, parent, pos } = selection.$cursor
        if (parent.childCount !== 1 || nodeBefore?.type.name !== 'image') return null
        return DecorationSet.create(doc, [Decoration.node(pos - nodeBefore.nodeSize, pos, { class: 'image-end-caret' })])
      },
      handleDOMEvents: {
        blur(view) {
          // Let the click reach its target before closing the line changes the layout.
          if (emptyContinuation.getState(view.state) != null) queueMicrotask(() => {
            const focus = view.dom.ownerDocument.activeElement
            // Asking the AI sidebar for something keeps the line it is meant for.
            if (!view.isDestroyed && !view.hasFocus() && !view.composing && !focus?.closest('#onebox-ai-sidebar')) {
              closeEmptyContinuation(view)
            }
          })
          return false
        },
      },
    },
  })
}

export function continueAfterBlock(view: EditorView, pos: number) {
  const { doc, schema } = view.state
  const block = doc.nodeAt(pos)
  if (!block || view.composing) return false
  if (!markedVideo(block) && (!view.editable ||
    (block.type.name !== 'codeBlock' && block.type.name !== 'horizontalRule' && !isDisplayMath(block)))) return false

  const end = pos + block.nodeSize
  const after = doc.resolve(end)
  const paragraph = schema.nodes.paragraph
  const isTextParagraph = (next: typeof after.nodeAfter) => next?.type === paragraph && !isDisplayMath(next) && !markedVideo(next)
  const caret = paragraphAfter(after, isTextParagraph)
  if (caret === undefined) {
    if (!after.parent.canReplaceWith(after.index(), after.index(), paragraph)) return false
    openContinuation(view, end)
  } else view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, caret)).scrollIntoView())
  view.focus()
  return true
}

function headingEndInWhitespace(view: EditorView, event: MouseEvent) {
  const heading = (event.target as Element | null)?.closest?.('h1, h2, h3, h4, h5, h6')
  if (!heading || !view.dom.contains(heading)) return
  const end = view.posAtDOM(heading, heading.childNodes.length)
  const caret = view.coordsAtPos(end, -1)
  const rtl = getComputedStyle(heading).direction === 'rtl'
  if (caret.top <= event.clientY && event.clientY <= caret.bottom &&
    (rtl ? event.clientX < caret.left : event.clientX > caret.right)) return end
}

export function isGutterPress(view: EditorView, event: MouseEvent, scrollRoot: HTMLElement) {
  if (!view.editable || view.composing || event.defaultPrevented || event.button !== 0 ||
    event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
  const target = event.target
  return target instanceof HTMLElement &&
    (target === scrollRoot || target === view.dom.parentElement || target === view.dom ||
      target.matches('.onebox-block, .viewport-group') || headingEndInWhitespace(view, event) !== undefined)
}

export function placeCaretInGutter(view: EditorView, event: MouseEvent, scrollRoot: HTMLElement) {
  if (!isGutterPress(view, event, scrollRoot)) return false
  const bounds = view.dom.getBoundingClientRect()
  const { doc } = view.state
  const headingEnd = headingEndInWhitespace(view, event)
  if (headingEnd !== undefined) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, headingEnd)))
  } else if (event.clientY >= bounds.bottom) {
    const grouped = doc.lastChild?.type.name === 'viewportGroup'
    const last = grouped ? doc.lastChild?.lastChild : doc.lastChild
    const continued = last && continueAfterBlock(view, doc.content.size - last.nodeSize - (grouped ? 1 : 0))
    if (!continued) {
      const caret = Selection.atEnd(doc)
      if (!(caret instanceof TextSelection) || markedVideo(caret.$head.parent)) return false
      view.dispatch(view.state.tr.setSelection(caret))
    }
  } else {
    const caret = caretAtEditorPoint(view, event.clientX, event.clientY)
    if (!(caret instanceof TextSelection) || markedVideo(caret.$head.parent)) return false
    view.dispatch(view.state.tr.setSelection(caret))
  }
  event.preventDefault()
  view.focus()
  return true
}

export function caretAtEditorPoint(view: EditorView, x: number, y: number) {
  const bounds = view.dom.getBoundingClientRect()
  if (bounds.height > 0) {
    if (y < bounds.top) return Selection.atStart(view.state.doc)
    if (y >= bounds.bottom) return Selection.atEnd(view.state.doc)
  }
  // Sample inside the block when the tap lands in the page padding.
  const left = bounds.width <= 2 ? x : x < bounds.left ? bounds.left + bounds.width / 2
    : Math.max(bounds.left + 1, Math.min(x, bounds.right - 1))
  const taskCaret = taskCaretAtPoint(view, left, y)
  if (taskCaret) return taskCaret
  const point = view.posAtCoords({ left, top: y })
  return point ? nearestCaret(view, point.pos, y) : undefined
}

export function taskCaretAtPoint(view: EditorView, x: number, y: number) {
  const document = view.dom.ownerDocument
  const hit = document.elementFromPoint(x, y)
  const task = hit?.closest('li[data-checked]')
  if (!task || !view.dom.contains(task)) return
  const content = task.querySelector(':scope > div')
  const paragraph = hit === task || hit === content ? content?.querySelector(':scope > p') : hit?.closest('p')
  if (!paragraph || paragraph.parentElement !== content) return
  const end = view.posAtDOM(paragraph, paragraph.childNodes.length)
  const edge = view.coordsAtPos(end, -1)
  const rtl = getComputedStyle(paragraph).direction === 'rtl'
  if (y >= edge.top - 3 && y <= edge.bottom + 3 && (rtl ? x <= edge.right : x >= edge.left)) {
    return TextSelection.create(view.state.doc, end)
  }

  // WebKit can resolve a point in a list item's padding to a block boundary.
  // Hit-test on the nearest painted text fragment while keeping the click's x.
  const range = document.createRange()
  range.selectNodeContents(paragraph)
  let closest: DOMRect | undefined
  let verticalDistance = Infinity
  let horizontalDistance = Infinity
  for (const rect of range.getClientRects()) {
    if (!rect.width || !rect.height) continue
    const dy = Math.max(rect.top - y, y - rect.bottom, 0)
    const dx = Math.max(rect.left - x, x - rect.right, 0)
    if (dy < verticalDistance || (dy === verticalDistance && dx < horizontalDistance)) {
      closest = rect
      verticalDistance = dy
      horizontalDistance = dx
    }
  }
  if (!closest) return
  const left = Math.max(closest.left + 0.1, Math.min(x, closest.right - 0.1))
  const top = (closest.top + closest.bottom) / 2
  const caret = document.caretPositionFromPoint?.(left, top)
  const legacy = caret ? undefined : document.caretRangeFromPoint?.(left, top)
  const node = caret?.offsetNode ?? legacy?.startContainer
  const offset = caret?.offset ?? legacy?.startOffset
  if (node && offset !== undefined && paragraph.contains(node)) {
    const position = view.posAtDOM(node, offset)
    const resolved = view.state.doc.resolve(position)
    if (resolved.parent.inlineContent) return TextSelection.create(view.state.doc, position)
  }
}

export function nearestCaret(view: EditorView, position: number, y: number) {
  const pos = view.state.doc.resolve(position)
  if (!pos.parent.inlineContent) {
    const before = Selection.findFrom(pos, -1, true)
    const after = Selection.findFrom(pos, 1, true)
    if (before && after) {
      const distance = (candidate: Selection) => {
        const rect = view.coordsAtPos(candidate.head)
        return Math.max(rect.top - y, y - rect.bottom, 0)
      }
      return distance(before) <= distance(after) ? before : after
    }
  }
  return TextSelection.between(pos, pos)
}
