import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { isVideoFile, OMITTED_VIDEO_CONTROLS, OWN_INPUT_ATTRIBUTE, videoPreview } from '../src/core/video'
import { afterUiEvent } from './uiEvents'

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.restoreAllMocks()
})

const resolve = vi.fn(async (href: string) => 'asset://localhost/' + href)

it('plays a document video in a Video.js player and recovers from a load error', async () => {
  const preview = videoPreview(document, { href: 'assets/clip.mp4', name: '片段', poster: 'assets/cover.png' }, resolve)
  document.body.append(preview.dom)
  cleanup = () => { preview.destroy(); preview.dom.remove() }

  const video = await vi.waitFor(() => {
    const video = preview.dom.querySelector<HTMLVideoElement>('video-player video-skin video')
    expect(video?.getAttribute('src')).toBe('asset://localhost/assets/clip.mp4')
    return video!
  })
  await vi.waitFor(() => expect(preview.dom.querySelector('video-player')?.getAttribute('poster')).toBe('asset://localhost/assets/cover.png'))
  expect(preview.dom.hasAttribute(OWN_INPUT_ATTRIBUTE)).toBe(true)
  // The stock shortcuts target the inner skin and would leave the captions behind.
  await vi.waitFor(() => {
    const skin = preview.dom.querySelector('video-skin')!
    const root = skin.shadowRoot ?? skin
    expect(root.querySelector('media-play-button')).toBeTruthy()
    for (const selector of ['media-hotkey[keys="f"]', 'media-hotkey[keys="i"]', 'media-gesture[type="doubletap"][region="center"]']) {
      expect(root.querySelector<HTMLElement & { disabled: boolean }>(selector)?.disabled, selector).toBe(true)
    }
    expect(root.querySelector<HTMLElement & { disabled: boolean }>('media-hotkey[keys="k"]')?.disabled).toBe(false)
    if (skin.shadowRoot) expect(skin.shadowRoot.querySelector('style[data-onebox-trim]')?.textContent).toContain(OMITTED_VIDEO_CONTROLS)
    for (const name of ['pip', 'airplay', 'cast']) expect(OMITTED_VIDEO_CONTROLS).toContain(`media-${name}-button`)
    expect(root.querySelector('button.media-fullscreen-button')).toBeTruthy()
  })
  // Playback keys belong to the player, not the editor.
  expect(preview.stopEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))).toBe(true)

  video.dispatchEvent(new Event('error'))
  expect(preview.dom.querySelector('video-player')).toBeNull()
  expect(preview.dom.querySelector('.video-status')?.textContent).toBe('视频缺失或当前系统无法播放')
  const retry = preview.dom.querySelector<HTMLButtonElement>('.video-retry')!
  expect(retry.hidden).toBe(false)

  retry.click()
  await vi.waitFor(() => expect(preview.dom.querySelector('video-player video')).toBeTruthy())
  expect(retry.hidden).toBe(true)
})

it('takes the complete video card fullscreen and exits without replacing the player', async () => {
  const preview = videoPreview(document, { href: 'assets/clip.mp4', name: '片段' }, resolve)
  document.body.append(preview.dom)
  const card = preview.dom.querySelector<HTMLElement>('.video-card')!
  let active: HTMLElement | null = null
  const change = (target: HTMLElement | null) => {
    active = target
    card.dispatchEvent(new Event('fullscreenchange'))
  }
  const previous = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
  const exit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen')
  cleanup = () => {
    preview.destroy()
    preview.dom.remove()
    if (previous) Object.defineProperty(document, 'fullscreenElement', previous)
    else Reflect.deleteProperty(document, 'fullscreenElement')
    if (exit) Object.defineProperty(document, 'exitFullscreen', exit)
    else Reflect.deleteProperty(document, 'exitFullscreen')
  }
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => active })
  document.exitFullscreen = async () => change(null)
  card.requestFullscreen = async () => change(card)
  const button = await vi.waitFor(() => {
    const skin = card.querySelector('video-skin')
    const button = (skin?.shadowRoot ?? skin)?.querySelector<HTMLButtonElement>('button.media-fullscreen-button')
    expect(button?.title).toBe('全屏')
    return button!
  })
  const media = card.querySelector('video')!
  media.currentTime = 8
  button.click()
  expect(document.fullscreenElement).toBe(card)
  expect(button.title).toBe('退出全屏')
  button.click()
  expect(document.fullscreenElement).toBeNull()
  expect(card.hasAttribute('data-fullscreen')).toBe(false)
  expect(card.querySelector('video')).toBe(media)
  expect(media.currentTime).toBe(8)
})

it('never discards a click inside the player as a stale editor click', async () => {
  const scrollRoot = document.body.appendChild(document.createElement('div'))
  const element = scrollRoot.appendChild(document.createElement('div'))
  const handle: EditorHandle = createEditor({
    element, scrollRoot, onUpdate() {}, resolveVideo: resolve,
    markdown: '开头\n\n[![封面](assets/cover.png)](assets/clip.mp4 "onebox-video")\n\n结尾',
  })
  cleanup = () => { handle.destroy(); scrollRoot.remove() }
  const figure = await vi.waitFor(() => {
    const figure = element.querySelector<HTMLElement>('.document-video')
    expect(figure).toBeTruthy()
    return figure!
  })
  const clicked = vi.fn()
  figure.addEventListener('click', clicked)

  // WKWebView can deliver a click stamped earlier than the latest press in the editor.
  const late = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 })
  await new Promise((done) => setTimeout(done, 5))
  const paragraph = element.querySelector('p')!
  afterUiEvent(() => paragraph.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, pointerType: 'mouse', button: 0,
  })))
  expect(late.timeStamp).toBeLessThan(performance.now())
  afterUiEvent(() => figure.dispatchEvent(late))
  expect(clicked).toHaveBeenCalledOnce()
  expect(late.defaultPrevented).toBe(false)
})

it('recognizes the video formats that are played or converted', () => {
  for (const name of ['a.mp4', 'b.MOV', 'c.m4v', 'd.webm', 'e.mkv', 'f.avi', 'g.flv', 'h.wmv', 'i.rmvb', 'j.ts']) {
    expect(isVideoFile(name)).toBe(true)
  }
  for (const name of ['a.mp3', 'b.png', 'c.md', 'mkv']) expect(isVideoFile(name)).toBe(false)
})
