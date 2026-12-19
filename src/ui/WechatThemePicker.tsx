import { t } from '../i18n'
import { createEffect, createSignal, createUniqueId, Show } from 'solid-js'
import { wechatThemes, type WechatTheme } from '../export/wechat'

function Specimen(props: { theme: WechatTheme }) {
  return <span class="theme-specimen" data-preset={props.theme.id} aria-hidden="true"
    style={{ '--ink': props.theme.accent, '--paper': props.theme.paper }}>
    <i /><i /><i /><i />
  </span>
}

export default function WechatThemePicker(props: { theme: WechatTheme; choose: (theme: WechatTheme) => void }) {
  const [open, setOpen] = createSignal(false)
  const id = createUniqueId()
  let root!: HTMLDivElement
  let trigger!: HTMLButtonElement
  function dismiss() {
    trigger.focus({ preventScroll: true })
    setOpen(false)
  }
  createEffect(open, shown => {
    if (!shown) return
    queueMicrotask(() => root.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus())
    const outside = (e: PointerEvent) => { if (!e.composedPath().includes(root)) setOpen(false) }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  })
  function move(e: KeyboardEvent) {
    const options = [...root.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    const index = options.indexOf(document.activeElement as HTMLButtonElement)
    const shifts: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 2, ArrowUp: -2 }
    let target: number
    if (e.key === 'Home') target = 0
    else if (e.key === 'End') target = options.length - 1
    else if (Object.hasOwn(shifts, e.key)) target = (index + shifts[e.key] + options.length) % options.length
    else return
    e.preventDefault()
    options[target]?.focus()
  }
  return <div class="wechat-theme-picker" ref={root} onFocusOut={e => {
    if (!root.contains(e.relatedTarget as Node | null)) setOpen(false)
  }} onKeyDown={e => {
    if (open() && e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); dismiss() }
  }}>
    <button class="theme-picker-trigger" type="button" ref={trigger} aria-label={t('Theme, ') + props.theme.name}
      aria-haspopup="listbox" aria-controls={id} aria-expanded={open() ? 'true' : 'false'}
      onClick={() => setOpen(v => !v)} onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) }
      }}>
      <Specimen theme={props.theme} /><b>{props.theme.name}</b><i class="theme-chevron" aria-hidden="true" />
    </button>
    <Show when={open()}>
      <div class="theme-picker-menu" id={id} role="listbox" aria-label={t('Theme')} onKeyDown={move}>
        {wechatThemes.map(item => <button type="button" role="option" tabindex={-1}
          aria-selected={props.theme.id === item.id ? 'true' : 'false'}
          title={item.description} onClick={() => { props.choose(item); dismiss() }}>
          <Specimen theme={item} /><span>{item.name}</span>
          <i class="theme-picked" aria-hidden="true" />
        </button>)}
      </div>
    </Show>
  </div>
}
