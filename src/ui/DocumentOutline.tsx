import { t } from '../i18n'
import type { EditorView } from '@tiptap/pm/view'
import { TextSelection } from '@tiptap/pm/state'
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onSettled, Show } from 'solid-js'
import type { OutlineHeading } from '../core/documentOutline'

export default function DocumentOutline(props: {
  headings: OutlineHeading[]
  view: EditorView
  scroller: HTMLElement
}) {
  const [open, setOpen] = createSignal(false)
  const [active, setActive] = createSignal(0)
  const id = createUniqueId()
  let trigger!: HTMLButtonElement
  let list!: HTMLDivElement
  let frame = 0

  function trackSection() {
    frame = 0
    const { scroller, headings, view } = props
    const top = scroller.getBoundingClientRect().top + 24
    let lo = 0
    let hi = headings.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const pos = headings[mid].pos
      // A virtualized heading may only have a mounted top-level placeholder.
      const resolved = view.state.doc.resolve(pos)
      const element = view.nodeDOM(pos) ?? view.nodeDOM(resolved.depth ? resolved.before(1) : pos)
      if (element instanceof Element && element.getBoundingClientRect().top <= top) lo = mid + 1
      else hi = mid
    }
    setActive(Math.max(0, lo - 1))
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(trackSection)
  }
  createEffect(() => props.headings, schedule)
  onSettled(() => {
    const { scroller, view } = props
    const resize = new ResizeObserver(schedule)
    resize.observe(scroller)
    resize.observe(view.dom)
    scroller.addEventListener('scroll', schedule, { passive: true })
    return () => {
      resize.disconnect()
      scroller.removeEventListener('scroll', schedule)
    }
  })
  onCleanup(() => cancelAnimationFrame(frame))

  const marks = createMemo(() => {
    const length = props.headings.length
    const count = Math.min(28, length)
    return Array.from({ length: count }, (_, i) => Math.round(i * (length - 1) / Math.max(1, count - 1)))
  })
  const currentMark = createMemo(() => marks().reduce((best, index) =>
    Math.abs(index - active()) < Math.abs(best - active()) ? index : best, 0))
  function show() {
    setOpen(true)
    requestAnimationFrame(() => {
      if (list?.isConnected) list.querySelector('[aria-current="location"]')?.scrollIntoView({ block: 'nearest' })
    })
  }
  function jump(heading: OutlineHeading) {
    const { view, scroller } = props
    if (view.state.doc.nodeAt(heading.pos)?.type.name !== 'heading') return
    // Placing the caret mounts the destination even when its group was virtualized.
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, heading.pos + 1)))
    view.focus()
    const target = view.nodeDOM(heading.pos)
    if (target instanceof Element) scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16
    setOpen(false)
    schedule()
  }

  return <nav class="document-outline" aria-label={t('Document outline')}
    onPointerEnter={event => { if (event.pointerType !== 'touch') show() }}
    onPointerLeave={event => { if (!event.currentTarget.contains(document.activeElement)) setOpen(false) }}
    onFocusOut={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false) }}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        trigger.focus()
        setOpen(false)
        event.preventDefault()
      }
      if (event.key === 'ArrowDown' && event.target === trigger) {
        show()
        requestAnimationFrame(() => list?.querySelector<HTMLButtonElement>('[aria-current="location"]')?.focus())
        event.preventDefault()
      }
    }}>
    <button class="outline-rail" ref={trigger} type="button" aria-label={t('Document outline')} aria-controls={id}
      aria-expanded={open() ? 'true' : 'false'} onFocus={show} onClick={show}>
      <For each={marks()}>{index =>
        <span aria-hidden="true" class={index === currentMark() ? 'current' : ''}
          style={{ '--level': props.headings[index]?.level ?? 1 }} />
      }</For>
    </button>
    <Show when={open()}>
      <div class="outline-list" ref={list} id={id}>
        <For each={props.headings}>{(heading, index) =>
          <button type="button" title={heading.title} style={{ '--level': heading.level }}
            aria-current={index() === active() ? 'location' : undefined} onClick={() => jump(heading)}>
            {heading.title}
          </button>
        }</For>
      </div>
    </Show>
  </nav>
}
