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
  finish: (value?: string) => void,
  options?: { rows: number; enterToSave?: boolean },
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
    layout?.disconnect()
    if (dialog.open) dialog.close()
    dialog.remove()
  }
  dialog.oncancel = (event) => { event.preventDefault(); cancel.click() }
  dialog.onclose = destroy
  const close = (value?: string) => {
    destroy()
    if (anchor.isConnected) anchor.focus({ preventScroll: true })
    finish(value)
  }
  cancel.onclick = () => close()
  done.onclick = () => close(input.value)
  input.onkeydown = (event) => {
    if (event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel.click()
    } else if (!readOnly && event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey || (options?.enterToSave && !event.shiftKey))) {
      event.preventDefault()
      done.click()
    }
  }
  const host = anchor.closest('.app') ?? document.body
  host.append(dialog)
  dialog.showModal()
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
  return { dialog, destroy }
}
