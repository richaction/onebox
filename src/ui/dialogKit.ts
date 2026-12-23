import { t } from '../i18n'
// Shared building blocks for the small modal dialogs (insert video, insert link).
// Markup only; the look lives in the `.ob-dialog` rules of editor.css.

const ICONS = {
  general: '<path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>',
  account: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="9.5" r="3"/><path d="M5.6 18.2a7.5 7.5 0 0 1 12.8 0"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/>',
  plugins: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M14 6.5h7M17.5 3v7"/>',
  waveform: '<path d="M3 10v4m4.5-9v14M12 2v20m4.5-15v10M21 10v4"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  type: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 6"/>',
  film: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
} as const

export type IconName = keyof typeof ICONS

export function icon(name: IconName) {
  const span = document.createElement('span')
  span.className = 'ob-icon'
  span.setAttribute('aria-hidden', 'true')
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`
  return span
}

let uid = 0

export function dialogButton(label: string, action?: () => void, variant: 'primary' | 'secondary' = 'secondary') {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = variant === 'primary' ? 'ob-button ob-button-primary' : 'ob-button'
  el.textContent = label
  if (action) el.onclick = action
  return el
}

export function createDialog(options: { className: string; title: string; description?: string; onClose: () => void }) {
  const id = `ob-dialog-${++uid}`
  const dialog = document.createElement('dialog')
  dialog.className = `ob-dialog ${options.className}`
  dialog.setAttribute('aria-labelledby', id + '-title')
  const header = document.createElement('header')
  header.className = 'ob-dialog-header'
  const title = document.createElement('h2')
  title.id = id + '-title'
  title.className = 'ob-dialog-title'
  title.textContent = options.title
  header.append(title)
  if (options.description) {
    const desc = document.createElement('p')
    desc.id = id + '-desc'
    desc.className = 'ob-dialog-description'
    desc.textContent = options.description
    dialog.setAttribute('aria-describedby', desc.id)
    header.append(desc)
  }
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'ob-dialog-close'
  close.setAttribute('aria-label', t('Close'))
  close.append(icon('close'))
  close.onclick = options.onClose
  header.append(close)
  const body = document.createElement('div')
  body.className = 'ob-dialog-body'
  const footer = document.createElement('footer')
  footer.className = 'ob-dialog-footer'
  dialog.append(header, body, footer)
  return { dialog, header, body, footer }
}

/** A labelled text input with a leading icon and a hint line that doubles as the error message. */
export function dialogField(options: { label: string; placeholder: string; icon: IconName; hint?: string }) {
  const id = `ob-field-${++uid}`
  const field = document.createElement('div')
  field.className = 'ob-field'
  const label = document.createElement('label')
  label.className = 'ob-field-label'
  label.htmlFor = id
  label.textContent = options.label
  const control = document.createElement('div')
  control.className = 'ob-input'
  const input = document.createElement('input')
  input.id = id
  input.type = 'text'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.placeholder = options.placeholder
  control.append(icon(options.icon), input)
  const hint = document.createElement('p')
  hint.id = id + '-hint'
  hint.className = 'ob-field-hint'
  hint.textContent = options.hint ?? ''
  input.setAttribute('aria-describedby', hint.id)
  field.append(label, control, hint)
  const setError = (message?: string) => {
    field.classList.toggle('is-invalid', !!message)
    input.toggleAttribute('aria-invalid', !!message)
    hint.textContent = message ?? options.hint ?? ''
    if (message) hint.setAttribute('role', 'alert')
    else hint.removeAttribute('role')
  }
  input.addEventListener('input', () => { if (field.classList.contains('is-invalid')) setError() })
  return { field, input, setError }
}
