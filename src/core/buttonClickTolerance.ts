/**
 * Marks an embedded third-party widget (such as the video player) that handles its own input.
 * The editor leaves its events alone, and the WKWebView recovery below treats its `role="button"`
 * controls (including those inside its shadow DOM) like native buttons.
 */
export const OWN_INPUT_ATTRIBUTE = 'data-own-input'

export function insideOwnInput(event: Event) {
  return event.composedPath().some((node) => node instanceof Element && node.hasAttribute(OWN_INPUT_ATTRIBUTE))
}

// Presses WKWebView delivered after their own release. Recorded by enableButtonClickTolerance.
const latePresses = new WeakSet<Event>()

/**
 * Whether WKWebView delivered this pointerdown after its matching pointerup. The gesture has already
 * ended, so a drag must not start from it.
 */
export function isLatePress(event: Event) {
  return latePresses.has(event)
}

export function reachesDragThreshold(dx: number, dy: number, pointerType = 'mouse') {
  return Math.hypot(dx, dy) >= (pointerType === 'touch' ? 18 : 10)
}

export function isClickFromRelease(click: MouseEvent, release: PointerEvent) {
  return click.detail > 0 && click.timeStamp === release.timeStamp &&
    (!('pointerId' in click) || click.pointerId === release.pointerId)
}

export function isReorderedPointerRelease(down: PointerEvent, up: PointerEvent, elapsed: number) {
  return down.pointerType === 'mouse' && down.pointerId === up.pointerId &&
    down.timeStamp <= up.timeStamp && up.timeStamp - down.timeStamp <= 150 && elapsed <= 150 &&
    !reachesDragThreshold(up.clientX - down.clientX, up.clientY - down.clientY)
}

