import { asWebAddress } from '../core/linkText'
import type { Editor, Range } from '@tiptap/core'
import { createDialog, dialogButton, dialogField } from './dialogKit'

export function insertLinkDialog(editor: Editor, range: Range, selectedText: string) {
  const original = editor.state.doc
  const { dialog, body, footer } = createDialog({ className: 'link-dialog', title: '插入超链接', onClose: () => dialog.close() })
  const href = dialogField({ label: '链接地址', icon: 'link', placeholder: 'https://' })
  const label = dialogField({ label: '显示文字', icon: 'type', placeholder: '可选，留空则显示链接地址' })
  // Selected text that is itself an address fills the address; other text becomes the label.
  const address = asWebAddress(selectedText)
  href.input.value = address ?? ''
  label.input.value = address && selectedText.trim() === address ? '' : selectedText
  const done = dialogButton('插入', undefined, 'primary')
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
      href.setError('请输入有效的链接')
      href.input.focus()
      return
    }
    dialog.close()
    editor.chain().focus().insertContentAt(range, { type: 'text', text: label.input.value.trim() || url,
      marks: [{ type: 'link', attrs: { href: url } }] }).run()
  }
  footer.append(dialogButton('取消', () => dialog.close()), done)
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
