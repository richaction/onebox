import { createSignal } from 'solid-js'
import { reachesDragThreshold } from '../core/buttonClickTolerance'

/**
 * The boundary between the document and a right-hand panel. Dragging it moves the boundary:
 * the document takes or gives the width and the window keeps its size. `onResizeBy` gets how far
 * the panel has widened since the drag started.
 */
export default function PanelDivider(props: {
  label: string
  controls?: string
  onResizing: (resizing: boolean) => void
  onResizeBy: (delta: number) => void
}) {
  const [dragging, setDragging] = createSignal(false)
  let drag: { id: number; x: number; moved: boolean } | undefined
  const stop = (handle: HTMLElement) => {
    if (!drag) return
    if (handle.hasPointerCapture(drag.id)) handle.releasePointerCapture(drag.id)
    drag = undefined
    setDragging(false)
    props.onResizing(false)
  }
  const step = (delta: number) => {
    props.onResizing(true)
    props.onResizeBy(delta)
    props.onResizing(false)
  }

  return <div class={['sidebar-resize-handle', 'panel-divider', { 'panel-divider-dragging': dragging() }]}
    role="separator" aria-orientation="vertical" aria-label={props.label} aria-controls={props.controls}
    tabindex={0} data-pointer-drag-handle
    onPointerDown={(event) => {
      if (event.button !== 0 || drag) return
      event.preventDefault()
      drag = { id: event.pointerId, x: event.clientX, moved: false }
      // The pointer soon crosses into the panel's native web view; capture keeps the drag here.
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
      props.onResizing(true)
    }}
    onPointerMove={(event) => {
      if (drag?.id !== event.pointerId) return
      if (!(event.buttons & 1)) return stop(event.currentTarget)
      const delta = drag.x - event.clientX
      if (!drag.moved && !reachesDragThreshold(delta, 0, event.pointerType)) return
      drag.moved = true
      props.onResizeBy(delta)
    }}
    onPointerUp={(event) => stop(event.currentTarget)}
    onPointerCancel={(event) => stop(event.currentTarget)}
    onLostPointerCapture={(event) => stop(event.currentTarget)}
    onKeyDown={(event) => {
      const delta = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : undefined
      if (delta === undefined) return
      event.preventDefault()
      step(delta)
    }} />
}
