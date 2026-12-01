import type { JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { isRelativeResource } from './attachmentLinks'
import { OWN_INPUT_ATTRIBUTE } from './buttonClickTolerance'

export { OWN_INPUT_ATTRIBUTE }

export interface VideoAttachment { href: string; name: string; poster?: string | null }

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

export function videoParagraph(asset: VideoAttachment): JSONContent {
  const marks = [{ type: 'link', attrs: { href: asset.href, title: videoTitle } }]
  const child = asset.poster
    ? { type: 'image', attrs: { src: asset.poster, alt: asset.name }, marks }
    : { type: 'text', text: asset.name || '视频', marks }
  return { type: 'paragraph', content: [child] }
}

export function markedVideo(node: Node): VideoAttachment | undefined {
  if (node.type.name !== 'paragraph' || node.childCount !== 1) return
  const child = node.firstChild!
  const mark = child.marks.find(m => m.type.name === 'link' && m.attrs.title === videoTitle)
  if (!mark || !isRelativeResource(mark.attrs.href)) return
  if (child.isText) return { href: mark.attrs.href, name: child.textContent }
  if (child.type.name === 'image') return { href: mark.attrs.href, name: child.attrs.alt, poster: child.attrs.src }
}

export function sharedVideoLink(text: string, automatic = false): string | undefined {
  const normalized = text.trim().replaceAll('\\:', ':')
  const links = normalized.match(/https?:\/\/[^\s<>"]+/gi)
  if (links?.length !== 1) return
  try {
    const url = new URL(links[0].replace(/[。，！）】]+$/u, ''))
    if (url.protocol !== 'https:') return
    if (!automatic) return url.href
    if ((url.hostname === 'v.douyin.com' || /^(?:www\.)?(?:ies)?douyin\.com$/.test(url.hostname) && /\/video\/\d+/.test(url.pathname)) &&
        (normalized === links[0] || normalized.includes('复制打开抖音'))) return url.href
    if (normalized === links[0] && /\.(mp4|mov|webm)$/i.test(url.pathname)) return url.href
  } catch { return }
}

// Not needed in the editor for now: fullscreen, picture-in-picture and casting (AirPlay / Google Cast).
export const OMITTED_VIDEO_CONTROLS = 'media-fullscreen-button, media-pip-button, media-airplay-button, media-cast-button'
const OMITTED_VIDEO_SHORTCUTS = [
  'media-hotkey[action="toggleFullscreen"]',
  'media-hotkey[action="togglePictureInPicture"]',
  // Double-clicking the picture toggles fullscreen, and to tell a click from a double click the skin
  // delays every play/pause click by 200 ms. Without it a click plays or pauses at once.
  'media-gesture[type="doubletap"][region="center"]',
].join(', ')

/** Trims the packaged skin to the controls the editor uses, once it has rendered. */
function trimVideoSkin(skin: Element, alive: () => boolean, frames = 60) {
  const root = skin.shadowRoot ?? skin
  if (!root.querySelector('media-play-button')) {
    if (frames > 0 && alive()) requestAnimationFrame(() => trimVideoSkin(skin, alive, frames - 1))
    return
  }
  for (const element of root.querySelectorAll<HTMLElement & { disabled: boolean }>(OMITTED_VIDEO_SHORTCUTS)) element.disabled = true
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

export function videoPreview(doc: Document, asset: VideoAttachment, resolve: (href: string) => Promise<string>, open?: (href: string) => void) {
  const dom = doc.createElement('figure')
  dom.className = 'document-video'
  dom.contentEditable = 'false'
  dom.setAttribute(OWN_INPUT_ATTRIBUTE, '')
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
  const external = doc.createElement('button')
  external.type = 'button'
  external.className = 'video-open'
  external.textContent = '打开文件'
  external.hidden = true
  external.onclick = () => open?.(asset.href)
  dom.append(cover, status, retry, external)

  let alive = true
  let attempt = 0
  let poster: string | undefined
  let player: HTMLElement | undefined
  let video: HTMLVideoElement | undefined
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  const setStatus = (message = '') => { clearTimeout(slowTimer); status.textContent = message }
  const fit = (width: number, height: number) => {
    if (width && height) dom.style.setProperty('--video-ratio', String(width / height))
  }
  const stop = () => {
    if (!player) return
    if (video) {
      video.onerror = video.onloadedmetadata = null
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    player.remove()
    player = video = undefined
  }
  const fail = () => {
    stop()
    setStatus('视频缺失或当前系统无法播放')
    cover.hidden = false
    retry.hidden = false
    external.hidden = !open
  }
  const mount = async () => {
    const current = ++attempt
    retry.hidden = external.hidden = true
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
      skin.append(media)
      element.append(skin)
      player = element
      video = media
      dom.prepend(element)
      trimVideoSkin(skin, () => alive && player === element)
      // Assign the source after the player is connected so it observes the first load and its errors.
      media.src = url
      cover.hidden = true
      setStatus()
    } catch {
      if (alive && current === attempt) fail()
    }
  }
  retry.onclick = () => void mount()

  if (asset.poster) void resolve(asset.poster).then(url => {
    if (!alive) return
    poster = url
    player?.setAttribute('poster', url)
    const img = doc.createElement('img')
    img.alt = ''
    img.onload = () => fit(img.naturalWidth, img.naturalHeight)
    img.onerror = () => img.remove()
    img.src = url
    cover.prepend(img)
  }).catch(() => {})
  void mount()

  return {
    dom,
    // The player owns all input inside it, including Space and arrow keys for playback and seeking.
    stopEvent: (_event: Event) => true,
    destroy() { alive = false; attempt++; setStatus(); stop() },
  }
}
