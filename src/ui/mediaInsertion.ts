import { signIn, signInLabel, signInReason, signInSite } from './SiteLogin'
import type { Site } from '../io/siteSearch'
import { t } from '../i18n'
import type { Editor, JSONContent, Range } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { open } from '@tauri-apps/plugin-dialog'
import { desktopAttachments, type DownloadProgress, type VideoChoices } from '../io/tauri'
import { withEditorScrollPreserved } from '../core/editorScroll'
import { blockInsertionRange, endOfDocument, insertAttachmentBlocks } from '../core/blockCommands'
import { documentImageReferences } from '../core/attachmentLinks'
import { explicitXMedia, IMAGE_EXTENSIONS, sharedHttpsLink, xPhotoPost, xPostLink, youTubeVideo } from '../core/mediaLinks'
import { VIDEO_EXTENSIONS, videoParagraph } from '../core/video'
import { xArticleContent, xArticleImages } from '../core/xArticle'
import { createDialog, dialogButton, dialogField, icon } from './dialogKit'
import { openImageTray } from './imageTray'
import { imagePickerPreview } from './imagePickerPreview'
import { fileSize } from './mediaDetails'

interface Anchor extends Range { id: string }
type MediaKind = 'image' | 'video' | 'article'
const minimumFeedbackMs = 400

// A shared X animation uses the same /video/n URL as a regular video.
function xMotionCandidate(link?: string) {
  if (!link) return false
  const url = new URL(link)
  return explicitXMedia(url) === 'video' ||
    (url.hostname === 'video.twimg.com' && url.pathname.startsWith('/tweet_video/'))
}

const button = (label: string, action: () => void, primary = false) =>
  dialogButton(label, action, primary ? 'primary' : 'secondary')

