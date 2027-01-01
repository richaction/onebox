import { For, onSettled, Show } from 'solid-js'
import { trackMenuPress } from '../core/menuPress'

export interface ContextAction {
  label: string
  run: () => void
  separator?: boolean
  checked?: boolean
  detail?: string
}

export default function ContextMenu(props: {
  at: { x: number; y: number; toggle?: HTMLElement }
  actions: ContextAction[]
  label: string
  class: string
  close: (restoreFocus: boolean) => void
}) {
  let menu!: HTMLDivElement
  const buttons = () => Array.from(menu.querySelectorAll('button'))
  onSettled(() => {
    menu.showPopover?.()
    const bounds = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(props.at.x, window.innerWidth - bounds.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(props.at.y, window.innerHeight - bounds.height - 8))}px`
    buttons()[0]?.focus({ preventScroll: true })
    const pointer = trackMenuPress(menu.ownerDocument, () => props.close(false))
    const outside = (event: PointerEvent) => {
      const path = event.composedPath()
      const target = path.includes(menu) ? menu : props.at.toggle && path.includes(props.at.toggle) ? props.at.toggle : undefined
      pointer.start(event, target)
      if (!target) props.close(false)
    }
    const away = () => props.close(false)
    const resize = () => { if (!pointer.active(menu) && !pointer.active(props.at.toggle)) away() }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', resize)
    window.addEventListener('blur', away)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      pointer.destroy()
      window.removeEventListener('resize', resize)
      window.removeEventListener('blur', away)
    }
  })
  return (
    <div class={['onebox-context-menu', props.class]} ref={menu} popover="manual" role="menu"
      aria-label={props.label} data-activate-on-release
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation() }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault()
          props.close(true)
          return
        }
        const items = buttons()
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? (current + 1) % items.length
          : event.key === 'ArrowUp' ? (current + items.length - 1) % items.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1
        if (next < 0) return
        event.preventDefault()
        items[next]?.focus()
      }}>
      <For each={props.actions}>{(action) => (
        <>
          <Show when={action.separator}><div class="context-menu-separator" role="separator" /></Show>
          <button type="button" role={action.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={action.checked === undefined ? undefined : action.checked ? 'true' : 'false'} tabindex={-1}
            onClick={() => { props.close(true); action.run() }}>
            {action.label}
            <Show when={action.detail}><small>{action.detail}</small></Show>
          </button>
        </>
      )}</For>
    </div>
  )
}
