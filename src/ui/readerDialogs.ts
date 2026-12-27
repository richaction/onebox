import { t } from '../i18n'
import { createDialog, dialogButton } from './dialogKit'

/** Asks for a line of text. `check` gives the value to use, or nothing while it cannot be used, and what to show below it.
 *  Resolves to nothing when the reader changes their mind. */
export function askText(options: { title: string; label: string; initial: string; placeholder?: string; check: (text: string) => { value?: string; hint: string } }) {
  return new Promise<string | undefined>(resolve => {
    let answer: string | undefined
    const { dialog, body, footer } = createDialog({ className: 'reader-ask', title: options.title, onClose: () => dialog.close() })
    const field = document.createElement('input')
    field.type = 'text'
    field.value = options.initial
    field.placeholder = options.placeholder ?? ''
    field.spellcheck = false
    field.setAttribute('aria-label', options.label)
    const hint = document.createElement('p')
    const form = document.createElement('form')
    form.append(field, hint)
    body.append(form)
    const save = dialogButton(t('Save'), () => form.requestSubmit(), 'primary')
    footer.append(dialogButton(t('Cancel'), () => dialog.close()), save)
    const show = () => { const found = options.check(field.value); hint.textContent = found.hint; save.disabled = found.value === undefined }
    field.oninput = show
    show()
    form.onsubmit = event => {
      event.preventDefault()
      const { value } = options.check(field.value)
      if (value === undefined) return
      answer = value
      dialog.close()
    }
    dialog.onclose = () => { dialog.remove(); resolve(answer) }
    document.body.append(dialog)
    dialog.showModal()
    field.focus()
    field.select()
  })
}

/** Asks before a subscription ends, because its posts go with it. */
export function confirmUnsubscribe(name: string) {
  return new Promise<boolean>(resolve => {
    let sure = false
    const { dialog, body, footer } = createDialog({ className: 'reader-ask', title: t('Unsubscribe from {0}?', name), onClose: () => dialog.close() })
    const text = document.createElement('p')
    text.textContent = t('Its posts leave Onebox, too. Articles saved as notes stay.')
    body.append(text)
    const cancel = dialogButton(t('Cancel'), () => dialog.close())
    const leave = dialogButton(t('Unsubscribe'), () => { sure = true; dialog.close() })
    leave.classList.add('reader-leave')
    footer.append(cancel, leave)
    dialog.onclose = () => { dialog.remove(); resolve(sure) }
    document.body.append(dialog)
    dialog.showModal()
    cancel.focus()
  })
}