export function mediaInsertion(kind: MediaKind, editor: Editor, documentPath: () => string | null, tray: HTMLElement,
  insertFiles?: (files: string[], range: Range | 'end') => void) {
  const key = new PluginKey<Anchor | null>('onebox-' + kind + '-import')
  const isImage = kind === 'image'
  const isArticle = kind === 'article'
  const label = isImage ? t('Image') : isArticle ? t('Article') : t('Video')
  /** Shown after insertion, e.g. how many article parts were kept as plain text. */
  let notice = ''
  type ImportJob = { id: string; path: string; append: boolean; animated?: boolean; caption?: string; text?: string; side?: number; local?: string; files?: string[]; content?: JSONContent[]; checkedDoc?: typeof editor.state.doc; images?: string[]; staged?: boolean; cachedStage?: string }
  let current: ImportJob | undefined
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
        return anchor && !state.doc.attrs.gallery ? DecorationSet.create(state.doc, [Decoration.widget(anchor.from, () => card,
          { key: anchor.id, side: -1, stopEvent: () => true, ignoreSelection: true })]) : null
      },
    },
    view() {
      return { update(view) {
        if (current && card.childNodes.length && (view.state.doc.attrs.gallery || !key.getState(view.state)) && card.parentElement !== tray) tray.append(card)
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
  const cancel = button(t('Cancel'), finish)
  /** Offers the sign-in that a failed step needs, then runs it again. */
  const signInAction = (site: Site, again: () => void) => button(signInLabel(site), () => {
    void signIn(site).then(ok => { if (ok) again() })
  }, true)
  const show = (text: string, state: 'busy' | 'ready' | 'error', ...actions: HTMLButtonElement[]) => {
    message.textContent = text
    card.dataset.state = state
    const footer = dialog?.open ? dialog.querySelector<HTMLElement>('.ob-dialog-footer') : null
    if (footer) footer.dataset.state = state
    const target = footer ?? card
    const buttons = footer && state === 'error' ? [cancel, ...actions.reverse()] : [...actions, cancel]
    target.replaceChildren(...(state === 'busy' ? [spinner] : []), message, ...buttons)
    if (!footer && (editor.state.doc.attrs.gallery || !key.getState(editor.state))) tray.append(card)
  }
  /** A dismissible tray notice after the job has finished. */
  const note = (text: string) => {
    message.textContent = text
    card.dataset.state = 'ready'
    card.replaceChildren(message, button(t('Got it'), () => { if (!current) card.remove() }, true))
    tray.append(card)
    setTimeout(() => { if (!current) card.remove() }, 8000)
  }
  const insert = (asLink: boolean, atCursor = false): boolean => {
    const job = current
    const path = documentPath()
    if (!job || !path || !editor.isEditable) return false
    // The gallery shares this scroller with the editor and hides its ProseMirror DOM.
    const surface = editor.view.dom.closest('.editor-scroll') ?? editor.view.dom
    if (!surface.getClientRects().length) return false
    // A renamed or neighboring document can explicitly reuse the same relative assets.
    const sameFolder = path.replace(/[^/\\]+$/, '') === job.path.replace(/[^/\\]+$/, '')
    const append = job.append || (isImage && !asLink)
    if (path !== job.path && !(atCursor && !append && (asLink || sameFolder))) return false
    const tracked = key.getState(editor.state)
    const range = append ? endOfDocument(editor.state.doc)
      : atCursor ? editor.state.selection : tracked?.id === job.id ? tracked : null
    if (!range) return false
    const href = job.text && sharedHttpsLink(job.text)
    const content = asLink && href ? { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }
      : job.content
    if (!content) return false
    return withEditorScrollPreserved(editor.view.dom, () => {
      // An article is long text: insert it as one undo step without selecting its cover.
      const ok = Array.isArray(content) ? isArticle
        ? editor.chain().insertContentAt(blockInsertionRange(editor.state.doc, range), content).run()
        : insertAttachmentBlocks(editor, range, content)
        : editor.commands.insertContentAt(range, append ? { type: 'paragraph', content: [content] } : content, { updateSelection: false })
      if (ok) {
        const message = !asLink && notice
        finish()
        if (!editor.state.doc.attrs.gallery) editor.view.focus()
        else if (append) requestAnimationFrame(() => {
          if (surface.isConnected && !editor.isDestroyed && path === documentPath() && editor.state.doc.attrs.gallery) {
            const grid = (isImage || job.animated || asLink) && surface.querySelector('.gallery-grid')
            if (grid && surface.querySelector('.gallery-videos')) grid.scrollIntoView({ block: 'end' })
            else surface.scrollTop = surface.scrollHeight
          }
        })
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
    const name = current?.path.split('/').at(-1) ?? t('Original document')
    const append = current?.append || (isImage && !asLink)
    show(asLink ? t('Choose where to insert the link') : t('{0} ready to insert', label), 'ready', button(append ? t('Append to end') : t('Insert at cursor'), async () => {
      try {
        if (!(asLink ? insert(true, true) : await insertChecked(true))) message.textContent = append ? t('Open “{0}”', name) : t('Open “{0}” or an editable document in the same folder', name)
      } catch (error) { message.textContent = String(error) }
    }, true))
  }
  const start = async () => {
    const job = current
    if (!job || running) return
    running = true
    const attempt = ++sequence
    show(job.local ? t('Importing local {0}…', label) : isArticle ? t('Loading article…') : t('Resolving {0} link…', label), 'busy')
    const minimumFeedback = new Promise<void>(resolve => setTimeout(resolve, minimumFeedbackMs))
    let step = ''
    const progress = ({ bytes, total, step: next }: DownloadProgress) => {
      if (sequence !== attempt) return
      if (next) {
        step = t('Downloading article images ') + next[0] + '/' + next[1]
        message.textContent = step
      } else if (bytes > 0) message.textContent = (step ? step + ' · ' : '') + (total
        ? (step ? '' : t('Downloading ')) + Math.floor(bytes * 100 / total) + '%' : t('Downloaded ') + (bytes / 1048576).toFixed(1) + ' MB')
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
          notice = article.skipped ? t('Inserted. ') + article.skipped + t(' sections could not be recognized and were kept as plain text or skipped.') : ''
        }
      } else if (isImage && !xMotionCandidate(job.text)) {
        job.checkedDoc = editor.state.doc
        const refs = documentImageReferences(job.checkedDoc)
        const cachedStage = job.cachedStage
        job.cachedStage = undefined
        const images = job.local ? [await desktopAttachments.import(job.path, job.local, refs)]
          : cachedStage ? await desktopAttachments.commitStaged(job.path, cachedStage, [0], refs)
          : await desktopAttachments.downloadImages(job.path, job.text!, job.id, progress, refs)
        job.images = images.map(image => image.href)
        job.content = images.map(({ href, name }) => ({
          type: 'paragraph', content: [{ type: 'image', attrs: { src: href, alt: name } }],
        }))
      } else {
        const video = job.local ? await desktopAttachments.localVideo(job.path, job.local, job.id, (fraction) => {
          if (sequence === attempt) message.textContent = t('Converting to MP4 ') + Math.floor(fraction * 100) + '%'
        }) : await desktopAttachments.downloadVideo(job.path, job.text!, job.id, progress, job.side)
        job.animated = video.animated
        job.content = [videoParagraph({
          ...video, caption: !!job.caption, name: job.caption || (video.poster ? '' : video.name),
        })]
      }
      await minimumFeedback
      if (sequence === attempt && !await insertChecked() && sequence === attempt) pending(false)
    } catch (error) {
      await minimumFeedback
      if (sequence !== attempt) return
      const site = signInSite(error)
      const actions = [site ? signInAction(site, () => void start()) : button(t('Retry'), () => void start(), true)]
      if (job.text) actions.push(button(t('Insert original link'), () => { if (!insert(true)) pending(true) }))
      show(site ? signInReason(site) : error instanceof Error ? error.message : String(error), 'error', ...actions)
    } finally {
      if (sequence === attempt) running = false
    }
  }
  /** Downloads every image behind a multi-image link into the picking tray, then inserts the picks. */
  const pick = async (link: string, initialIndex: number | null) => {
    const job = current
    if (!job || running) return
    job.text = link
    job.staged = true
    dialog?.close()
    const attempt = ++sequence
    const choice = await openImageTray({ id: job.id, text: link, initialIndex })
    if (sequence !== attempt || current !== job) return
    if (!choice) {
      // Cancelling the tray steps back to the link dialog: the staged images are
      // discarded, the insertion point and the link stay.
      const range = key.getState(editor.state)
      finish()
      if (job.append) begin('end', link)
      else if (range) begin({ from: range.from, to: range.to }, link)
      return
    }
    running = true
    show(t('Inserting images ({0})…', choice.picks.length), 'busy')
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
  const begin = (target: Range | 'end', text?: string) => {
    const source = documentPath()
    if (current || !source || !editor.isEditable) return false
    const range = target === 'end' ? endOfDocument(editor.state.doc) : target
    const job: ImportJob = { id: crypto.randomUUID(), path: source, append: target === 'end', text }
    current = job
    notice = ''
    card.replaceChildren()
    anchor({ from: range.from, to: range.to, id: job.id })
    const { dialog: picker, header, body, footer } = createDialog({
      className: kind + '-picker', title: t('Insert {0}', label),
      description: isArticle ? t('Paste a public X Article or long post link to import its text and images.')
        : isImage ? t('Paste a direct image URL, a public X post link or choose a local image') : undefined,
      onClose: finish,
    })
    // Open on the header, not the link field: no focus ring until the user clicks or tabs in.
    header.tabIndex = -1
    header.setAttribute('autofocus', '')
    dialog = picker
    const { field, input, setError } = dialogField({
      label: t('{0} URL', label), icon: 'link',
      placeholder: isArticle ? 'https://x.com/…/status/…' : isImage ? t('Paste an image URL or X post link') : t('Paste an X, YouTube or direct video URL, or Douyin share text'),
    })
    const preview = isArticle ? undefined : imagePickerPreview(isImage ? t('Preview of image to insert') : t('Video cover'))
    const original = dialogButton(t('Insert original link'), () => {
      const link = sharedHttpsLink(input.value)
      if (!link || current !== job || input.disabled || job.local) return
      job.text = link
      if (!insert(true)) pending(true)
    })
    original.className = 'media-link-original'
    field.classList.add('media-link-field')
    field.append(original)
    const confirm = dialogButton(t('Insert'), () => submit(input.value), 'primary')
    input.value = text ?? ''
    confirm.disabled = !input.value
    /** A multi-image link recognized below; confirming it opens the picking tray. */
    let trayFor: string | undefined
    let initialIndex: number | null = 0
    const caption = dialogField({ label: t('Caption (optional)'), icon: 'type', placeholder: t('Leave blank to hide') })
    const extra = document.createElement('details')
    extra.className = 'media-caption-option'
    const summary = document.createElement('summary')
    summary.textContent = t('Add caption')
    extra.append(summary, caption.field)
    extra.ontoggle = () => { if (extra.open) caption.input.focus() }
    caption.input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) submit(input.value) }
    // A video that comes in several sizes. The larger ones take long, and fill a cloud drive.
    const sizes = document.createElement('div')
    sizes.className = 'gallery-segment video-sizes'
    sizes.setAttribute('role', 'radiogroup')
    sizes.setAttribute('aria-label', t('Resolution'))
    sizes.hidden = true
    const offer = (choices?: VideoChoices) => {
      job.side = undefined
      sizes.replaceChildren()
      sizes.hidden = !choices || choices.sizes.length < 2
      if (!choices || sizes.hidden) return
      const mark = (side: number) => {
        job.side = side
        for (const option of sizes.querySelectorAll('button')) option.setAttribute('aria-checked', String(option.value === String(side)))
      }
      for (const { side, bytes } of choices.sizes) {
        const option = document.createElement('button')
        option.type = 'button'
        option.value = String(side)
        option.setAttribute('role', 'radio')
        const size = document.createElement('small')
        size.textContent = t('about {0}', fileSize(bytes))
        option.append(side + 'p', size)
        option.onclick = () => mark(side)
        sizes.append(option)
      }
      mark(choices.usual ?? choices.sizes[0].side)
    }
    const submit = (value: string) => {
      if (current !== job || input.disabled || confirm.disabled) return
      if (job.files) {
        // Several files go in one after another, as if they had been dropped on the document.
        const files = job.files
        const tracked = key.getState(editor.state)
        const range = job.append || !tracked ? 'end' : { from: tracked.from, to: tracked.to }
        finish()
        insertFiles?.(files, range)
        return
      }
      const link = job.local ? undefined : sharedHttpsLink(value)
      if (!job.local && !link) { setError(t('No HTTPS URL found. Check the link and try again.')); input.focus(); return }
      if (isArticle && !xPostLink(link!)) { setError(t('Paste a post link from x.com or twitter.com')); input.focus(); return }
      job.caption = caption.input.value.trim()
      caption.input.disabled = true
      original.remove()
      input.disabled = true
      local.disabled = true
      for (const option of sizes.querySelectorAll('button')) option.disabled = true
      if (link && link === trayFor) { void pick(link, initialIndex); return }
      // A direct-link preview contains the original; X previews use a smaller CDN rendition.
      if (isImage && link && !xPhotoPost(link) && !xMotionCandidate(link)) job.cachedStage = preview?.takeReady()
      job.text = link
      void start()
    }
    // For X photo posts, look up how many photos there are and offer "this one" or picking from all.
    const hint = field.querySelector<HTMLElement>('.ob-field-hint')!
    const defaultHint = hint.textContent ?? ''
    const all = dialogButton(t('Choose images'), () => {
      const link = sharedHttpsLink(input.value)
      if (!link || current !== job || input.disabled) return
      input.disabled = true
      local.disabled = true
      void pick(link, initialIndex)
    }, 'secondary')
    all.style.display = 'none'
    let probe = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const showType = (type: string) => {
      header.querySelector('.ob-dialog-title')!.textContent = t('Insert {0}', type)
      field.querySelector('.ob-field-label')!.textContent = t('{0} URL', type)
    }
    const recognize = (delay: number, retry = true) => {
      showType(label)
      extra.hidden = isImage && !xMotionCandidate(sharedHttpsLink(input.value))
      const id = ++probe
      preview?.clear()
      offer()
      clearTimeout(timer)
      all.style.display = 'none'
      trayFor = undefined
      initialIndex = 0
      confirm.textContent = t('Insert')
      hint.textContent = defaultHint
      const link = sharedHttpsLink(input.value)
      original.hidden = !link
      if (!preview || !link) return
      if (!isImage || xMotionCandidate(link)) {
        if (new URL(link).hostname === 'video.twimg.com' && xMotionCandidate(link)) {
          showType(t('Animated image'))
          return
        }
        if (!xPostLink(link) && !youTubeVideo(link) && !/(^|\.)(ies)?douyin\.com$/u.test(new URL(link).hostname)) return
        const active = () => id === probe && current === job && !input.disabled
        const failed = (message: string, detail = '') => {
          if (!active()) return
          // Retry transient HTTP and curl transport errors once, never a denial alone.
          if (retry && /HTTP (?:408|5\d\d)\b|\[(?:5|6|7|18|28|35|52|55|56|92)\]/u.test(detail)) {
            recognize(500, false)
            return
          }
          preview.clear()
          const reason = document.createElement('span')
          const site = signInSite(detail)
          if (site) {
            reason.textContent = signInReason(site)
            const access = document.createElement('button')
            access.type = 'button'
            access.className = 'video-cover-retry'
            access.textContent = signInLabel(site)
            access.onclick = () => void signIn(site).then(ok => { if (ok && active()) recognize(0) })
            hint.replaceChildren(reason, access)
            return
          }
          const codes = [...new Set(detail.match(/HTTP \d{3}/gu))]
          // Say what to do when there is more to it than a failed request.
          reason.textContent = detail && !codes.length && detail.length < 80 ? detail : [message, ...codes].join(' · ')
          reason.title = detail
          const again = document.createElement('button')
          again.type = 'button'
          again.className = 'video-cover-retry'
          again.textContent = t('Retry')
          again.onclick = () => { if (active()) recognize(0) }
          hint.replaceChildren(reason, again)
        }
        preview.element.textContent = t('Loading preview…')
        timer = setTimeout(async () => {
          if (!active()) return
          try {
            const finding = desktopAttachments.videoCover(link)
            let padded = false
            if (youTubeVideo(link)) {
              finding.catch(() => { /* Reported below, unless the video itself is not there. */ })
              const choices = await desktopAttachments.videoChoices(link)
              if (!active()) return
              offer(choices)
              padded = choices.wide
            }
            const cover = await finding
            if (!active()) return
            if (!cover) return failed(t('No video cover available'))
            if (new URL(cover).pathname.startsWith('/tweet_video_thumb/')) showType(t('Animated image'))
            else showType(t('Video'))
            // Smaller covers of a wide video come with black bars, which are cut off when it is inserted.
            preview.element.classList.toggle('cover-padded', padded && /\/(?:sd|hq)default\.jpg$/u.test(cover))
            preview.load(cover, undefined, (step, detail) =>
              failed(step === 'download' ? t('Cover download failed') : t('Could not display cover'), detail))
          } catch (error) {
            failed(t('Could not resolve video cover'), error instanceof Error ? error.message : String(error))
          }
        }, delay)
        return
      }
      const post = xPhotoPost(link)
      if (post) {
        confirm.disabled = true
        hint.textContent = t('Looking for images in this post…')
      }
      timer = setTimeout(async () => {
        if (id !== probe || current !== job || input.disabled) return
        if (!post) { void preview.load(link); return }
        let access: Site | undefined
        const info = await desktopAttachments.xPostPhotos(link).catch(error => { access = signInSite(error); return null })
        if (id !== probe || current !== job || input.disabled) return
        if (access) {
          const site = access
          const reason = document.createElement('span')
          reason.textContent = signInReason(site)
          const open = document.createElement('button')
          open.type = 'button'
          open.className = 'video-cover-retry'
          open.textContent = signInLabel(site)
          open.onclick = () => void signIn(site).then(ok => { if (ok && id === probe && current === job) recognize(0) })
          hint.replaceChildren(reason, open)
          return
        }
        confirm.disabled = false
        hint.textContent = defaultHint
        if (info?.thumbnail) {
          const large = new URL(info.thumbnail)
          large.searchParams.set('name', 'large')
          preview.load(info.thumbnail, large.href)
        } else preview.unavailable()
        if (!info) {
          // An unresolved bare post may contain several photos. Always let the user pick.
          if (!/\/photo\/\d+\/?$/u.test(new URL(link).pathname)) {
            confirm.textContent = t('Choose images')
            trayFor = link
          }
          return
        }
        if (info.total < 2) return
        initialIndex = info.initialIndex
        hint.textContent = t('Images in this post: {0}', info.total)

        if (info.selected) {
          confirm.textContent = t('Insert image #{0} only', info.selected)
          all.style.display = ''
        } else {
          // A plain post link: picking is the main action.
          confirm.textContent = t('Choose images')
          trayFor = link
        }
      }, delay)
    }
    input.addEventListener('input', event => {
      job.local = undefined
      job.files = undefined
      tileTitle.textContent = t('Choose local file')
      confirm.disabled = !input.value.trim()
      // A pasted link is complete. Only typing is worth waiting for.
      recognize(event instanceof InputEvent && event.inputType.startsWith('insertFrom') ? 0 : 300)
    })
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) submit(input.value) }
    const separator = document.createElement('div')
    separator.className = 'ob-dialog-separator'
    separator.textContent = t('or')
    const local = document.createElement('button')
    local.type = 'button'
    local.className = 'ob-file-tile'
    local.setAttribute('aria-label', t('Choose local file…'))
    const tileText = document.createElement('span')
    tileText.className = 'ob-file-tile-text'
    const tileTitle = document.createElement('strong')
    tileTitle.textContent = t('Choose local file')
    const tileHint = document.createElement('small')
    tileHint.textContent = isImage ? t('PNG, JPEG, WebP, GIF and more') : t('Insert MP4, MOV and WebM directly. Other formats including MKV and AVI convert to MP4.')
    tileText.append(tileTitle, tileHint)
    local.append(icon(isImage ? 'image' : 'film'), tileText, icon('chevron'))
    local.onclick = async () => {
      try {
        const picked = await open({ multiple: !!insertFiles, filters: [{ name: label, extensions: isImage ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS }] })
        if (current !== job) return
        const files = Array.isArray(picked) ? picked : picked ? [picked] : []
        const [file] = files
        if (!file) return
        job.files = files.length > 1 ? files : undefined
        job.local = job.files ? undefined : file
        input.value = ''
        recognize(0)
        setError()
        if (isImage && !job.files) preview?.show(desktopAttachments.stagedUrl(file))
        tileTitle.textContent = job.files ? t('{0} files selected', files.length) : file.split(/[/\\]/).at(-1) ?? file
        if (job.files) {
          // A caption belongs to one file. Each can get its own afterwards.
          extra.hidden = true
          confirm.textContent = t('Insert {0} files', files.length)
        }
        confirm.disabled = false
        confirm.focus()
      } catch (e) {
        if (current !== job) return
        setError(String(e))
      }
    }
    if (isArticle) body.append(field)
    else if (preview) body.append(field, preview.element, sizes, separator, local)
    else body.append(field, separator, local)
    if (!isArticle) body.append(extra)
    footer.append(dialogButton(t('Cancel'), finish), all, confirm)
    recognize(0)
    picker.oncancel = event => { event.preventDefault(); finish() }
    picker.onclose = () => {
      clearTimeout(timer)
      ++probe
      preview?.clear()
      picker.remove()
      if (picker === dialog) dialog = undefined
    }
    document.body.append(picker)
    picker.showModal()
    return true
  }
  return { begin, destroy() { finish(); editor.unregisterPlugin(key) } }
}
