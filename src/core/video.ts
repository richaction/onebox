import { t } from '../i18n'
import { explicitXMedia, sharedHttpsLink, youTubeVideo } from './mediaLinks'
import type { JSONContent } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Node } from '@tiptap/pm/model'
import { NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isRelativeResource, registerMediaTarget, type VideoActions } from './attachmentLinks'
import { OWN_INPUT_ATTRIBUTE } from './buttonClickTolerance'
import { imageWidthPercent, maxImageWidth, minImageWidth } from './markdownNodes'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import { bindResizeHandles } from './resizeHandles'
import type { ImageAsset, WatchImage } from './imageAssetCache'

export { OWN_INPUT_ATTRIBUTE }

/** Upright enough that a full-width row would mostly be empty. */
export const isTallVideo = (ratio: number) => ratio < 0.9

export interface VideoAttachment { caption?: boolean; animated?: boolean; href: string; name: string; poster?: string | null; widthPercent?: number | null }

/** Played as they are by WebKit. */
const NATIVE_VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm']
/** Converted to MP4 on import. */
const CONVERTED_VIDEO_EXTENSIONS = ['mkv', 'avi', 'flv', 'f4v', 'wmv', 'asf', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'vob', '3gp', 'ogv', 'rm', 'rmvb', 'divx']
export const VIDEO_EXTENSIONS = [...NATIVE_VIDEO_EXTENSIONS, ...CONVERTED_VIDEO_EXTENSIONS]

export function isVideoFile(path: string) {
  const name = path.split(/[/\\]/u).at(-1) ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 && VIDEO_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
}
const videoTitlePattern = /^onebox-(?:video|animation)(?: caption)?(?: width=(\d{2,3}(?:\.\d{1,2})?))?$/u
const videoLink = (node: Node) => node.marks.find(mark => mark.type.name === 'link' && videoTitlePattern.test(mark.attrs.title))
const videoLinkTitle = (width: number | null, animated = false, caption = false) =>
  (animated ? 'onebox-animation' : 'onebox-video') + (caption ? ' caption' : '') + (width === null ? '' : ` width=${width}`)

export function toggleAnimation(view: EditorView, pos: number) {
  const { state } = view
  const block = state.doc.nodeAt(pos)
  const asset = block && markedVideo(block)
  if (!view.editable || !asset) return
  const child = block!.firstChild!
  const mark = videoLink(child)!
  const from = pos + 1
  const to = from + child.nodeSize
  const title = videoLinkTitle(asset.widthPercent ?? null, !asset.animated, asset.caption)
  view.dispatch(closeHistory(state.tr.removeMark(from, to, mark)
    .addMark(from, to, mark.type.create({ ...mark.attrs, title }))))
}

/** Keep the original MP4 bytes. Playback behaves like an animated image. */
export function animationElement(doc: Document, name: string) {
  const media = doc.createElement('video')
  media.className = 'motion-image'
  media.defaultMuted = media.muted = true
  media.autoplay = media.loop = media.playsInline = true
  media.disablePictureInPicture = true
  media.draggable = false
  media.setAttribute('role', 'img')
  media.setAttribute('aria-label', name || t('Animated image'))
  return media
}

/** A single playback action, with no player skin, seeking or sound controls. */
export function motionToggle(media: HTMLVideoElement) {
  const button = media.ownerDocument.createElement('button')
  button.type = 'button'
  button.className = 'motion-toggle'
  const sync = () => {
    button.dataset.paused = String(media.paused)
    button.title = media.paused ? t('Play animation') : t('Pause animation')
    button.setAttribute('aria-label', button.title)
  }
  media.addEventListener('play', sync)
  media.addEventListener('pause', sync)
  button.onclick = event => {
    event.stopPropagation()
    if (media.paused) void media.play().catch(sync)
    else media.pause()
  }
  sync()
  return button
}

export function videoParagraph(asset: VideoAttachment): JSONContent {
  const marks = [{ type: 'link', attrs: { href: asset.href, title: videoLinkTitle(imageWidthPercent(asset.widthPercent), asset.animated, asset.caption) } }]
  const child = asset.poster
    ? { type: 'image', attrs: { src: asset.poster, alt: asset.name }, marks }
    : { type: 'text', text: asset.name || t('Video'), marks }
  return { type: 'paragraph', content: [child] }
}

