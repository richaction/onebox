import type { Editor, JSONContent, Range } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { open } from '@tauri-apps/plugin-dialog'
import { desktopAttachments, type DownloadProgress } from '../io/tauri'
import { withEditorScrollPreserved } from '../core/editorScroll'
import { insertAttachmentBlocks } from '../core/blockCommands'
import { documentImageReferences } from '../core/attachmentLinks'
import { IMAGE_EXTENSIONS, sharedHttpsLink } from '../core/mediaLinks'
import { VIDEO_EXTENSIONS, videoParagraph } from '../core/video'
import { createDialog, dialogButton, dialogField, icon } from './dialogKit'

interface Anchor extends Range { id: string }
type MediaKind = 'image' | 'video'
const minimumFeedbackMs = 400

const button = (label: string, action: () => void, primary = false) =>
  dialogButton(label, action, primary ? 'primary' : 'secondary')

export function mediaInsertion(kind: MediaKind, editor: Editor, documentPath: () => string | null, tray: HTMLElement) {
  const key = new PluginKey<Anchor | null>('onebox-' + kind + '-import')
  const isImage = kind === 'image'
  const label = isImage ? '图片' : '视频'
  let current: { id: string; path: string; text?: string; local?: string; content?: JSONContent[]; checkedDoc?: typeof editor.state.doc; images?: string[] } | undefined
  let dialog: HTMLDialogElement | undefined
  let sequence = 0
  let running = false
  const message = document.createElement('span')
  message.setAttribute('role', 'status')
  const spinner = document.createElement('span')
  spinner.className = 'preview-spinner'
  spinner.setAttribute('aria-hidden', 'true')
  const card = document.createElement('span')
  card.contentEditable = 'false'
  card.className = 'video-job'
  card.append(message)
  const plugin = new Plugin<Anchor | null>({
    key,
    state: {
      init: () => null,
      apply(tr, anchor) {
        const next = tr.getMeta(key)
        if (next !== undefined) return next
        if (!anchor || !tr.docChanged) return anchor
        const start = tr.mapping.mapResult(anchor.from, 1)
        const end = tr.mapping.mapResult(anchor.to, anchor.from === anchor.to ? 1 : -1)
        return start.deletedAcross || end.deletedAcross || start.pos > end.pos ? null : { ...anchor, from: start.pos, to: end.pos }
      },
    },
    props: {
      decorations(state) {
        const anchor = key.getState(state)
        return anchor ? DecorationSet.create(state.doc, [Decoration.widget(anchor.from, () => card,
          { key: anchor.id, side: -1, stopEvent: () => true, ignoreSelection: true })]) : null
      },
    },
    view() {
      return { update(view) {
        if (current && !key.getState(view.state) && card.parentElement !== tray) tray.append(card)
      } }
    },
  })
  editor.registerPlugin(plugin)
  const anchor = (value: Anchor | null) => editor.view.dispatch(editor.state.tr.setMeta(key, value).setMeta('addToHistory', false))
  const finish = () => {
    const job = current
    current = undefined
    sequence++
    if (running && job) void desktopAttachments.cancelMediaImport(job.id).catch(() => {})
    running = false
    if (!editor.isDestroyed) anchor(null)
    dialog?.close()
    card.remove()
  }
  const cancel = button('取消', finish)
  const show = (text: string, state: 'busy' | 'ready' | 'error', ...actions: HTMLButtonElement[]) => {
    message.textContent = text
    card.dataset.state = state
    const footer = dialog?.open ? dialog.querySelector<HTMLElement>('.ob-dialog-footer') : null
    const target = footer ?? card
    target.replaceChildren(...(state === 'busy' ? [spinner] : []), message, ...actions, cancel)
    if (!footer && !key.getState(editor.state)) tray.append(card)
  }
  const insert = (asLink: boolean, atCursor = false): boolean => {
    const job = current
    const path = documentPath()
    if (!job || !path || !editor.isEditable || !editor.view.dom.getClientRects().length) return false
    // A renamed or neighboring document can explicitly reuse the same relative assets.
    const sameFolder = path.replace(/[^/\\]+$/, '') === job.path.replace(/[^/\\]+$/, '')
    if (path !== job.path && !(atCursor && (asLink || sameFolder))) return false
    const range = atCursor ? editor.state.selection : key.getState(editor.state)
    if (!range || !atCursor && key.getState(editor.state)?.id !== job.id) return false
    const href = job.text && sharedHttpsLink(job.text)
    const content = asLink && href ? { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }
      : job.content
    if (!content) return false
    return withEditorScrollPreserved(editor.view.dom, () => {
      const ok = Array.isArray(content) ? insertAttachmentBlocks(editor, range, content)
        : editor.commands.insertContentAt(range, content, { updateSelection: false })
      if (ok) {
        finish()
        editor.view.focus()
      }
      return ok
    })
  }
  const insertChecked = async (atCursor = false) => {
    const job = current
    while (job?.images && current === job) {
      const path = documentPath()
      const doc = editor.state.doc
      if (!path) return false
      if (path === job.path && doc === job.checkedDoc) break
      await desktopAttachments.checkImageBudget(path, documentImageReferences(doc), job.images)
      if (path === documentPath() && doc === editor.state.doc) break
    }
    return current === job && insert(false, atCursor)
  }
  const pending = (asLink: boolean) => {
    dialog?.close()
    const name = current?.path.split('/').at(-1) ?? '原文档'
    show(asLink ? '请选择链接的插入位置' : label + '已就绪，待插入', 'ready', button('插入到光标处', async () => {
      try {
        if (!(asLink ? insert(true, true) : await insertChecked(true))) message.textContent = '请打开「' + name + '」或同目录的可编辑文档'
      } catch (error) { message.textContent = String(error) }
    }, true))
  }
  const start = async () => {
    const job = current
    if (!job || running) return
    running = true
    const attempt = ++sequence
    show(job.local ? '正在导入本地' + label + '…' : '正在解析' + label + '链接…', 'busy')
    const minimumFeedback = new Promise<void>(resolve => setTimeout(resolve, minimumFeedbackMs))
    const progress = ({ bytes, total }: DownloadProgress) => {
      if (sequence === attempt && bytes > 0) message.textContent = total
        ? '正在下载 ' + Math.floor(bytes * 100 / total) + '%' : '已下载 ' + (bytes / 1048576).toFixed(1) + ' MB'
    }
    try {
      if (isImage) {
        job.checkedDoc = editor.state.doc
        const refs = documentImageReferences(job.checkedDoc)
        const images = job.local ? [await desktopAttachments.import(job.path, job.local, refs)]
          : await desktopAttachments.downloadImages(job.path, job.text!, job.id, progress, refs)
        job.images = images.map(image => image.href)
        job.content = images.map(({ href, name }) => ({
          type: 'paragraph', content: [{ type: 'image', attrs: { src: href, alt: name } }],
        }))
      } else {
        const video = job.local ? await desktopAttachments.localVideo(job.path, job.local, job.id, (fraction) => {
          if (sequence === attempt) message.textContent = '正在转换为 MP4 ' + Math.floor(fraction * 100) + '%'
        }) : await desktopAttachments.downloadVideo(job.path, job.text!, job.id, progress)
        job.content = [videoParagraph(video)]
      }
      await minimumFeedback
      if (sequence === attempt && !await insertChecked() && sequence === attempt) pending(false)
    } catch (error) {
      await minimumFeedback
      if (sequence !== attempt) return
      const actions = [button('重试', () => void start(), true)]
      if (job.text) actions.push(button('插入原始链接', () => { if (!insert(true)) pending(true) }))
      show(String(error), 'error', ...actions)
    } finally {
      if (sequence === attempt) running = false
    }
  }
  const begin = (range: Range, text?: string) => {
    const source = documentPath()
    if (current || !source || !editor.isEditable) return false
    const job = { id: crypto.randomUUID(), path: source, text, local: undefined as string | undefined }
    current = job
    card.replaceChildren()
    anchor({ from: range.from, to: range.to, id: job.id })
    const { dialog: picker, body, footer } = createDialog({
      className: kind + '-picker', title: '插入' + label,
      description: isImage ? '粘贴图片直链或公开 X 图帖链接，或从本机选择图片' : '粘贴在线视频链接，或从本机选择视频文件', onClose: finish,
    })
    dialog = picker
    const { field, input, setError } = dialogField({
      label: label + '链接', icon: 'link', placeholder: isImage ? '粘贴图片或 X 帖子链接' : '粘贴 X 视频链接、视频直链或抖音分享文案', hint: '点击「插入」开始下载',
    })
    const confirm = dialogButton('插入', () => submit(input.value), 'primary')
    input.value = text ?? ''
    confirm.disabled = !input.value
    const submit = (value: string) => {
      if (current !== job || input.disabled) return
      const link = job.local ? undefined : sharedHttpsLink(value)
      if (!job.local && !link) { setError('未识别到 HTTPS 链接，请检查后重试'); input.focus(); return }
      job.text = link
      input.disabled = true
      local.disabled = true
      void start()
    }
    input.addEventListener('input', () => {
      job.local = undefined
      tileTitle.textContent = '选择本地文件'
      confirm.disabled = !input.value.trim()
    })
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) submit(input.value) }
    const separator = document.createElement('div')
    separator.className = 'ob-dialog-separator'
    separator.textContent = '或'
    const local = document.createElement('button')
    local.type = 'button'
    local.className = 'ob-file-tile'
    local.setAttribute('aria-label', '选择本地文件…')
    const tileText = document.createElement('span')
    tileText.className = 'ob-file-tile-text'
    const tileTitle = document.createElement('strong')
    tileTitle.textContent = '选择本地文件'
    const tileHint = document.createElement('small')
    tileHint.textContent = isImage ? 'PNG、JPEG、WebP、GIF 等图片格式' : 'MP4、MOV、WebM 直接插入，MKV、AVI 等格式自动转为 MP4'
    tileText.append(tileTitle, tileHint)
    local.append(icon(isImage ? 'image' : 'film'), tileText, icon('chevron'))
    local.onclick = async () => {
      try {
        const file = await open({ multiple: false, filters: [{ name: label, extensions: isImage ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS }] })
        if (current !== job) return
        if (typeof file !== 'string') return
        job.local = file
        input.value = ''
        setError()
        tileTitle.textContent = file.split(/[/\\]/).at(-1) ?? file
        confirm.disabled = false
        confirm.focus()
      } catch (e) {
        if (current !== job) return
        setError(String(e))
      }
    }
    body.append(field, separator, local)
    footer.append(dialogButton('取消', finish), confirm)
    picker.oncancel = event => { event.preventDefault(); finish() }
    picker.onclose = () => { picker.remove(); if (picker === dialog) dialog = undefined }
    document.body.append(picker)
    picker.showModal()
    input.focus()
    return true
  }
  return { begin, destroy() { finish(); editor.unregisterPlugin(key) } }
}
