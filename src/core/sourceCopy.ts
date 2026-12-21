import { t } from '../i18n'
export function bindSourceCopy(button: HTMLButtonElement, source: () => string, label = t('Copy code')) {
  const clipboard = button.ownerDocument.defaultView?.navigator.clipboard
  button.type = 'button'
  button.className = 'code-copy'
  button.title = label
  button.setAttribute('aria-label', label)
  button.dataset.activateOnRelease = ''
  button.hidden = !clipboard?.writeText
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  button.onclick = async () => {
    let status = t('Copied')
    try { await clipboard?.writeText(source()) }
    catch { status = t('Copy failed') }
    if (disposed) return
    clearTimeout(timer)
    button.dataset.result = status === t('Copied') ? 'success' : 'error'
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