export function markedVideo(node: Node): VideoAttachment | undefined {
  if (node.type.name !== 'paragraph' || node.childCount !== 1) return
  const child = node.firstChild!
  const mark = videoLink(child)
  if (!mark || !isRelativeResource(mark.attrs.href)) return
  const widthPercent = imageWidthPercent(Number(videoTitlePattern.exec(mark.attrs.title)?.[1]))
  const mode = {
    ...(mark.attrs.title.startsWith('onebox-animation') && { animated: true }),
    ...(mark.attrs.title.includes(' caption') && { caption: true }),
  }
  if (child.isText) return { ...mode, href: mark.attrs.href, name: child.textContent, widthPercent }
  if (child.type.name === 'image') return { ...mode, href: mark.attrs.href, name: child.attrs.alt, poster: child.attrs.src, widthPercent }
}

/**
 * Keeps a video a single block in editing. In the document it is a paragraph holding only its
 * cover, so without this a caret could enter it and Backspace on the next line would merge that
 * line's text into it, turning the video back into a plain linked image.
 */
export function videoBlockPlugin() {
  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        if ((event.key !== 'Backspace' && event.key !== 'Delete') || view.composing) return false
        const { selection } = view.state
        if (!(selection instanceof TextSelection) || !selection.empty) return false
        const $pos = selection.$from
        const block = $pos.parent
        if (!block.isTextblock || block.type.spec.code || markedVideo(block)) return false
        const depth = $pos.depth
        const container = $pos.node(depth - 1)
        const index = $pos.index(depth - 1)
        const backward = event.key === 'Backspace'
        if (backward ? $pos.parentOffset !== 0 : $pos.parentOffset !== block.content.size) return false
        const neighbor = backward ? (index > 0 ? container.child(index - 1) : null)
          : (index < container.childCount - 1 ? container.child(index + 1) : null)
        if (!neighbor || !markedVideo(neighbor)) return false
        // First press selects the video; the next one deletes it. An empty line is removed on the way.
        const tr = view.state.tr
        let videoPos = backward ? $pos.before(depth) - neighbor.nodeSize : $pos.after(depth)
        if (!block.content.size && container.childCount > 1) {
          tr.delete($pos.before(depth), $pos.after(depth))
          if (!backward) videoPos = $pos.before(depth)
        }
        view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, videoPos)).scrollIntoView())
        return true
      },
    },
    appendTransaction(transactions, _previous, state) {
      const { selection } = state
      if (!(selection instanceof TextSelection) || !selection.empty || !markedVideo(selection.$from.parent)) return
      const $pos = selection.$from
      const start = $pos.before()
      // After an edit such as inserting the video, continue writing below it; after moving into it, select it.
      if (transactions.some((tr) => tr.docChanged)) {
        const after = Selection.findFrom(state.doc.resolve($pos.after()), 1, true)
        if (after instanceof TextSelection) return state.tr.setSelection(after)
      }
      return state.tr.setSelection(NodeSelection.create(state.doc, start))
    },
  })
}

