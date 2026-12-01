import type { Editor, Range } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { open } from '@tauri-apps/plugin-dialog'
import { desktopAttachments } from '../io/tauri'
import { blockInsertionRange } from '../core/blockCommands'
import { sharedVideoLink, VIDEO_EXTENSIONS, videoParagraph, type VideoAttachment } from '../core/video'

interface Anchor extends Range { id: string }
const key = new PluginKey<Anchor | null>('onebox-video-import')

function button(label: string, action: () => void) {
  const el = document.createElement('button')
  el.type = 'button'
  el.textContent = label
  el.onclick = action
  return el
}

export function videoInsertion(editor: Editor, documentPath: () => string | null, tray: HTMLElement) {
  let current: { id: string; path: string; text?: string; local?: string; asset?: VideoAttachment } | undefined
  let dialog: HTMLDialogElement | undefined
  let sequence = 0
  const message = document.createElement('span')
  message.setAttribute('role', 'status')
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
    if (job?.text || job?.local) void desktopAttachments.cancelVideo(job.id).catch(() => {})
    if (!editor.isDestroyed) anchor(null)
    dialog?.close()
    card.remove()
  }
  const cancel = button('取消', finish)
  const show = (text: string, ...actions: HTMLButtonElement[]) => {
    message.textContent = text
    card.replaceChildren(message, ...actions, cancel)
    if (!key.getState(editor.state)) tray.append(card)
  }
  const insert = (asLink: boolean, atCursor = false): boolean => {
    const job = current
    const path = documentPath()
    if (!job || !path || !editor.isEditable || !editor.view.dom.getClientRects().length) return false
    // A renamed or neighboring document can explicitly reuse the same relative assets.
    const sameFolder = path.slice(0, path.lastIndexOf('/')) === job.path.slice(0, job.path.lastIndexOf('/'))
    if (path !== job.path && !(atCursor && (asLink || sameFolder))) return false
    const range = atCursor ? editor.state.selection : key.getState(editor.state)
    if (!range || !atCursor && key.getState(editor.state)?.id !== job.id) return false
    const href = job.text && sharedVideoLink(job.text)
    const content = asLink && href ? { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }
      : job.asset && videoParagraph(job.asset)
    if (!content) return false
    // Preserve the reader's current selection while an asynchronous download finishes.
    const target = asLink ? { from: range.from, to: range.to } : blockInsertionRange(editor.state.doc, range)
    const ok = editor.commands.insertContentAt(target, content, { updateSelection: false })
    if (ok) finish()
    return ok
  }
  const pending = (asLink: boolean) => {
    const name = current?.path.split('/').at(-1) ?? '原文档'
    show(asLink ? '请选择链接的插入位置' : '视频已下载，待插入', button('插入到光标处', () => {
      if (!insert(asLink, true)) message.textContent = '请打开「' + name + '」或同目录的可编辑文档'
    }))
  }
  const start = async () => {
    const job = current
    if (!job) return
    const attempt = ++sequence
    show(job.local ? '正在导入本地视频…' : '正在解析视频链接…')
    try {
      job.asset = job.local ? await desktopAttachments.localVideo(job.path, job.local, job.id, (fraction) => {
          if (sequence === attempt) message.textContent = '正在转换为 MP4 ' + Math.floor(fraction * 100) + '%'
        })
        : await desktopAttachments.downloadVideo(job.path, job.text!, job.id, ({ bytes, total }) => {
          if (sequence === attempt && bytes > 0) message.textContent = total
            ? '正在下载 ' + Math.floor(bytes * 100 / total) + '%' : '已下载 ' + (bytes / 1048576).toFixed(1) + ' MB'
        })
      if (sequence === attempt && !insert(false)) pending(false)
    } catch (error) {
      if (sequence !== attempt) return
      const actions = [button('重试', () => void start())]
      if (job.text) actions.push(button('插入原始链接', () => { if (!insert(true)) pending(true) }))
      show(String(error), ...actions)
    }
  }
  const begin = (range: Range, text?: string) => {
    const source = documentPath()
    if (current || !source || !editor.isEditable) return false
    const job = { id: crypto.randomUUID(), path: source, text, local: undefined as string | undefined }
    current = job
    anchor({ from: range.from, to: range.to, id: job.id })
    if (text) { void start(); return true }
    const picker = document.createElement('dialog')
    dialog = picker
    picker.className = 'video-picker'
    picker.setAttribute('aria-label', '插入视频')
    const title = document.createElement('strong')
    title.textContent = '插入视频'
    const input = document.createElement('input')
    input.placeholder = '粘贴视频链接或抖音分享文案'
    input.setAttribute('aria-label', '视频链接')
    const submit = (value: string) => {
      if (!sharedVideoLink(value)) { input.setCustomValidity('请输入一条 HTTPS 视频链接'); input.reportValidity(); return }
      job.text = value
      picker.close()
      void start()
    }
    input.oninput = () => input.setCustomValidity('')
    input.onpaste = event => {
      const value = event.clipboardData?.getData('text/plain')
      if (value && sharedVideoLink(value)) { event.preventDefault(); submit(value) }
    }
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) submit(input.value) }
    const local = button('选择本地文件…', async () => {
      picker.close()
      try {
        const file = await open({ multiple: false, filters: [{ name: '视频', extensions: VIDEO_EXTENSIONS }] })
        if (current !== job) return
        if (typeof file !== 'string') { finish(); return }
        job.local = file
        void start()
      } catch (e) { if (current === job) show(String(e)) }
    })
    const actions = document.createElement('div')
    actions.append(local, button('取消', finish), button('插入链接视频', () => submit(input.value)))
    picker.append(title, input, actions)
    picker.oncancel = event => { event.preventDefault(); finish() }
    picker.onclose = () => { picker.remove(); if (picker === dialog) dialog = undefined }
    document.body.append(picker)
    picker.showModal()
    input.focus()
    return true
  }
  return { begin, destroy() { finish(); editor.unregisterPlugin(key) } }
}
