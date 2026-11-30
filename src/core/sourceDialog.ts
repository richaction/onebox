export function centerSourceDialog(dialog: HTMLDialogElement, anchor: HTMLElement) {
  const area = anchor.closest('.editor-scroll')
  if (!area) return
  const page = dialog.ownerDocument.documentElement
  const position = () => {
    const { left, top, right, bottom, width, height } = area.getBoundingClientRect()
    if (width <= 0 || height <= 0) return
    dialog.style.inset = `${top}px ${page.clientWidth - right}px ${page.clientHeight - bottom}px ${left}px`
    dialog.style.setProperty('--math-area-width', `${width}px`)
    dialog.style.setProperty('--math-area-height', `${height}px`)
  }
  position()
  const layout = new ResizeObserver(position)
  layout.observe(area)
  layout.observe(page)
  return layout
}

export function openSourceDialog(anchor: HTMLElement, label: string, source: string, readOnly: boolean,
  finish: (value?: string, restoreFocus?: boolean) => void,
  options?: { rows: number; enterToSave?: boolean; nonModal?: boolean },
) {
  const document = anchor.ownerDocument
  const dialog = document.createElement('dialog')
  dialog.className = options ? 'math-source-editor' : 'math-source-editor rich-source-editor'
  dialog.setAttribute('aria-label', label)
  const field = document.createElement('label')
  field.textContent = label
  const input = document.createElement('textarea')
  input.rows = options?.rows ?? 14
  input.spellcheck = false
  input.autofocus = true
  input.wrap = 'off'
  input.setAttribute('aria-label', label)
  input.readOnly = readOnly
  input.value = source
  field.append(input)
  const footer = document.createElement('footer')
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = readOnly ? '关闭' : '取消'
  cancel.dataset.activateOnRelease = ''
  const done = document.createElement('button')
  done.type = 'button'
  done.className = 'math-source-done'
  done.textContent = '完成'
  done.dataset.activateOnRelease = ''
  footer.append(cancel)
  if (!readOnly) footer.append(done)
  dialog.append(field, footer)
  const layout = centerSourceDialog(dialog, anchor)
  const destroy = () => {
    document.removeEventListener('pointerdown', dismissOutside, true)
    layout?.disconnect()
    if (dialog.open) dialog.close()
    dialog.remove()
  }
  dialog.oncancel = (event) => { event.preventDefault(); cancel.click() }
  dialog.onclose = destroy
  const keepScrollPosition = (update: () => void) => {
    const scroller = anchor.closest('.editor-scroll')
    const top = scroller?.scrollTop
    const left = scroller?.scrollLeft
    try { update() }
    finally {
      if (scroller && top !== undefined && left !== undefined) {
        if (scroller.scrollTop !== top) scroller.scrollTop = top
        if (scroller.scrollLeft !== left) scroller.scrollLeft = left
      }
    }
  }
  const close = (value?: string, restoreFocus = true) => keepScrollPosition(() => {
    if (!dialog.open) return
    destroy()
    finish(value, restoreFocus)
  })
  cancel.onclick = () => close()
  done.onclick = () => close(input.value)
  const openedAt = performance.now()
  function dismissOutside(event: PointerEvent) {
    if (event.button === 0 && event.timeStamp >= openedAt && !event.composedPath().includes(dialog)) {
      close(undefined, false)
    }
  }
  let backdropPressed = false
  const onBackdrop = (event: MouseEvent) => {
    if (event.target !== dialog || event.button !== 0 || event.timeStamp < openedAt) return false
    const { left, right, top, bottom } = dialog.getBoundingClientRect()
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
  }
  dialog.onpointerdown = (event) => { backdropPressed = onBackdrop(event) }
  dialog.onclick = (event) => {
    if (backdropPressed && onBackdrop(event)) close()
    backdropPressed = false
  }
  dialog.onkeydown = (event) => {
    if (event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel.click()
    } else if (event.target === input && !readOnly && event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey || (options?.enterToSave && !event.shiftKey))) {
      event.preventDefault()
      done.click()
    }
  }
  const host = anchor.closest('.app') ?? document.body
  keepScrollPosition(() => {
    host.append(dialog)
    if (options?.nonModal) {
      dialog.show()
      document.addEventListener('pointerdown', dismissOutside, true)
    } else dialog.showModal()
    if (document.activeElement !== input) input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  })
  return { dialog, destroy }
}

export function sourceEditButton(document: Document, label: string, edit: () => void) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'code-edit'
  button.title = label
  button.setAttribute('aria-label', label)
  button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
    <path d="m3 10.5-.5 3 3-.5 8-8-2.5-2.5Z M9.5 4l2.5 2.5"/>
  </svg>`
  button.onclick = edit
  return button
}