export function sharedVideoLink(text: string, automatic = false): string | undefined {
  const link = sharedHttpsLink(text)
  if (!link || !automatic) return link
  const url = new URL(link)
  const normalized = text.trim().replaceAll('\\:', ':')
  const standalone = /^https:\/\/[^\s<>"]+$/iu.test(normalized)
  if ((url.hostname === 'v.douyin.com' || /^(?:www\.)?(?:ies)?douyin\.com$/.test(url.hostname) && /\/video\/\d+/.test(url.pathname)) &&
      (standalone || normalized.includes('复制打开抖音'))) return link
  if (standalone && (explicitXMedia(url) === 'video' || youTubeVideo(link) || /\.(mp4|mov|webm)$/i.test(url.pathname))) return link
}

export const OMITTED_VIDEO_CONTROLS = 'media-fullscreen-button, media-pip-button, media-airplay-button, media-cast-button'
const OMITTED_VIDEO_SHORTCUTS = [
  'media-hotkey[action="toggleFullscreen"]',
  'media-hotkey[action="togglePictureInPicture"]',
  // Double-clicking the picture toggles fullscreen, and to tell a click from a double click the skin
  // delays every play/pause click by 200 ms. Without it a click plays or pauses at once.
  'media-gesture[type="doubletap"][region="center"]',
].join(', ')

/** Trims the packaged skin to the controls the editor uses, once it has rendered. */
function trimVideoSkin(skin: Element, alive: () => boolean, editorPlayback: boolean, frames = 60) {
  const root = skin.shadowRoot ?? skin
  if (!root.querySelector('media-play-button')) {
    if (frames > 0 && alive()) requestAnimationFrame(() => trimVideoSkin(skin, alive, editorPlayback, frames - 1))
    return
  }
  for (const element of root.querySelectorAll<HTMLElement & { disabled: boolean }>(OMITTED_VIDEO_SHORTCUTS)) element.disabled = true
  if (editorPlayback) {
    const mouseTap = root.querySelector<HTMLElement & { disabled: boolean }>('media-gesture[type="tap"][action="togglePaused"][pointer="mouse"]')
    if (mouseTap) mouseTap.disabled = true
  }
  // The skin keeps its controls in a shadow root, out of reach of the editor's stylesheet.
  if (skin.shadowRoot && !skin.shadowRoot.querySelector('style[data-onebox-trim]')) {
    const style = skin.ownerDocument.createElement('style')
    style.dataset.oneboxTrim = ''
    style.textContent = `${OMITTED_VIDEO_CONTROLS} { display: none !important; }`
    skin.shadowRoot.append(style)
  }
}

let playerModules: Promise<unknown> | undefined
// Load Video.js on first use so documents without videos do not pay for it.
const loadPlayer = () => playerModules ??= Promise.all([
  import('@videojs/html/video/player'),
  import('@videojs/html/video/skin'),
])

type VideoEditor = {
  view: EditorView
  getPos: () => number | undefined
  document?: string | null
  watchImage?: WatchImage
  /** Width divided by height, once the cover or the video's header is known. */
  onShape?: (ratio: number) => void
}

function bindVideoEditing(dom: HTMLElement, card: HTMLElement, frame: HTMLElement, asset: VideoAttachment,
  { view, getPos }: VideoEditor, togglePlayback: () => void) {
  const acceptsTap = (event: MouseEvent) => !view.composing && event.button === 0 && !event.defaultPrevented &&
    !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
  const disposeActivation = bindPreviewActivation(frame, {
    view: () => view,
    getPos,
    select: () => selectPreviewObject(view, getPos),
    preview: togglePlayback,
    previewOnFirstClick: true,
    acceptsTap: (event) => !event.composedPath().some(target => target instanceof Element &&
      target.matches('button, input, media-controls-content, media-controls-group, media-error-dialog, .media-popup')),
  })

  let savedWidth = asset.widthPercent ?? null
  // Widths are saved relative to the page, also while the video shares its line with others.
  const rowWidth = () => (dom.closest('.video-row-item')?.parentElement ?? dom).getBoundingClientRect().width
  const layoutWidth = () => {
    const available = rowWidth()
    return available ? Math.round(card.getBoundingClientRect().width * 100 / available) : maxImageWidth
  }
  const paint = (width: number | null) => {
    if (width === null) card.style.removeProperty('--editor-video-width')
    else {
      const cell = dom.getBoundingClientRect().width
      const scale = dom.closest('.video-row-item') && cell ? rowWidth() / cell : 1
      card.style.setProperty('--editor-video-width', `${width * scale}%`)
    }
    handles.paint(Math.max(minImageWidth, width ?? layoutWidth()))
  }
  const handles = bindResizeHandles(card, {
    className: 'editor-video-resize',
    label: asset.animated ? t('Animated image') : t('Video'),
    min: minImageWidth,
    max: maxImageWidth,
    // Resizable while playing too: the width changes in place and the player keeps going.
    editable: () => view.editable,
    acceptsTap,
    width: () => savedWidth ?? layoutWidth(),
    measureDrag: () => {
      const available = rowWidth()
      if (!available) return
      const start = savedWidth ?? layoutWidth()
      return delta => start + 100 * delta / available
    },
    paint,
    restore: () => paint(savedWidth),
    commit(width) {
      const pos = getPos()
      const node = pos === undefined ? null : view.state.doc.nodeAt(pos)
      const child = node && markedVideo(node) && node.firstChild
      const mark = child && videoLink(child)
      if (!view.editable || pos === undefined || !child || !mark || width === savedWidth) {
        paint(savedWidth)
        return
      }
      const from = pos + 1
      const to = from + child.nodeSize
      const tr = view.state.tr.removeMark(from, to, mark)
        .addMark(from, to, mark.type.create({ ...mark.attrs, title: videoLinkTitle(width, asset.animated, asset.caption) }))
      view.dispatch(closeHistory(tr))
    },
  })
  const observer = new ResizeObserver(() => {
    // Also when a resized video leaves a shared line: its width is then measured afresh.
    if (!card.hasAttribute('data-resizing')) paint(savedWidth)
  })
  observer.observe(card)
  paint(savedWidth)
  return {
    updateContent(next: Node) {
      const width = markedVideo(next)?.widthPercent ?? null
      if (width === savedWidth) return
      savedWidth = width
      paint(savedWidth)
    },
    destroy() {
      observer.disconnect()
      handles.destroy()
      disposeActivation()
    },
  }
}

export function videoPreview(doc: Document, asset: VideoAttachment, resolve: (href: string) => Promise<string>,
  context?: VideoEditor | Pick<VideoEditor, 'document' | 'watchImage'>) {
  const editor = context && 'view' in context ? context : undefined
  // Keep the centered card separate from the surrounding document whitespace.
  const dom = doc.createElement('figure')
  dom.className = 'document-video'
  dom.contentEditable = 'false'
  dom.setAttribute(OWN_INPUT_ATTRIBUTE, '')
  const card = doc.createElement('div')
  card.className = 'video-card'
  card.dataset.videoHref = asset.href
  const actions: { kind: 'video'; href: string } & VideoActions = { kind: 'video', href: asset.href }
  if (editor) {
    registerMediaTarget(card, actions, editor.getPos)
    actions.block = () => {
      const pos = editor.getPos()
      return pos === undefined ? undefined : editor.view.state.doc.nodeAt(pos)?.toJSON()
    }
  }
  const frame = doc.createElement('div')
  frame.className = 'video-frame'
  if (asset.animated) frame.classList.add('animation-frame')
  // Keeps the layout and shows the cover until the player is ready (or after it fails).
  const cover = doc.createElement('div')
  cover.className = 'video-cover'
  const status = doc.createElement('span')
  status.className = 'video-status'
  status.setAttribute('role', 'status')
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.className = 'video-retry'
  retry.textContent = t('Retry')
  retry.hidden = true
  frame.append(cover, status, retry)
  card.append(frame)
  dom.append(card)
  if (asset.caption && asset.name && editor) {
    const caption = doc.createElement('figcaption')
    caption.textContent = asset.name
    dom.append(caption)
  }

  let alive = true
  let attempt = 0
  let poster: string | undefined
  let player: HTMLElement | undefined
  let video: HTMLVideoElement | undefined
  let releaseCaptions: (() => void) | undefined
  const editing = editor && bindVideoEditing(dom, card, frame, asset, editor, () => {
    if (!video) return
    if (video.paused) void video.play().catch(() => {})
    else video.pause()
  })
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  const setStatus = (message = '') => { clearTimeout(slowTimer); status.textContent = message }
  const fit = (width: number, height: number) => {
    if (!width || !height) return
    dom.style.setProperty('--video-ratio', String(width / height))
    dom.toggleAttribute('data-tall', isTallVideo(width / height))
    editor?.onShape?.(width / height)
  }
  const stop = () => {
    if (!player) return
    releaseCaptions?.()
    releaseCaptions = undefined
    if (video) {
      video.onerror = video.onloadedmetadata = video.onplaying = null
      video.onplay = video.onpause = video.onended = null
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    frame.querySelector('.motion-toggle')?.remove()
    player.remove()
    player = video = undefined
    card.removeAttribute('data-playing')
  }
  const fail = () => {
    stop()
    setStatus(t('Video missing or unsupported on this system'))
    cover.hidden = false
    retry.hidden = false
  }
  const mount = async () => {
    const current = ++attempt
    retry.hidden = true
    setStatus()
    slowTimer = setTimeout(() => { status.textContent = t('Loading video…') }, 400)
    try {
      if (asset.animated) {
        const url = await resolve(asset.href)
        if (!alive || current !== attempt) return
        const media = animationElement(doc, asset.name)
        media.onloadedmetadata = () => fit(media.videoWidth, media.videoHeight)
        media.onplaying = () => {
          if (media !== video) return
          cover.hidden = true
          setStatus()
        }
        media.onerror = () => { if (media === video) fail() }
        player = video = media
        frame.prepend(media)
        frame.append(motionToggle(media))
        media.src = url
        setStatus()
        return
      }
      const [url] = await Promise.all([resolve(asset.href), loadPlayer()])
      if (!alive || current !== attempt) return
      const element = doc.createElement('video-player')
      if (poster) element.setAttribute('poster', poster)
      const skin = doc.createElement('video-skin')
      skin.className = 'video-skin'
      const media = doc.createElement('video')
      media.playsInline = true
      media.preload = 'metadata'
      media.setAttribute('aria-label', asset.name)
      media.onloadedmetadata = () => fit(media.videoWidth, media.videoHeight)
      media.onerror = () => { if (current === attempt) fail() }
      const syncPlayback = () => card.toggleAttribute('data-playing', !media.paused && !media.ended)
      media.onplay = media.onpause = media.onended = syncPlayback
      skin.append(media)
      element.append(skin)
      player = element
      video = media
      frame.prepend(element)
      trimVideoSkin(skin, () => alive && player === element, !!editor)
      // Assign the source after the player is connected so it observes the first load and its errors.
      media.src = url
      if (context && !editor) void media.play().catch(() => {})
      const path = context?.document
      if (path) void import('./videoCaptions').then(({ attachCaptions }) => {
        if (alive && video === media) releaseCaptions = attachCaptions(card, media, path, asset.href, editor ? actions : undefined)
      }).catch(() => { if (video === media) setStatus(t('Could not load captions')) })
      cover.hidden = true
      setStatus()
    } catch {
      if (alive && current === attempt) fail()
    }
  }
  retry.onclick = () => void mount()

  let posterImage: HTMLImageElement | undefined
  const showPoster = (url: string | undefined, cached?: ImageAsset) => {
    if (!alive) return
    poster = url
    posterImage?.remove()
    posterImage = undefined
    if (!url) {
      player?.removeAttribute('poster')
      return
    }
    player?.setAttribute('poster', url)
    const img = doc.createElement('img')
    posterImage = img
    img.alt = ''
    if (cached?.dimensions) fit(cached.dimensions.width, cached.dimensions.height)
    img.onload = () => {
      if (!alive || img !== posterImage || !img.naturalWidth || !img.naturalHeight) return
      if (cached) cached.dimensions = { width: img.naturalWidth, height: img.naturalHeight }
      fit(img.naturalWidth, img.naturalHeight)
    }
    img.onerror = () => img.remove()
    img.src = url
    cover.prepend(img)
  }
  let releasePoster: (() => void) | undefined
  if (asset.poster) {
    if (context?.watchImage) releasePoster = context.watchImage(asset.poster, context.document, image => showPoster(image?.url, image))
    else void resolve(asset.poster).then(url => showPoster(url)).catch(() => {})
  }
  // Gallery cards use posters. Defer the hidden editor's player until the editor is visible.
  let observer: ResizeObserver | undefined
  if (editor?.view.state.doc.attrs.gallery && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => {
      if (!alive || !dom.clientWidth) return
      observer?.disconnect()
      void mount()
    })
    observer.observe(dom)
  } else void mount()

  return {
    dom,
    updateContent: editing?.updateContent,
    // The player owns all input inside it, including Space and arrow keys for playback and seeking.
    stopEvent: (_event: Event) => true,
    destroy() { alive = false; attempt++; observer?.disconnect(); setStatus(); editing?.destroy(); stop(); releasePoster?.() },
  }
}
