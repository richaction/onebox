import type { Editor, Range } from '@tiptap/core'

export function insertLinkDialog(editor: Editor, range: Range, selectedText: string) {
  const original = editor.state.doc
  const dialog = document.createElement('dialog')
  dialog.className = 'video-picker'
  dialog.setAttribute('aria-label', '插入超链接')
  const form = document.createElement('form')
  const heading = document.createElement('strong')
  heading.textContent = '插入超链接'
  const input = (label: string) => {
    const field = document.createElement('input')
    field.placeholder = label
    field.setAttribute('aria-label', label)
    return field
  }
  const href = input('链接地址')
  href.required = true
  href.oninput = () => href.setCustomValidity('')
  const label = input('显示文字（可选）')
  label.value = selectedText
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.onclick = () => dialog.close()
  const done = document.createElement('button')
  done.textContent = '插入'
  form.onsubmit = event => {
    event.preventDefault()
    if (editor.isDestroyed || editor.state.doc !== original || !editor.isEditable) { dialog.close(); return }
    const url = href.value.trim()
    if (!url || !editor.can().setLink({ href: url })) {
      href.setCustomValidity('请输入有效的链接')
      href.reportValidity()
      return
    }
    dialog.close()
    editor.chain().focus().insertContentAt(range, { type: 'text', text: label.value.trim() || url,
      marks: [{ type: 'link', attrs: { href: url } }] }).run()
  }
  dialog.onclose = () => dialog.remove()
  form.append(heading, href, label, cancel, done)
  dialog.append(form)
  document.body.append(dialog)
  dialog.showModal()
  href.focus()
  return dialog
}
