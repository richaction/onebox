export function bindSourceCopy(button: HTMLButtonElement, source: () => string) {
  const clipboard = button.ownerDocument.defaultView?.navigator.clipboard
  const label = '复制代码'
  button.type = 'button'
  button.className = 'code-copy'
  button.title = label
  button.setAttribute('aria-label', label)
  button.dataset.activateOnRelease = ''
  button.hidden = !clipboard?.writeText
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  button.onclick = async () => {
    let status = '已复制'
    try { await clipboard?.writeText(source()) }
    catch { status = '复制失败' }
    if (disposed) return
    clearTimeout(timer)
    button.dataset.result = status === '已复制' ? 'success' : 'error'
    button.title = status
    button.setAttribute('aria-label', status)
    timer = setTimeout(() => {
      delete button.dataset.result
      button.title = label
      button.setAttribute('aria-label', label)
    }, 1200)
  }
  return () => { disposed = true; clearTimeout(timer) }
}
