import { t } from '../i18n'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import type { MenuPanel } from '../core/attachmentLinks'
import type { MenuItem } from '../core/blockCommands'
import { headingToward, type Point } from '../core/menuAim'
import BlockMenuIcon from './BlockMenuIcon'

function viewportBounds() {
  const viewport = window.visualViewport
  return {
    left: viewport?.offsetLeft ?? 0,
    top: viewport?.offsetTop ?? 0,
    width: viewport?.width ?? window.innerWidth,
    height: viewport?.height ?? window.innerHeight,
  }
}

export default function BlockMenu(props: {
  id: string
  anchor: { x: number; y: number; above: number }
  query?: string
  groups: {
    label: string
    /** `inline`: a row of icon buttons. `bare`: no section heading, for a lone entry such as 「插入 ›」. */
    layout?: 'inline' | 'bare'
    items: { item: MenuItem; index: number; applied: boolean; current: boolean }[]
  }[]
  active: number
  submenu?: { label: string; items: readonly MenuItem[]; active: number; panel?: MenuPanel; close: () => void }
  keyboardHighlight: boolean
  isPressing: () => boolean
  onHighlight: (index: number) => void
  onChoose: (index: number) => void
  onDismiss?: () => void
  onChooseSubmenu: (index: number) => void
  onHighlightSubmenu: (index: number) => void
  ref: (element: HTMLDivElement) => void
}) {
  const [viewport, setViewport] = createSignal(viewportBounds())
  let results!: HTMLDivElement
  let children: HTMLDivElement | undefined
  let submenuBox: HTMLDivElement | undefined
  let hoverTimer: ReturnType<typeof setTimeout> | undefined
  /** A row the pointer is crossing on its way into the open submenu. */
  let crossing: number | undefined
  let lastPoint: Point | undefined
  const cancelHover = () => {
    clearTimeout(hoverTimer)
    crossing = undefined
  }
  onCleanup(cancelHover)
  const aiming = (to: Point) => !!props.submenu && !!submenuBox
    && headingToward(lastPoint, to, submenuBox.getBoundingClientRect(), layout().submenuSide)

  const hoverRow = (event: PointerEvent, index: number) => {
    if (event.pointerType !== 'mouse' || event.buttons !== 0) return
    cancelHover()
    const to = { x: event.clientX, y: event.clientY }
    const aim = aiming(to)
    lastPoint = to
    if (!aim) {
      props.onHighlight(index)
      return
    }
    // The pointer crosses this row toward the open submenu: switch only if it rests here.
    const open = props.submenu
    crossing = index
    hoverTimer = setTimeout(() => {
      crossing = undefined
      if (props.submenu === open) props.onHighlight(index)
    }, 150)
  }
  const movePointer = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    const to = { x: event.clientX, y: event.clientY }
    // The move that follows a row's pointerenter repeats its position; there is no new direction yet.
    if (lastPoint && to.x === lastPoint.x && to.y === lastPoint.y) return
    // Turning away from the submenu while crossing a row selects that row at once.
    if (crossing !== undefined && !aiming(to)) {
      const index = crossing
      cancelHover()
      props.onHighlight(index)
    }
    lastPoint = to
  }

  const layout = createMemo(() => {
    const { left, top, width, height } = viewport()
    const right = left + width
    const bottom = top + height
    const margin = 8
    const submenuGap = 6
    const menuWidth = Math.min(220, props.submenu ? (width - margin * 2 - submenuGap) / 2 : width - margin * 2)
    let x = Math.max(left + margin, Math.min(props.anchor.x, right - menuWidth - margin))
    const roomOnRight = right - margin - x - menuWidth
    const roomOnLeft = x - left - margin
    const submenuSide: 'left' | 'right' = roomOnRight >= menuWidth + submenuGap || roomOnRight >= roomOnLeft ? 'right' : 'left'
    if (props.submenu) {
      if (submenuSide === 'right') x = Math.min(x, right - margin - menuWidth * 2 - submenuGap)
      else x = Math.max(x, left + margin + menuWidth + submenuGap)
    }
    const above = props.anchor.above - top - margin
    const below = bottom - props.anchor.y - margin
    const maxHeight = 330
    const openUp = below < Math.min(above, maxHeight)
    const heightLimit = Math.min(maxHeight, Math.max(100, openUp ? above : below))
    return { x, openUp, heightLimit, menuWidth, submenuSide }
  })

  onSettled(() => {
    const resize = () => { if (!props.isPressing()) setViewport(viewportBounds()) }
    const visual = window.visualViewport
    window.addEventListener('resize', resize)
    visual?.addEventListener('resize', resize)
    visual?.addEventListener('scroll', resize)
    return () => {
      window.removeEventListener('resize', resize)
      visual?.removeEventListener('resize', resize)
      visual?.removeEventListener('scroll', resize)
    }
  })

  const keepVisible = (list: HTMLDivElement, active: number) => {
    const row = list.querySelector<HTMLElement>(`[data-index="${active}"]`)
    if (active === 0) list.scrollTop = 0
    else if (row && row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row && row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
    }
  }
  createEffect(() => props.keyboardHighlight ? { groups: props.groups, active: props.active } : undefined, (highlight) => {
    if (highlight) keepVisible(results, highlight.active)
  })
  createEffect(() => props.submenu?.panel, panel => {
    if (panel && children) return panel(children, () => props.submenu?.close())
  })
  createEffect(() => props.submenu, (submenu) => {
    if (submenu && children) keepVisible(children, submenu.active)
  })

  return (
    <div
      class="block-menu-popup block-menu-compact"
      ref={props.ref}
      style={{
        left: `${layout().x}px`,
        width: `${layout().menuWidth}px`,
        top: layout().openUp ? undefined : `${props.anchor.y}px`,
        bottom: layout().openUp ? `${window.innerHeight - props.anchor.above}px` : undefined,
        '--block-menu-max-height': `${layout().heightLimit}px`,
      }}
      onMouseDown={(event) => { if (event.button === 0) event.preventDefault() }}
      onContextMenu={(event) => event.preventDefault()}
      onPointerMove={movePointer}
    >
      <div class={{ 'block-menu': true, 'block-menu-with-footer': !!props.onDismiss }}>
        <div
          class="block-menu-results"
          ref={results}
          id={props.id}
          role="listbox"
          aria-label={props.query === undefined ? t('Editor menu') : t('Block commands')}
        >
          <Show when={props.query && props.groups.length}>
            <div class="block-menu-section">{t('Search results')}</div>
          </Show>
          <For each={props.groups} fallback={<div class="block-menu-empty" role="status">{t('No matching commands')}</div>}>
            {(group) => (
              <div role="group" aria-label={group.label}>
                <Show when={!props.query && group.layout !== 'bare'}><div class="block-menu-section" aria-hidden="true">{group.label}</div></Show>
                <div role="presentation" class={{ 'block-menu-inline': group.layout === 'inline' }}>
                  <For each={group.items}>{({ item, index, applied, current }) => (
                    <button
                      type="button"
                      role="option"
                      tabindex={-1}
                      id={`${props.id}-${index}`}
                      data-index={index}
                      data-activate-on-release
                      aria-selected={index === props.active ? 'true' : 'false'}
                      aria-current={current ? 'true' : undefined}
                      aria-haspopup={'children' in item ? 'listbox' : undefined}
                      aria-expanded={'children' in item ? (props.submenu?.label === item.label ? 'true' : 'false') : undefined}
                      aria-label={group.layout === 'inline' ? (applied ? t('{0}, active', item.label) : item.label) : undefined}
                      title={group.layout === 'inline' ? [item.label, item.shortcut].filter(Boolean).join(' ') : undefined}
                      data-action={group.layout === 'inline' && 'mark' in item ? String(item.mark) : undefined}
                      data-applied={applied ? '' : undefined}
                      class={{ 'block-menu-item': true, highlighted: index === props.active }}
                      onPointerEnter={(event) => hoverRow(event, index)}
                      onPointerLeave={cancelHover}
                      onClick={() => props.onChoose(index)}
                    >
                      <Show when={group.layout === 'inline'} fallback={
                        <>
                          <BlockMenuIcon name={item.icon} />
                          <span>{item.label}</span>
                          <Show when={'children' in item}><span class="block-menu-arrow" aria-hidden="true">›</span></Show>
                          <Show when={item.shortcut}><kbd>{item.shortcut}</kbd></Show>
                          <Show when={current}><span class="block-menu-check" aria-hidden="true">✓</span></Show>
                        </>
                      }><span aria-hidden="true">{item.icon}</span></Show>
                    </button>
                  )}</For>
                </div>
              </div>
            )}
          </For>
        </div>
        <Show when={props.onDismiss}>
          <div class="block-menu-footer">
            <button type="button" class="block-menu-item" data-activate-on-release onClick={() => props.onDismiss?.()}>
              {t('Close menu')} <kbd>Esc</kbd>
            </button>
          </div>
        </Show>
      </div>
      <Show when={props.submenu}>
        {(submenu) => (
          <div class="block-menu block-menu-submenu" ref={(box) => { submenuBox = box }}
            data-side={layout().submenuSide} data-above={layout().openUp}>
            <div class="block-menu-results" ref={(list) => { children = list }}
              id={`${props.id}-submenu`} role={submenu().panel ? 'menu' : 'listbox'} aria-label={submenu().label}>
              <For each={submenu().items}>{(item, index) => (
                <button type="button" role="option" tabindex={-1} id={`${props.id}-submenu-${index()}`}
                   class={['block-menu-item', { highlighted: index() === submenu().active }]}
                  data-index={index()} data-activate-on-release aria-selected={index() === submenu().active ? 'true' : 'false'}
                  onPointerEnter={(event) => { if (event.pointerType === 'mouse') props.onHighlightSubmenu(index()) }}
                  onClick={() => props.onChooseSubmenu(index())}>
                  <BlockMenuIcon name={item.icon} /><span>{item.label}</span>
                  <Show when={item.shortcut}><kbd>{item.shortcut}</kbd></Show>
                </button>
              )}</For>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
