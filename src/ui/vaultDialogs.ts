import { t } from '../i18n'
import { vault, type NoteContents } from '../io/vault'
import { createDialog, dialogButton } from './dialogKit'
import './vault.css'

const shortest = 8

/** Fields for passwords, sent with Return or the button. `run` keeps the dialog open by throwing. */
function ask(options: { title: string; description?: string; fields: string[]; action: string; pending: string; check?: (values: string[]) => string | undefined; run: (values: string[], other: boolean) => Promise<unknown>; hint?: string; recover?: () => void
  /** Something else that the first field can take, and the words to change between the two. */
  other?: { initial: boolean; offer: string; field: string; back: string } }) {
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
    let other = options.other?.initial ?? false
    let recover = false
    const change = document.createElement('button')
    change.type = 'button'
    change.className = 'vault-other'
    const name = () => {
      const label = other ? options.other!.field : options.fields[0]
      inputs[0].placeholder = label
      inputs[0].setAttribute('aria-label', label)
      change.textContent = other ? options.other!.back : options.other!.offer
    }
    if (options.other) {
      name()
      change.onclick = () => { other = !other; inputs[0].value = ''; status.textContent = ''; name(); inputs[0].focus() }
    }
    if (options.recover) {
      change.textContent = t('Forgot password?')
      change.onclick = () => { recover = true; dialog.close() }
    }
    const submit = dialogButton(options.action, () => form.requestSubmit(), 'primary')
    const cancel = dialogButton(t('Cancel'), () => dialog.close())
    form.append(...inputs)
    if (options.recover) {
      const help = document.createElement('div')
      help.className = 'vault-help'
      help.append(change, status)
      form.append(help)
    } else form.append(...options.other ? [change] : [], status)
    body.append(form)
    footer.append(cancel, submit)
    form.onsubmit = async event => {
      event.preventDefault()
      if (busy) return
      const values = inputs.map(input => input.value)
      const problem = values.some(value => !value) ? options.fields.length > 2 ? t('Fill in all fields') : t('Enter the password') : options.check?.(values)
      if (problem) { status.textContent = problem; return }
      busy = true
      for (const element of [...inputs, change, submit, cancel]) element.disabled = true
      const spinner = document.createElement('span')
      spinner.className = 'preview-spinner'
      spinner.setAttribute('aria-hidden', 'true')
      status.replaceChildren(spinner, options.pending)
      try {
        await options.run(values, other)
        done = true
      } catch (error) {
        status.textContent = String(error instanceof Error ? error.message : error)
      }
      busy = false
      for (const element of [...inputs, change, submit, cancel]) element.disabled = false
      if (done) dialog.close()
      else { inputs[0].focus(); inputs[0].select() }
    }
    dialog.oncancel = event => { if (busy) event.preventDefault() }
    dialog.onclose = () => {
      for (const input of inputs) input.value = ''
      dialog.remove()
      resolve(done)
      if (recover) options.recover?.()
    }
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
    fields: [t('Password'), t('Password again')], action: t('Set password'), pending: t('Setting password…'), check: pair, run: async ([password]) => { code = await vault.create(password) } })
  if (made) await showRecoveryCode(code)
  return made
}

/** A verified public key is enough to encrypt new files. Existing ciphertext needs a plaintext comparison. */
export async function prepareSeal({ existing }: NoteContents, recover?: () => void) {
  const { exists, open, canSeal } = await vault.status()
  if (open) return 'open'
  if (canSeal && !existing) return 'locked'
  const ready = !exists ? await createVault() : await ask({
    title: t('Confirm encryption password'), recover,
    description: existing ? t('An encrypted copy already exists. Enter your password to check it before continuing.')
      : t('Enter your existing password to verify the shared key on this device.'),
    fields: [t('Password')], action: t('Confirm'), pending: t('Verifying password…'), run: ([password]) => vault.unlock(password),
  })
  return ready ? 'open' : undefined
}

let opening: Promise<boolean> | undefined
/** Opens the vault, asking for the password when needed. `again` when a note needs another key than the open ones. */
export const openVault = (again = false, recover?: () => void) => opening ??= (async () => {
  const { exists, open } = await vault.status()
  if (open && !again) return true
  if (!exists) return createVault()
  return ask({ title: t('Unlock encrypted notes'), fields: [t('Password')], action: t('Unlock'), pending: t('Verifying password…'),
    hint: again ? t('This note was encrypted with another password.') : undefined, recover,
    run: ([password]) => vault.unlock(password) })
})().finally(() => { opening = undefined })

export const changePassword = (useRecovery = false) => ask({ title: t('Change password'), fields: [t('Present password'), t('New password'), t('New password again')], action: t('Change password'), pending: t('Changing password…'),
  other: { initial: useRecovery, offer: t('Forgotten? Use the recovery code'), field: t('Recovery code'), back: t('Use the present password') },
  check: ([, ...both]) => pair(both), run: ([secret, password], recovery) => vault.changePassword(secret, recovery, password) })

/** Says what will happen to a note, and what encryption does not reach. */
export function confirmSeal(name: string, { images, shared, videos }: NoteContents) {
  return new Promise<boolean>(resolve => {
    let sure = false
    const { dialog, body, footer } = createDialog({ className: 'vault-dialog', title: t('Encrypt “{0}”?', name), onClose: () => dialog.close() })
    const list = document.createElement('ul')
    for (const text of [
      t('All encrypted notes share one password.'),
      images ? t('The text and {0} pictures are encrypted.', images) : t('The text is encrypted.'),
      shared && t('{0} of the pictures are used in other notes, too. A readable copy of them stays.', shared),
      videos && t('{0} videos are not encrypted.', videos),
      t('The name of the note stays visible.'),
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
