import { t } from '../i18n'
import { vault, type NoteContents } from '../io/vault'
import { createDialog, dialogButton } from './dialogKit'
import './vault.css'

const shortest = 8

/** Fields for passwords, sent with Return or the button. `run` keeps the dialog open by throwing. */
function ask(options: { title: string; description?: string; fields: string[]; action: string; check?: (values: string[]) => string | undefined; run: (values: string[]) => Promise<unknown>; hint?: string }) {
  return new Promise<boolean>(resolve => {
    let done = false
    let busy = false
    const { dialog, body, footer } = createDialog({ className: 'vault-dialog', title: options.title, description: options.description, onClose: () => { if (!busy) dialog.close() } })
    const form = document.createElement('form')
    const inputs = options.fields.map(label => {
      const input = document.createElement('input')
      input.type = 'password'
      input.placeholder = label
      input.setAttribute('aria-label', label)
      input.autocomplete = 'off'
      input.spellcheck = false
      return input
    })
    const status = document.createElement('p')
    status.setAttribute('role', 'status')
    status.textContent = options.hint ?? ''
    const submit = dialogButton(options.action, () => form.requestSubmit(), 'primary')
    const cancel = dialogButton(t('Cancel'), () => dialog.close())
    form.append(...inputs, status)
    body.append(form)
    footer.append(cancel, submit)
    form.onsubmit = async event => {
      event.preventDefault()
      if (busy) return
      const values = inputs.map(input => input.value)
      const problem = values.some(value => !value) ? t('Enter the password') : options.check?.(values)
      if (problem) { status.textContent = problem; return }
      busy = true
      for (const element of [...inputs, submit, cancel]) element.disabled = true
      status.textContent = t('One moment…')
      try {
        await options.run(values)
        done = true
      } catch (error) {
        status.textContent = String(error instanceof Error ? error.message : error)
      }
      busy = false
      for (const element of [...inputs, submit, cancel]) element.disabled = false
      if (done) dialog.close()
      else { inputs[0].focus(); inputs[0].select() }
    }
    dialog.oncancel = event => { if (busy) event.preventDefault() }
    dialog.onclose = () => { for (const input of inputs) input.value = ''; dialog.remove(); resolve(done) }
    document.body.append(dialog)
    dialog.showModal()
    inputs[0].focus()
  })
}

const pair = ([first, second]: string[]) => Array.from(first).length < shortest ? t('Use at least {0} characters', shortest) : first !== second ? t('The two passwords differ') : undefined

function showRecoveryCode(code: string) {
  return new Promise<void>(resolve => {
    const { dialog, body, footer } = createDialog({ className: 'vault-dialog', title: t('Write down the recovery code'),
      description: t('It opens the encrypted notes when the password is forgotten. It is shown only now. Keep it on paper, not on the computer.'), onClose: () => {} })
    dialog.querySelector('.ob-dialog-close')?.remove()
    const text = document.createElement('output')
    text.textContent = code
    body.append(text)
    footer.append(dialogButton(t('I have written it down'), () => dialog.close(), 'primary'))
    // Closing it by accident would lose the code for good.
    dialog.oncancel = event => event.preventDefault()
    dialog.onclose = () => { dialog.remove(); resolve() }
    document.body.append(dialog)
    dialog.showModal()
  })
}

async function createVault() {
  let code = ''
  const made = await ask({ title: t('Set a password for encrypted notes'), description: t('One password opens all of them, on every computer. Nobody can open them without it, not even Onebox.'),
    fields: [t('Password'), t('Password again')], action: t('Set password'), check: pair, run: async ([password]) => { code = await vault.create(password) } })
  if (made) await showRecoveryCode(code)
  return made
}

const askUnlock = (hint?: string) => ask({ title: t('Unlock encrypted notes'), fields: [t('Password')], action: t('Unlock'), hint: hint ?? t('Forgotten? Enter the recovery code instead, then set a new password in Settings.'),
  run: ([password]) => vault.unlock(password) })

let opening: Promise<boolean> | undefined
/** Opens the vault, asking for the password when needed. `again` when a note needs another key than the open ones. */
export const openVault = (again = false) => opening ??= (async () => {
  const { exists, open } = await vault.status()
  if (open && !again) return true
  if (!exists) return createVault()
  return askUnlock(again ? t('This note was encrypted with another password.') : undefined)
})().finally(() => { opening = undefined })

export async function changePassword() {
  if (!await openVault()) return false
  return ask({ title: t('Change password'), fields: [t('New password'), t('Password again')], action: t('Change password'), check: pair, run: ([password]) => vault.changePassword(password) })
}

/** Says what will happen to a note, and what encryption does not reach. */
export function confirmSeal(name: string, { images, shared, videos }: NoteContents) {
  return new Promise<boolean>(resolve => {
    let sure = false
    const { dialog, body, footer } = createDialog({ className: 'vault-dialog', title: t('Encrypt “{0}”?', name), onClose: () => dialog.close() })
    const list = document.createElement('ul')
    for (const text of [
      images ? t('The text and {0} pictures are encrypted.', images) : t('The text is encrypted.'),
      shared && t('{0} of the pictures are used in other notes, too. A readable copy of them stays.', shared),
      videos && t('{0} videos are not encrypted.', videos),
      t('The name of the note stays visible.'),
      t('Earlier versions in your cloud drive are not encrypted. Delete them there.'),
    ]) {
      if (!text) continue
      const item = document.createElement('li')
      item.textContent = text
      list.append(item)
    }
    body.append(list)
    const go = dialogButton(t('Encrypt'), () => { sure = true; dialog.close() }, 'primary')
    footer.append(dialogButton(t('Cancel'), () => dialog.close()), go)
    dialog.onclose = () => { dialog.remove(); resolve(sure) }
    document.body.append(dialog)
    dialog.showModal()
    go.focus()
  })
}
