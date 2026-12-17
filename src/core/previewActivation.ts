import { NodeSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isClickFromRelease, isReorderedPointerRelease, reachesDragThreshold } from './buttonClickTolerance'

const previews = new WeakMap<HTMLElement, () => void>()
export function selectPreviewObject(view: EditorView, getPos: () => number | undefined) {
  const pos = getPos()
  if (view.isDestroyed || pos === undefined) return false
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || !NodeSelection.isSelectable(node)) return false
  const selection = NodeSelection.create(state.doc, pos)
  const scroller = view.dom.closest('.editor-scroll')
  const scrollTop = scroller?.scrollTop
  const scrollLeft = scroller?.scrollLeft
  const changed = !selection.eq(state.selection)
  const before = scroller && changed ? view.nodeDOM(pos) : null
  const top = before instanceof HTMLElement && before.isConnected ? before.getBoundingClientRect().top : undefined
  if (changed) view.dispatch(state.tr.setSelection(selection))
  if (!view.hasFocus()) view.focus()
  // WebKit can scroll to its native selection when a preview becomes selected.
  if (scroller && scrollTop !== undefined && scrollLeft !== undefined) {
    if (scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop
    if (scroller.scrollLeft !== scrollLeft) scroller.scrollLeft = scrollLeft
    // Virtualizing the previous selection can change the height of blocks above this object.
    const after = top === undefined ? null : view.nodeDOM(pos)
    if (after instanceof HTMLElement && after.isConnected && top !== undefined) {
      const shift = after.getBoundingClientRect().top - top
      if (Math.abs(shift) >= 1) scroller.scrollTop += shift
    }
  }
  return true
}

export function bindPreviewActivation(surface: HTMLElement, actions: {
  view: () => EditorView
  getPos: () => number | undefined
  select: () => void
  preview?: () => void
  previewOnFirstClick?: boolean
  edit?: () => void
  acceptsTap?: (event: MouseEvent) => boolean
}, keyboardTarget = surface) {
  const primary = (event: MouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey &&
    !event.shiftKey && !event.altKey && (actions.acceptsTap?.(event) ?? true)
  const isSelected = () => {
    const view = actions.view()
    const { selection } = view.state
    return !view.isDestroyed && (!view.editable || view.hasFocus()) &&
      selection instanceof NodeSelection && selection.from === actions.getPos()
  }
  const editOrPreview = () => {
    if (actions.edit && actions.view().editable) actions.edit()
    else actions.preview?.()
  }
  const click = (count: number) => {
    if (actions.view().composing) return
    if (!actions.preview || count === 0) return actions.select()
    if (!isSelected()) {
      actions.select()
      if (!actions.previewOnFirstClick) return
    }
    actions.preview()
  }
  surface.dataset.objectPreviewSurface = ''
  if (actions.preview) previews.set(surface, actions.preview)
  // A click on a focusable formula or chart should keep the editing selection active.
  surface.onmousedown = (event) => { if (primary(event) && !actions.view().composing) event.preventDefault() }

  let press: PointerEvent | undefined
  let handledRelease: PointerEvent | undefined
  let lastNativeClick: MouseEvent | undefined
  let earlyRelease: { event: PointerEvent; received: number } | undefined
  const finishTap = (down: PointerEvent, up: PointerEvent) => {
    if (down.pointerId !== up.pointerId || up.timeStamp < down.timeStamp) return
    handledRelease = up
    if (up.defaultPrevented || (lastNativeClick && isClickFromRelease(lastNativeClick, up)) ||
      reachesDragThreshold(up.clientX - down.clientX, up.clientY - down.clientY, down.pointerType)) return
    click(down.detail || 1)
  }
  // WKWebView can emit a release before the matching press and skip the click.
  surface.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || !primary(event)) return
    const release = earlyRelease
    earlyRelease = undefined
    press = undefined
    if (release && isReorderedPointerRelease(event, release.event, performance.now() - release.received)) {
      event.preventDefault()
      finishTap(event, release.event)
    } else press = event
  }, true)
  surface.addEventListener('pointerup', (event) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || !primary(event)) return
    const down = press
    press = undefined
    if (down) finishTap(down, event)
    else earlyRelease = { event, received: performance.now() }
  }, true)
  surface.addEventListener('pointercancel', () => { press = undefined; earlyRelease = undefined })
  surface.onclick = (event) => {
    if (event.defaultPrevented || !primary(event)) return
    const newerRelease = earlyRelease && handledRelease && earlyRelease.event.timeStamp > handledRelease.timeStamp
    if (handledRelease && (isClickFromRelease(event, handledRelease) || (!newerRelease && !press && event.isTrusted && event.detail > 0 &&
      event.clientX === handledRelease.clientX && event.clientY === handledRelease.clientY &&
      event.timeStamp >= handledRelease.timeStamp && event.timeStamp - handledRelease.timeStamp < 100))) return
    lastNativeClick = event
    click(event.detail)
  }
  keyboardTarget.onkeydown = (event) => {
    if (event.isComposing || event.target !== keyboardTarget || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (event.key === 'Enter' && event.shiftKey) editOrPreview()
    else if (event.key === ' ' && actions.preview) actions.preview()
    else actions.select()
  }
  return () => {
    previews.delete(surface)
  }
}

export function previewSelectedObject(view: EditorView, event: KeyboardEvent) {
  const { selection } = view.state
  if (view.composing || event.isComposing || event.key !== ' ' || event.altKey || event.ctrlKey ||
    event.metaKey || event.shiftKey || !(selection instanceof NodeSelection) ||
    !['image', 'codeBlock'].includes(selection.node.type.name)) return false
  const dom = view.nodeDOM(selection.from)
  const surface = dom instanceof HTMLElement && dom.querySelector<HTMLElement>('[data-object-preview-surface]')
  const preview = surface && previews.get(surface)
  if (!preview) return false
  preview()
  return true
}
