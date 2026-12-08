import type { Editor, JSONContent, Range } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { open } from '@tauri-apps/plugin-dialog'
import { desktopAttachments, type DownloadProgress } from '../io/tauri'
import { withEditorScrollPreserved } from '../core/editorScroll'
import { blockInsertionRange, insertAttachmentBlocks } from '../core/blockCommands'
import { documentImageReferences } from '../core/attachmentLinks'
import { IMAGE_EXTENSIONS, sharedHttpsLink, xPhotoPost, xPostLink } from '../core/mediaLinks'
import { VIDEO_EXTENSIONS, videoParagraph } from '../core/video'
import { xArticleContent, xArticleImages } from '../core/xArticle'
import { createDialog, dialogButton, dialogField, icon } from './dialogKit'
import { openImageTray } from './imageTray'

interface Anchor extends Range { id: string }
type MediaKind = 'image' | 'video' | 'article'
const minimumFeedbackMs = 400

const button = (label: string, action: () => void, primary = false) =>
  dialogButton(label, action, primary ? 'primary' : 'secondary')

export function mediaInsertion(kind: MediaKind, editor: Editor, documentPath: () => string | null, tray: HTMLElement) {
  const key = new PluginKey<Anchor | null>('onebox-' + kind + '-import')
  const isImage = kind === 'image'
  const isArticle = kind === 'article'
  const label = isImage ? '图片' : isArticle ? '文章' : '视频'
  /** Shown after insertion, e.g. how many article parts were kept as plain text. */
  let notice = ''
  let current: { id: string; path: string; text?: string; local?: string; content?: JSONContent[]; checkedDoc?: typeof editor.state.doc; images?: string[]; staged?: boolean } | undefined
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
    // A picking tray's downloads live in a staging folder until committed; drop them.
    if (job?.staged) void desktopAttachments.discardStaged(job.id).catch(() => {})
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
  /** A dismissible tray notice after the job has finished. */
  const note = (text: string) => {
    message.textContent = text
    card.dataset.state = 'ready'
    card.replaceChildren(message, button('知道了', () => { if (!current) card.remove() }, true))
    tray.append(card)
    setTimeout(() => { if (!current) card.remove() }, 8000)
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
      // An article is long text: insert it as one undo step without selecting its cover.
      const ok = Array.isArray(content) ? isArticle
        ? editor.chain().insertContentAt(blockInsertionRange(editor.state.doc, range), content).run()
        : insertAttachmentBlocks(editor, range, content)
        : editor.commands.insertContentAt(range, content, { updateSelection: false })
      if (ok) {
        const message = !asLink && notice
        finish()
        editor.view.focus()
        if (message) note(message)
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
    show(job.local ? '正在导入本地' + label + '…' : isArticle ? '正在读取文章…' : '正在解析' + label + '链接…', 'busy')
    const minimumFeedback = new Promise<void>(resolve => setTimeout(resolve, minimumFeedbackMs))
    let step = ''
    const progress = ({ bytes, total, step: next }: DownloadProgress) => {
      if (sequence !== attempt) return
      if (next) {
        step = '正在下载配图 ' + next[0] + '/' + next[1]
        message.textContent = step
      } else if (bytes > 0) message.textContent = (step ? step + ' · ' : '') + (total
        ? (step ? '' : '正在下载 ') + Math.floor(bytes * 100 / total) + '%' : '已下载 ' + (bytes / 1048576).toFixed(1) + ' MB')
    }
    try {
      if (isArticle) {
        if (!job.content) {
          const doc = editor.state.doc
          job.checkedDoc = doc
          const article = await desktopAttachments.downloadXArticle(job.path, job.text!, job.id, progress, documentImageReferences(doc))
          const empty = doc.childCount <= 1 && !doc.textContent.trim()
          job.content = xArticleContent(article, editor.schema, empty)
          job.images = xArticleImages(article)
          notice = article.skipped ? '已插入，有 ' + article.skipped + ' 处内容未能识别，已按纯文本保留或略过' : ''
        }
      } else if (isImage) {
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
  /** Downloads every image behind a multi-image link into the picking tray, then inserts the picks. */
  const pick = async (link: string) => {
    const job = current
    if (!job || running) return
    job.text = link
    job.staged = true
    dialog?.close()
    const attempt = ++sequence
    const choice = await openImageTray({ id: job.id, text: link })
    if (sequence !== attempt || current !== job) return
    if (!choice) {
      // Cancelling the tray steps back to the link dialog: the staged images are
      // discarded, the insertion point and the link stay.
      const range = key.getState(editor.state)
      finish()
      if (range) begin({ from: range.from, to: range.to }, link)
      return
    }
    running = true
    show('正在插入 ' + choice.picks.length + ' 张图片…', 'busy')
    try {
      job.checkedDoc = editor.state.doc
      const images = await desktopAttachments.commitStaged(job.path, job.id, choice.picks, documentImageReferences(job.checkedDoc))
      job.staged = false
      job.images = images.map(image => image.href)
      const nodes: JSONContent[] = images.map(({ href, name }) => ({ type: 'image', attrs: { src: href, alt: name } }))
      // A grid is one paragraph of images separated by soft breaks, as 「组合为网格」 writes it.
      job.content = choice.grid
        ? [{ type: 'paragraph', content: nodes.flatMap((node, i) => i ? [{ type: 'text', text: '\n' }, node] : [node]) }]
        : nodes.map(node => ({ type: 'paragraph', content: [node] }))
      if (sequence === attempt && !await insertChecked() && sequence === attempt) pending(false)
    } catch (error) {
      if (sequence !== attempt) return
      job.staged = false
      show(String(error instanceof Error ? error.message : error), 'error')
    } finally {
      if (sequence === attempt) running = false
    }
  }
  const begin = (range: Range, text?: string) => {
    const source = documentPath()
    if (current || !source || !editor.isEditable) return false
    const job = { id: crypto.randomUUID(), path: source, text, local: undefined as string | undefined }
    current = job
    notice = ''
    card.replaceChildren()
    anchor({ from: range.from, to: range.to, id: job.id })
    const { dialog: picker, body, footer } = createDialog({
      className: kind + '-picker', title: '插入' + label,
      description: isArticle ? '粘贴公开 X 文章的帖子链接，正文和配图会下载到本地'
        : isImage ? '粘贴图片直链或公开 X 图帖链接，或从本机选择图片' : '粘贴在线视频链接，或从本机选择视频文件', onClose: finish,
    })
    dialog = picker
    const { field, input, setError } = dialogField({
      label: label + '链接', icon: 'link',
      placeholder: isArticle ? 'https://x.com/…/status/…' : isImage ? '粘贴图片或 X 帖子链接' : '粘贴 X 视频链接、视频直链或抖音分享文案',
      hint: isArticle ? '正文通过 FxTwitter 读取，失败时改用 X 官方接口' : '点击「插入」开始下载',
    })
    const confirm = dialogButton('插入', () => submit(input.value), 'primary')
    input.value = text ?? ''
    confirm.disabled = !input.value
    /** A multi-image link recognized below; confirming it opens the picking tray. */
    let trayFor: string | undefined
    const submit = (value: string) => {
      if (current !== job || input.disabled) return
      const link = job.local ? undefined : sharedHttpsLink(value)
      if (!job.local && !link) { setError('未识别到 HTTPS 链接，请检查后重试'); input.focus(); return }
      if (isArticle && !xPostLink(link!)) { setError('请粘贴 x.com 或 twitter.com 的帖子链接'); input.focus(); return }
      input.disabled = true
      local.disabled = true
      if (link && link === trayFor) { void pick(link); return }
      job.text = link
      void start()
    }
    // For X photo posts, look up how many photos there are and offer "this one" or picking from all.
    const hint = field.querySelector<HTMLElement>('.ob-field-hint')!
    const defaultHint = hint.textContent ?? ''
    const all = dialogButton('挑选全部', () => {
      const link = sharedHttpsLink(input.value)
      if (!link || current !== job || input.disabled) return
      input.disabled = true
      local.disabled = true
      void pick(link)
    }, 'secondary')
    all.style.display = 'none'
    let probe = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const recognize = (delay: number) => {
      const id = ++probe
      clearTimeout(timer)
      all.style.display = 'none'
      trayFor = undefined
      confirm.textContent = '插入'
      hint.textContent = defaultHint
      const link = sharedHttpsLink(input.value)
      if (!isImage || !link || !xPhotoPost(link)) return
      timer = setTimeout(async () => {
        hint.textContent = '正在识别帖子中的图片…'
        const info = await desktopAttachments.xPostPhotos(link).catch(() => null)
        if (id !== probe || current !== job || input.disabled) return
        hint.textContent = defaultHint
        if (!info || info.total < 2) return
        if (info.selected) {
          hint.textContent = '这条帖子共有 ' + info.total + ' 张图。回车只插入链接指向的这张，也可以下载全部后挑选'
          confirm.textContent = '只插入第 ' + info.selected + ' 张'
          all.textContent = '挑选全部 ' + info.total + ' 张…'
          all.style.display = ''
        } else {
          // A plain post link: picking is the main action.
          hint.textContent = '这条帖子共有 ' + info.total + ' 张图，下载后勾选要插入的'
          confirm.textContent = '挑选全部 ' + info.total + ' 张…'
          trayFor = link
        }
      }, delay)
    }
    input.addEventListener('input', () => {
      job.local = undefined
      tileTitle.textContent = '选择本地文件'
      confirm.disabled = !input.value.trim()
      recognize(300)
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
        recognize(0)
        setError()
        tileTitle.textContent = file.split(/[/\\]/).at(-1) ?? file
        confirm.disabled = false
        confirm.focus()
      } catch (e) {
        if (current !== job) return
        setError(String(e))
      }
    }
    if (isArticle) body.append(field)
    else body.append(field, separator, local)
    footer.append(dialogButton('取消', finish), all, confirm)
    if (input.value) recognize(0)
    picker.oncancel = event => { event.preventDefault(); finish() }
    picker.onclose = () => { picker.remove(); if (picker === dialog) dialog = undefined }
    document.body.append(picker)
    picker.showModal()
    input.focus()
    return true
  }
  return { begin, destroy() { finish(); editor.unregisterPlugin(key) } }
}
