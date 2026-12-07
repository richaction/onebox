export function withEditorScrollPreserved<T>(inside: HTMLElement, update: () => T): T {
  const scroller = inside.closest('.editor-scroll')
  if (!scroller) return update()
  const { scrollTop, scrollLeft } = scroller
  try {
    return update()
  } finally {
    if (scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop
    if (scroller.scrollLeft !== scrollLeft) scroller.scrollLeft = scrollLeft
  }
}
