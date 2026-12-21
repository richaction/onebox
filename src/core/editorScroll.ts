export function withEditorScrollPreserved<T>(inside: HTMLElement, update: () => T, focusTarget?: HTMLElement): T {
  const scroller = inside.closest('.editor-scroll')
  if (!scroller) return update()
  const { scrollTop, scrollLeft } = scroller
  const restore = () => {
    if (scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop
    if (scroller.scrollLeft !== scrollLeft) scroller.scrollLeft = scrollLeft
  }
  try {
    return update()
  } finally {
    restore()
    if (focusTarget && inside.ownerDocument.activeElement === focusTarget) {
      // WebKit can reveal a focused caret during the next layout. Never undo a user scroll.
      const cancel = new AbortController()
      const stop = () => cancel.abort()
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
        scroller.addEventListener(type, stop, { passive: true, capture: true, signal: cancel.signal })
      }
      requestAnimationFrame(() => {
        if (!cancel.signal.aborted && inside.ownerDocument.activeElement === focusTarget) restore()
        stop()
      })
    }
  }
}
