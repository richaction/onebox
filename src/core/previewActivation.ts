import { NodeSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isClickFromRelease, isReorderedPointerRelease, reachesDragThreshold } from './buttonClickTolerance'

const doubleClickWindow = 500
const previews = new WeakMap<HTMLElement, () => void>()

export function selectPreviewObject(view: EditorView, getPos: () => number | undefined) {
  const pos = getPos()
  if (view.isDestroyed || pos === undefined) return false
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || !NodeSelection.isSelectable(node)) return false
  const selection = NodeSelection.create(state.doc, pos)
  if (!selection.eq(state.selection)) view.dispatch(state.tr.setSelection(selection))
  if (!view.hasFocus()) view.focus()
  return true
}

export function bindPreviewActivation(surface: HTMLElement, actions: {
  view: () => EditorView
  getPos: () => number | undefined
  select: () => void
  preview: () => void
  edit?: () => void
}, keyboardTarget = surface) {
  const primary = (event: MouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
  const isSelected = () => {
    const view = actions.view()
    const { selection } = view.state
    return !view.isDestroyed && selection instanceof NodeSelection && selection.from === actions.getPos()
  }
  let pendingPreview: ReturnType<typeof setTimeout> | undefined
  const cancelPreview = () => clearTimeout(pendingPreview)
  const preview = () => {
    cancelPreview()
    actions.preview()
  }
  const doubleClick = () => {
    cancelPreview()
    if (actions.edit && actions.view().editable) actions.edit()
    else preview()
  }
  const click = (count: number) => {
    if (actions.view().composing) return
    if (count === 2) doubleClick()
    else if (!isSelected() || count === 0) actions.select()
    else if (!actions.edit || !actions.view().editable) preview()
    else {
      // A selected object's next click can still be the start of a double-click to edit.
      cancelPreview()
      pendingPreview = setTimeout(() => {
        if (surface.isConnected && isSelected() && actions.view().hasFocus()) preview()
      }, doubleClickWindow)
    }
  }
  surface.dataset.objectPreviewSurface = ''
  previews.set(surface, preview)
  // A click on a focusable formula or chart should keep the editing selection active.
  surface.onmousedown = (event) => { if (primary(event) && !actions.view().composing) event.preventDefault() }

  let press: PointerEvent | undefined
  let handledRelease: PointerEvent | undefined
  let earlyRelease: { event: PointerEvent; received: number } | undefined
  const finishTap = (down: PointerEvent, up: PointerEvent) => {
    if (down.pointerId !== up.pointerId || up.timeStamp < down.timeStamp) return
    handledRelease = up
    if (up.defaultPrevented ||
      reachesDragThreshold(up.clientX - down.clientX, up.clientY - down.clientY, down.pointerType)) return
    click(down.detail || 1)
  }
  // WKWebView can emit a release before the matching press and skip the click.
  surface.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || !primary(event)) return
    handledRelease = undefined
    if (event.detail === 2) cancelPreview()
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
    if (handledRelease && (isClickFromRelease(event, handledRelease) || (event.isTrusted && event.detail > 0 &&
      event.clientX === handledRelease.clientX && event.clientY === handledRelease.clientY &&
      event.timeStamp >= handledRelease.timeStamp && event.timeStamp - handledRelease.timeStamp < 100))) return
    click(event.detail)
  }
  surface.ondblclick = (event) => {
    if (event.defaultPrevented || !primary(event) || actions.view().composing) return
    event.preventDefault()
    doubleClick()
  }
  keyboardTarget.onkeydown = (event) => {
    if (event.isComposing || event.target !== keyboardTarget || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (event.key === ' ') preview()
    else if (event.shiftKey) doubleClick()
    else actions.select()
  }
  return () => {
    cancelPreview()
    previews.delete(surface)
  }
}

export function previewSelectedObject(view: EditorView, event: KeyboardEvent) {
  const { selection } = view.state
  if (view.composing || event.isComposing || event.key !== ' ' || event.altKey || event.ctrlKey ||
    event.metaKey || event.shiftKey || !(selection instanceof NodeSelection) ||
    !['math', 'image', 'codeBlock'].includes(selection.node.type.name)) return false
  const dom = view.nodeDOM(selection.from)
  const surface = dom instanceof HTMLElement && dom.querySelector<HTMLElement>('[data-object-preview-surface]')
  const preview = surface && previews.get(surface)
  if (!preview) return false
  preview()
  return true
}
