import { explicitXMedia, sharedHttpsLink } from './mediaLinks'
import type { JSONContent } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Node } from '@tiptap/pm/model'
import { NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isRelativeResource, registerMediaTarget } from './attachmentLinks'
import { OWN_INPUT_ATTRIBUTE } from './buttonClickTolerance'
import { imageWidthPercent, maxImageWidth, minImageWidth } from './markdownNodes'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import { bindResizeHandles } from './resizeHandles'
import type { ImageAsset, WatchImage } from './imageAssetCache'

export { OWN_INPUT_ATTRIBUTE }

export interface VideoAttachment { href: string; name: string; poster?: string | null; widthPercent?: number | null }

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
const videoTitle = 'onebox-video'
const videoTitlePattern = /^onebox-video(?: width=(\d{2,3}(?:\.\d{1,2})?))?$/u
const videoLink = (node: Node) => node.marks.find(mark => mark.type.name === 'link' && videoTitlePattern.test(mark.attrs.title))
const videoLinkTitle = (width: number | null) => width === null ? videoTitle : `${videoTitle} width=${width}`

export function videoParagraph(asset: VideoAttachment): JSONContent {
  const marks = [{ type: 'link', attrs: { href: asset.href, title: videoLinkTitle(imageWidthPercent(asset.widthPercent)) } }]
  const child = asset.poster
    ? { type: 'image', attrs: { src: asset.poster, alt: asset.name }, marks }
    : { type: 'text', text: asset.name || '视频', marks }
  return { type: 'paragraph', content: [child] }
}

export function markedVideo(node: Node): VideoAttachment | undefined {
  if (node.type.name !== 'paragraph' || node.childCount !== 1) return
  const child = node.firstChild!
  const mark = videoLink(child)
  if (!mark || !isRelativeResource(mark.attrs.href)) return
  const widthPercent = imageWidthPercent(Number(videoTitlePattern.exec(mark.attrs.title)?.[1]))
  if (child.isText) return { href: mark.attrs.href, name: child.textContent, widthPercent }
  if (child.type.name === 'image') return { href: mark.attrs.href, name: child.attrs.alt, poster: child.attrs.src, widthPercent }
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
  if (standalone && (explicitXMedia(url) === 'video' || /\.(mp4|mov|webm)$/i.test(url.pathname))) return link
}

export const OMITTED_VIDEO_CONTROLS = 'media-pip-button, media-airplay-button, media-cast-button'
const OMITTED_VIDEO_SHORTCUTS = [
  'media-hotkey[action="toggleFullscreen"]',
  'media-hotkey[action="togglePictureInPicture"]',
  // Double-clicking the picture toggles fullscreen, and to tell a click from a double click the skin
  // delays every play/pause click by 200 ms. Without it a click plays or pauses at once.
  'media-gesture[type="doubletap"][region="center"]',
].join(', ')

