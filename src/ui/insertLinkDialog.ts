import { t } from '../i18n'
import { asWebAddress } from '../core/linkText'
import type { Editor, Range } from '@tiptap/core'
import { createDialog, dialogButton, dialogField } from './dialogKit'

export function insertLinkDialog(editor: Editor, range: Range, selectedText: string) {
  const original = editor.state.doc
  const { dialog, body, footer } = createDialog({ className: 'link-dialog', title: t('Insert link'), onClose: () => dialog.close() })
  const href = dialogField({ label: t('Link URL'), icon: 'link', placeholder: 'https://' })
  const label = dialogField({ label: t('Display text'), icon: 'type', placeholder: t('Optional, defaults to the URL') })
  // Selected text that is itself an address fills the address; other text becomes the label.
  const address = asWebAddress(selectedText)
  href.input.value = address ?? ''
  label.input.value = address && selectedText.trim() === address ? '' : selectedText
  const done = dialogButton(t('Insert'), undefined, 'primary')
  done.type = 'submit'
  done.disabled = !address
  href.input.addEventListener('input', () => { done.disabled = !href.input.value.trim() })
  const form = document.createElement('form')
  form.noValidate = true
  form.onsubmit = event => {
    event.preventDefault()
    if (editor.isDestroyed || editor.state.doc !== original || !editor.isEditable) { dialog.close(); return }
    const url = href.input.value.trim()
    if (!url || !editor.can().setLink({ href: url })) {
      href.setError(t('Enter a valid link'))
      href.input.focus()
      return
    }
    dialog.close()
    editor.chain().focus().insertContentAt(range, { type: 'text', text: label.input.value.trim() || url,
      marks: [{ type: 'link', attrs: { href: url } }] }).run()
  }
  footer.append(dialogButton(t('Cancel'), () => dialog.close()), done)
  body.append(href.field, label.field)
  // Wrap body and footer so Enter in either field submits.
  form.append(body, footer)
  dialog.append(form)
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
  href.input.focus()
  return dialog
}
