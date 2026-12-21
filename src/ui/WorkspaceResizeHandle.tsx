import { t } from '../i18n'
import { createSignal, onSettled } from 'solid-js'
import { reachesDragThreshold } from '../core/buttonClickTolerance'

const minimum = 180
const maximum = 460
const sidebarSettings = {
  workspace: { key: 'onebox:workspace-width', initialWidth: 252, label: t('Resize sidebar'), controls: 'workspace-sidebar' },
  ai: { key: 'onebox:ai-sidebar-width', initialWidth: 306, label: t('Resize AI sidebar'), controls: 'onebox-ai-sidebar' },
}
type Sidebar = keyof typeof sidebarSettings

export function initialSidebarWidth(sidebar: Sidebar) {
  const settings = sidebarSettings[sidebar]
  try {
    const saved = Number(localStorage.getItem(settings.key))
    if (Number.isFinite(saved) && saved >= minimum && saved <= maximum) return saved
  } catch { /* Storage can be unavailable. */ }
  return settings.initialWidth
}

export default function WorkspaceResizeHandle(props: {
  sidebar: Sidebar
  width: number
  onWidth: (width: number) => void
  onResize: (resizing: boolean) => void
}) {
  const settings = sidebarSettings[props.sidebar]
  const direction = props.sidebar === 'ai' ? -1 : 1
  const limit = () => Math.max(minimum, Math.min(maximum, window.innerWidth - 360))
  const [available, setAvailable] = createSignal(limit())
  const current = () => Math.min(props.width, available())
  let handle!: HTMLDivElement
  let drag: { id: number; x: number; width: number; moved: boolean } | undefined

  const remember = (width: number) => {
    try { localStorage.setItem(settings.key, String(width)) } catch { /* Keep the session width. */ }
  }
  const change = (width: number) => {
    const next = Math.round(Math.max(minimum, Math.min(available(), width)))
    props.onWidth(next)
    return next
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
    change(drag.width + delta * direction)
  }
  const release = (event: PointerEvent) => {
    resizeFromPointer(event)
    finish(event)
  }

  onSettled(() => {
    const resize = () => setAvailable(limit())
    window.addEventListener('resize', resize)
    // A release or the next press can reach the window without hitting the handle.
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', finish, true)
    window.addEventListener('pointerdown', finish, true)
    window.addEventListener('blur', stopDragging)
    return () => {
      stopDragging()
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', finish, true)
      window.removeEventListener('pointerdown', finish, true)
      window.removeEventListener('blur', stopDragging)
    }
  })

  return (
    <div ref={handle} class={`sidebar-resize-handle ${props.sidebar}-resize-handle`} role="separator" aria-label={settings.label}
      aria-orientation="vertical" aria-controls={settings.controls} tabindex={0} data-pointer-drag-handle
      aria-valuemin={minimum} aria-valuemax={available()} aria-valuenow={current()}
      onPointerDown={(event) => {
        if (event.defaultPrevented || event.button !== 0 || drag) return
        event.preventDefault()
        drag = { id: event.pointerId, x: event.clientX, width: current(), moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
        props.onResize(true)
      }}
      onPointerMove={(event) => { if (event.buttons & 1) resizeFromPointer(event); else finish(event) }}
      onLostPointerCapture={finish}
      onKeyDown={(event) => {
        const width = event.key === 'ArrowLeft' ? current() - 16 * direction
          : event.key === 'ArrowRight' ? current() + 16 * direction
          : event.key === 'Home' ? minimum : event.key === 'End' ? available() : undefined
        if (width === undefined) return
        event.preventDefault()
        remember(change(width))
      }}
    />
  )
}