/** Trims the packaged skin to the controls the editor uses, once it has rendered. */
function trimVideoSkin(skin: Element, alive: () => boolean, editorPlayback: boolean, fullscreen: HTMLButtonElement, frames = 60) {
  const root = skin.shadowRoot ?? skin
  if (!root.querySelector('media-play-button')) {
    if (frames > 0 && alive()) requestAnimationFrame(() => trimVideoSkin(skin, alive, editorPlayback, fullscreen, frames - 1))
    return
  }
  // The stock action targets the skin alone and would leave our captions outside fullscreen.
  const stock = root.querySelector('media-fullscreen-button')
  if (stock) {
    fullscreen.className = stock.className
    fullscreen.replaceChildren(...Array.from(stock.children, icon => icon.cloneNode(false)))
    if (stock.nextElementSibling?.matches('media-tooltip')) stock.nextElementSibling.remove()
    stock.replaceWith(fullscreen)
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
}

function bindVideoEditing(dom: HTMLElement, card: HTMLElement, frame: HTMLElement, asset: VideoAttachment,
  { view, getPos }: VideoEditor, togglePlayback: () => void) {
  const acceptsTap = (event: MouseEvent) => !view.composing && event.button === 0 && !event.defaultPrevented &&
    !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
  const disposeActivation = bindPreviewActivation(frame, {
    view: () => view,
    getPos,
    select: () => { if (!card.hasAttribute('data-fullscreen')) selectPreviewObject(view, getPos) },
    preview: togglePlayback,
    previewOnFirstClick: true,
    acceptsTap: (event) => !event.composedPath().some(target => target instanceof Element &&
      target.matches('button, input, media-controls-content, media-controls-group, media-error-dialog, .media-popup')),
  })

  let savedWidth = asset.widthPercent ?? null
  const rowWidth = () => dom.getBoundingClientRect().width
  const layoutWidth = () => {
    const available = rowWidth()
    return available ? Math.round(card.getBoundingClientRect().width * 100 / available) : maxImageWidth
  }
  const paint = (width: number | null) => {
    if (width === null) card.style.removeProperty('--editor-video-width')
    else card.style.setProperty('--editor-video-width', `${width}%`)
    handles.paint(Math.max(minImageWidth, width ?? layoutWidth()))
  }
  const handles = bindResizeHandles(card, {
    className: 'editor-video-resize',
    label: '视频',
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
        .addMark(from, to, mark.type.create({ ...mark.attrs, title: videoLinkTitle(width) }))
      view.dispatch(closeHistory(tr))
    },
  })
  const observer = new ResizeObserver(() => {
    if (savedWidth === null && !card.hasAttribute('data-resizing')) paint(null)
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
  editor?: VideoEditor) {
  // Keep the centered card separate from the surrounding document whitespace.
  const dom = doc.createElement('figure')
  dom.className = 'document-video'
  dom.contentEditable = 'false'
  dom.setAttribute(OWN_INPUT_ATTRIBUTE, '')
  const card = doc.createElement('div')
  card.className = 'video-card'
  card.dataset.videoHref = asset.href
  if (editor) registerMediaTarget(card, { kind: 'video', href: asset.href }, editor.getPos)
  const frame = doc.createElement('div')
  frame.className = 'video-frame'
  // Keeps the layout and shows the cover until the player is ready (or after it fails).
  const cover = doc.createElement('div')
  cover.className = 'video-cover'
  const status = doc.createElement('span')
  status.className = 'video-status'
  status.setAttribute('role', 'status')
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.className = 'video-retry'
  retry.textContent = '重试'
  retry.hidden = true
  frame.append(cover, status, retry)
  card.append(frame)
  dom.append(card)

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
  const fullscreen = doc.createElement('button')
  fullscreen.type = 'button'
  const syncFullscreen = () => {
    const active = doc.fullscreenElement === card
    card.toggleAttribute('data-fullscreen', active)
    fullscreen.toggleAttribute('data-fullscreen', active)
    fullscreen.title = active ? '退出全屏' : '全屏'
    fullscreen.setAttribute('aria-label', fullscreen.title)
  }
  card.addEventListener('fullscreenchange', syncFullscreen)
  syncFullscreen()
  fullscreen.onclick = async () => {
    try {
      if (doc.fullscreenElement === card) await doc.exitFullscreen()
      else await card.requestFullscreen()
    } catch {
      setStatus('无法切换全屏')
      slowTimer = setTimeout(() => setStatus(), 2500)
    }
  }
  const fit = (width: number, height: number) => {
    if (width && height) dom.style.setProperty('--video-ratio', String(width / height))
  }
  const stop = () => {
    if (!player) return
    releaseCaptions?.()
    releaseCaptions = undefined
    if (video) {
      video.onerror = video.onloadedmetadata = null
      video.onplay = video.onpause = video.onended = null
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    player.remove()
    player = video = undefined
    card.removeAttribute('data-playing')
  }
  const fail = () => {
    stop()
    setStatus('视频缺失或当前系统无法播放')
    cover.hidden = false
    retry.hidden = false
  }
  const mount = async () => {
    const current = ++attempt
    retry.hidden = true
    setStatus()
    slowTimer = setTimeout(() => { status.textContent = '正在加载视频…' }, 400)
    try {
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
      trimVideoSkin(skin, () => alive && player === element, !!editor, fullscreen)
      // Assign the source after the player is connected so it observes the first load and its errors.
      media.src = url
      const path = editor?.document
      if (path) void import('./videoCaptions').then(({ attachCaptions }) => {
        if (alive && video === media) releaseCaptions = attachCaptions(card, media, path, asset.href)
      }).catch(() => { if (video === media) setStatus('字幕组件加载失败') })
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
    if (editor?.watchImage) releasePoster = editor.watchImage(asset.poster, editor.document, image => showPoster(image?.url, image))
    else void resolve(asset.poster).then(url => showPoster(url)).catch(() => {})
  }
  void mount()

  return {
    dom,
    updateContent: editing?.updateContent,
    // The player owns all input inside it, including Space and arrow keys for playback and seeking.
    stopEvent: (_event: Event) => true,
    destroy() { alive = false; attempt++; setStatus(); editing?.destroy(); stop(); releasePoster?.() },
  }
}
