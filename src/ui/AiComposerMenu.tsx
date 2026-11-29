import { createEffect, createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { position } from '@ui-sdk/core'

export type ComposerMenu = 'quote' | 'usage' | 'model'

export default function AiComposerMenu(props: {
  kind: ComposerMenu
  label: string
  open: boolean
  onToggle: () => void
  onDismiss: () => void
  trigger: JSX.Element
  children: JSX.Element
}) {
  const popupId = createUniqueId()
  let trigger!: HTMLButtonElement
  let popup!: HTMLDivElement

  createEffect(() => props.open, (open) => {
    if (open) return position(trigger, popup, {
      side: 'top', align: props.kind === 'quote' ? 'start' : 'end', sideOffset: 6,
    })
  })

  return (
    <div class={`ai-composer-menu ai-${props.kind}-menu`} data-ai-composer-menu={props.kind}
      onKeyDown={(event) => {
        if (event.key !== 'Tab' || !props.open) return
        const menu = event.currentTarget
        requestAnimationFrame(() => {
          if (menu.isConnected && !menu.contains(document.activeElement)) props.onDismiss()
        })
      }}>
      <button ref={trigger} class={`ai-composer-trigger ai-${props.kind}-trigger`} type="button"
        aria-label={props.label} title={props.kind === 'quote' ? props.label : undefined}
        aria-expanded={props.open ? 'true' : 'false'} aria-controls={popupId}
        onClick={() => {
          if (!props.open) trigger.focus({ preventScroll: true })
          props.onToggle()
        }}>
        {props.trigger}
      </button>
      <Show when={props.open}>
        <div ref={popup} id={popupId} class={`onebox-popup ai-composer-popup ai-${props.kind}-popup`}>
          {props.children}
        </div>
      </Show>
    </div>
  )
}
