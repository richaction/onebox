import { t } from '../i18n'
import { flush, onSettled } from 'solid-js'
import { reachesDragThreshold } from '../core/buttonClickTolerance'

export const narrowestWorkspace = 180
export const widestWorkspace = 460
const key = 'onebox:workspace-width'

export function initialWorkspaceWidth() {
  try {
    const saved = Number(localStorage.getItem(key))
    if (Number.isFinite(saved) && saved >= narrowestWorkspace && saved <= widestWorkspace) return saved
  } catch { /* Storage can be unavailable. */ }
  return 252
}

/** The right edge of the workspace. `onWidth` decides how much of the wanted width there is room for. */
export default function WorkspaceResizeHandle(props: {
  width: number
  onWidth: (width: number) => void
  onResize: (resizing: boolean) => void
}) {
  let handle!: HTMLDivElement
  let drag: { id: number; x: number; width: number; moved: boolean } | undefined

  const remember = (width: number) => {
    try { localStorage.setItem(key, String(width)) } catch { /* Keep the session width. */ }
  }
  const stopDragging = () => {
    if (!drag) return
    const { id } = drag
    drag = undefined
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
    props.onResize(false)
    remember(props.width)
  }
  const finish = (event: PointerEvent) => { if (drag?.id === event.pointerId) stopDragging() }
  const resizeFromPointer = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return
    const delta = event.clientX - drag.x
    if (!drag.moved && !reachesDragThreshold(delta, 0, event.pointerType)) return
    drag.moved = true
    props.onWidth(drag.width + delta)
  }
  const release = (event: PointerEvent) => {
    resizeFromPointer(event)
    finish(event)
  }

  onSettled(() => {
    // A release or the next press can reach the window without hitting the handle.
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', finish, true)
    window.addEventListener('pointerdown', finish, true)
    window.addEventListener('blur', stopDragging)
    return () => {
      stopDragging()
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', finish, true)
      window.removeEventListener('pointerdown', finish, true)
      window.removeEventListener('blur', stopDragging)
    }
  })

  return (
    <div ref={handle} class="sidebar-resize-handle workspace-resize-handle" role="separator" aria-label={t('Resize sidebar')}
      aria-orientation="vertical" aria-controls="workspace-sidebar" tabindex={0} data-pointer-drag-handle
      aria-valuemin={narrowestWorkspace} aria-valuemax={widestWorkspace} aria-valuenow={props.width}
      onPointerDown={(event) => {
        if (event.defaultPrevented || event.button !== 0 || drag) return
        event.preventDefault()
        drag = { id: event.pointerId, x: event.clientX, width: props.width, moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
        props.onResize(true)
      }}
      onPointerMove={(event) => { if (event.buttons & 1) resizeFromPointer(event); else finish(event) }}
      onLostPointerCapture={finish}
      onKeyDown={(event) => {
        const width = event.key === 'ArrowLeft' ? props.width - 16 : event.key === 'ArrowRight' ? props.width + 16
          : event.key === 'Home' ? narrowestWorkspace : event.key === 'End' ? widestWorkspace : undefined
        if (width === undefined) return
        event.preventDefault()
        props.onResize(true)
        props.onWidth(width)
        flush()
        props.onResize(false)
        remember(props.width)
      }}
    />
  )
}