export function enableButtonClickTolerance(document: Document) {
  const window = document.defaultView!
  type Press = { button: HTMLElement; pointer: number; x: number; y: number; activateOnRelease: boolean; counted: boolean }
  type Release = { button: HTMLElement; event: PointerEvent; received: number }
  let press: Press | undefined
  let handled: Release[] = []
  let primaryDown: number | undefined
  let latestRelease: PointerEvent | undefined
  let earlyRelease: (Release & { nativeClicked?: boolean }) | undefined
  let earlyDragRelease: { handle: Element; event: PointerEvent; received: number } | undefined
  let reorderedDown: { event: PointerEvent; release: NonNullable<typeof earlyRelease> } | undefined
  const generatedClicks = new WeakSet<MouseEvent>()
  const pending = new Map<Release, number>()

  const recent = (release: Release) => window.performance.now() - release.received <= 500
  const outsideTolerance = (event: PointerEvent, x: number, y: number) =>
    reachesDragThreshold(event.clientX - x, event.clientY - y, event.pointerType)

  function buttonAt(event: Event): HTMLElement | null {
    const target = event.target
    let button: HTMLElement | null = target instanceof Element ? target.closest('button') : null
    // Embedded widgets render custom-element buttons inside shadow roots, retargeted at the window.
    if (!button && insideOwnInput(event)) {
      button = event.composedPath().find((node): node is HTMLElement => node instanceof HTMLElement &&
        (node.localName === 'button' || node.getAttribute('role') === 'button')) ?? null
    }
    return button?.isConnected && !button.matches(':disabled, [aria-disabled="true"], [data-object-preview-surface]') ? button : null
  }

  function dragHandleAt(event: Event) {
    return event.target instanceof Element ? event.target.closest('[data-pointer-drag-handle]') : null
  }

  function rememberRelease(button: HTMLElement, event: PointerEvent) {
    handled = handled.filter(recent)
    handled.push({ button, event, received: window.performance.now() })
  }

  function completeEarlierReleases(event: PointerEvent) {
    for (const [release, timer] of pending) {
      if (release.event.timeStamp >= event.timeStamp) continue
      window.clearTimeout(timer)
      pending.delete(release)
      activate(release.button, release.event)
    }
  }

  function matchDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return
    // A missing click on A must finish before the next tap on B can open it.
    completeEarlierReleases(event)
    const earlier = earlyRelease
    const dragRelease = earlyDragRelease
    earlyRelease = undefined
    earlyDragRelease = undefined
    reorderedDown = undefined
    primaryDown = event.pointerId
    // Only the current gesture can own a click with a different timestamp.
    // Keep exact matches for late events from older taps.
    latestRelease = undefined
    // The native event timestamps retain their original order even when WebKit
    // delivers the mouse release first.
    if (dragRelease && dragHandleAt(event) === dragRelease.handle &&
      isReorderedPointerRelease(event, dragRelease.event, window.performance.now() - dragRelease.received)) {
      primaryDown = undefined
      event.preventDefault()
      return
    }
    if (event.ctrlKey || !earlier || !isReorderedPointerRelease(event, earlier.event, window.performance.now() - earlier.received)) return
    if (buttonAt(event) !== earlier.button && !(earlier.nativeClicked && !earlier.button.isConnected)) return
    primaryDown = undefined
    latestRelease = earlier.event
    reorderedDown = { event, release: earlier }
    // Drag handles must not open a new drag for a tap that already ended.
    event.preventDefault()
  }

  function releaseCapture() {
    const current = press
    press = undefined
    if (current?.button.hasPointerCapture(current.pointer)) current.button.releasePointerCapture(current.pointer)
  }

  function start(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return
    releaseCapture()
    if (event === reorderedDown?.event) {
      const { button, event: release, nativeClicked } = reorderedDown.release
      reorderedDown = undefined
      if (!nativeClicked && buttonAt(event) === button) activate(button, release)
      return
    }
    if (event.defaultPrevented) {
      // The editor can pair a delayed press with a release before it bubbles here.
      primaryDown = undefined
      return
    }
    if (event.ctrlKey || !(event.target instanceof Element)) return
    const button = buttonAt(event)
    if (!button || button.hasPointerCapture(event.pointerId) || event.target.hasPointerCapture(event.pointerId)) return
    const activateOnRelease = event.pointerType === 'mouse' && !!button.closest('[data-activate-on-release]')
    const counted = button.dataset.activateOnRelease === 'counted'
    // Capture keeps the native click on the pressed button through small edge crossings.
    try {
      button.setPointerCapture(event.pointerId)
    } catch (error) {
      // A delayed WebKit press may arrive after this pointer has ended.
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
      // A later release can still complete the tap without capture.
    }
    press = { button, pointer: event.pointerId, x: event.clientX, y: event.clientY,
      activateOnRelease, counted }
  }

  function pastButton(event: PointerEvent, current: Press) {
    return outsideTolerance(event, current.x, current.y) && (!current.counted ||
      !current.button.contains(document.elementFromPoint(event.clientX, event.clientY)))
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== press?.pointer) return
    if (pastButton(event, press)) releaseCapture()
  }

  function finish(event: PointerEvent) {
    if (event.pointerId !== press?.pointer) return
    const current = press
    press = undefined
    // Some devices report the last movement only with the release. Its target
    // was already captured, so discard the click if the pointer went outside.
    if (event.type !== 'pointerup') return
    const moved = outsideTolerance(event, current.x, current.y)
    if (moved &&
      !current.button.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      rememberRelease(current.button, event)
      return
    }
    if (event.pointerType !== 'mouse' || (moved && !current.counted)) return
    // File rows need the native click count to distinguish opening from renaming.
    if (current.activateOnRelease && !current.counted) {
      activate(current.button, event)
    } else {
      // Keep the normal native click (including its click count and default action).
      // Only recover ordered releases for which WKWebView does not deliver click.
      const release = { button: current.button, event, received: window.performance.now() }
      pending.set(release, window.setTimeout(() => {
        pending.delete(release)
        activate(release.button, event)
      }, 40))
    }
  }

  function activate(button: HTMLElement, event: PointerEvent) {
    if (!button.isConnected || button.matches(':disabled, [aria-disabled="true"]') || button.closest('[inert]')) return
    if (button.hasPointerCapture(event.pointerId)) button.releasePointerCapture(event.pointerId)
    rememberRelease(button, event)
    const click = new MouseEvent('click', {
      bubbles: true, cancelable: true, composed: true, detail: event.detail || 1,
      clientX: event.clientX, clientY: event.clientY, altKey: event.altKey, ctrlKey: event.ctrlKey,
      metaKey: event.metaKey, shiftKey: event.shiftKey,
    })
    generatedClicks.add(click)
    button.dispatchEvent(click)
  }

  function finishNativeButton(event: PointerEvent) {
    if (event.isPrimary && event.button === 0) {
      latestRelease = event
      if (primaryDown !== event.pointerId) completeEarlierReleases(event)
      const button = buttonAt(event)
      const dragHandle = dragHandleAt(event)
      earlyRelease = primaryDown !== event.pointerId && event.pointerType === 'mouse' && button
        ? { button, event, received: window.performance.now() } : undefined
      earlyDragRelease = primaryDown !== event.pointerId && event.pointerType === 'mouse' && dragHandle
        ? { handle: dragHandle, event, received: window.performance.now() } : undefined
      primaryDown = undefined
    }
    if (!press?.activateOnRelease) finish(event)
  }

  function cancel(event: PointerEvent) {
    if (latestRelease?.pointerId === event.pointerId) latestRelease = undefined
    if (primaryDown === event.pointerId) primaryDown = undefined
    if (earlyRelease?.event.pointerId === event.pointerId) earlyRelease = undefined
    if (earlyDragRelease?.event.pointerId === event.pointerId) earlyDragRelease = undefined
    finish(event)
  }

  function matchesRelease(event: MouseEvent, release: Release) {
    if (isClickFromRelease(event, release.event)) return true
    const up = release.event
    return up === latestRelease && recent(release) && event.timeStamp >= up.timeStamp &&
      (!('pointerId' in event) || event.pointerId === up.pointerId) &&
      event.composedPath().includes(release.button) &&
      Math.abs(event.clientX - up.clientX) < 1 && Math.abs(event.clientY - up.clientY) < 1
  }

  function click(event: MouseEvent) {
    if (event.detail === 0 || generatedClicks.has(event)) return
    for (const [release, timer] of pending) {
      if (event.composedPath().includes(release.button) && matchesRelease(event, release)) {
        window.clearTimeout(timer)
        pending.delete(release)
      }
    }
    // A released command may remove itself before WKWebView delivers the click.
    // In that case WebKit can retarget the same release to the underlying UI.
    if (handled.some((release) => recent(release) && matchesRelease(event, release) &&
      (event.composedPath().includes(release.button) ||
        (event.clientX === release.event.clientX && event.clientY === release.event.clientY)))) {
      suppressClick(event)
      return
    }
    // A reversed tap can include a native click before its delayed pointerdown.
    if (earlyRelease && recent(earlyRelease) && matchesRelease(event, earlyRelease) &&
        event.composedPath().includes(earlyRelease.button)) {
      earlyRelease.nativeClicked = true
      rememberRelease(earlyRelease.button, earlyRelease.event)
      return
    }
    // Without its press, WebKit can also give that click to what holds both the button and the place pressed before,
    // such as the body. A menu would take it for a click outside and close. The press still to come runs the button.
    if (earlyRelease && recent(earlyRelease) && event.timeStamp === earlyRelease.event.timeStamp &&
        event.target instanceof Node && event.target.contains(earlyRelease.button)) suppressClick(event)
  }

  function suppressClick(event: MouseEvent) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function reset() {
    releaseCapture()
    handled = []
    latestRelease = undefined
    earlyRelease = undefined
    earlyDragRelease = undefined
    reorderedDown = undefined
    primaryDown = undefined
    for (const timer of pending.values()) window.clearTimeout(timer)
    pending.clear()
  }

  // Embedded widgets recognize taps from pointerdown followed by pointerup. When WKWebView delivers
  // the release first, hold it and replay it after the press, so the widget sees the usual order.
  // Buttons are excluded: the recovery above already completes their reordered taps.
  type HeldRelease = { event: PointerEvent; target: EventTarget; received: number; timer: number }
  const pressed = new Set<number>()
  const replayed = new WeakSet<PointerEvent>()
  let held: HeldRelease | undefined
  // The latest mouse release that arrived without a press before it.
  let releaseBeforePress: { event: PointerEvent; received: number } | undefined

  function replay(release: HeldRelease) {
    const { event } = release
    pressed.delete(event.pointerId)
    if (release.target instanceof Node && !release.target.isConnected) return
    const copy = new window.PointerEvent('pointerup', {
      bubbles: true, cancelable: true, composed: true, pointerId: event.pointerId, pointerType: event.pointerType,
      isPrimary: event.isPrimary, button: event.button, buttons: event.buttons, detail: event.detail,
      clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY,
      altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
    })
    Object.defineProperty(copy, 'timeStamp', { value: event.timeStamp })
    replayed.add(copy)
    release.target.dispatchEvent(copy)
  }

  function flushHeld() {
    const release = held
    if (!release) return
    held = undefined
    window.clearTimeout(release.timer)
    replay(release)
  }

  function notePress(event: PointerEvent) {
    pressed.add(event.pointerId)
    const early = releaseBeforePress
    releaseBeforePress = undefined
    if (early && isReorderedPointerRelease(event, early.event, window.performance.now() - early.received)) {
      latePresses.add(event)
      // Its release is already past; do not wait for another one.
      pressed.delete(event.pointerId)
    }
    const release = held
    if (!release || !isReorderedPointerRelease(event, release.event, window.performance.now() - release.received)) return
    held = undefined
    window.clearTimeout(release.timer)
    // Let the press finish dispatching before its release.
    window.setTimeout(() => replay(release), 0)
  }

  function holdEarlyRelease(event: PointerEvent) {
    if (replayed.has(event)) return
    const wasPressed = pressed.delete(event.pointerId)
    if (wasPressed || event.pointerType !== 'mouse' || !event.isPrimary || event.button !== 0) return
    releaseBeforePress = { event, received: window.performance.now() }
    if (!insideOwnInput(event) || buttonAt(event)) return
    event.stopImmediatePropagation()
    flushHeld()
    const target = event.composedPath()[0] ?? event.target!
    held = { event, target, received: window.performance.now(), timer: window.setTimeout(flushHeld, 150) }
  }

  window.addEventListener('pointerdown', notePress, true)
  window.addEventListener('pointerup', holdEarlyRelease, true)
  const forgetPress = (event: PointerEvent) => { pressed.delete(event.pointerId) }
  window.addEventListener('pointercancel', forgetPress, true)

  // Existing button controls can claim the pointer or cancel the press first.
  window.addEventListener('pointerdown', matchDown, true)
  window.addEventListener('pointerdown', start)
  window.addEventListener('pointermove', move, true)
  window.addEventListener('pointerup', finishNativeButton, true)
  // Let the menu observe release before running a command that may replace it.
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', cancel, true)
  window.addEventListener('click', click, true)
  window.addEventListener('blur', reset)

  return () => {
    reset()
    flushHeld()
    window.removeEventListener('pointerdown', notePress, true)
    window.removeEventListener('pointerup', holdEarlyRelease, true)
    window.removeEventListener('pointercancel', forgetPress, true)
    window.removeEventListener('pointerdown', matchDown, true)
    window.removeEventListener('pointerdown', start)
    window.removeEventListener('pointermove', move, true)
    window.removeEventListener('pointerup', finishNativeButton, true)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', cancel, true)
    window.removeEventListener('click', click, true)
    window.removeEventListener('blur', reset)
  }
}
