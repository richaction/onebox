import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { GapCursor } from '@tiptap/pm/gapcursor'
import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { markedVideo, videoParagraph } from '../src/core/video'
import { visibilityKey } from '../src/core/viewport/visibility'

const VIDEO = '[![封面](assets/c.png)](assets/v.mp4 "onebox-video")'
const IMAGE = '![图](assets/c.png)'
let handle: EditorHandle | undefined
let mount: HTMLElement | undefined
afterEach(() => { handle?.destroy(); mount?.remove(); handle = mount = undefined; vi.restoreAllMocks() })

function open(markdown: string, editable = true, openResource?: (href: string) => void) {
  mount = document.body.appendChild(document.createElement('div'))
  handle = createEditor({ element: mount, scrollRoot: mount, onUpdate() {}, editable, resolveVideo: async (href) => href, markdown, openResource })
  return handle.editor
}

const markdown = () => handle!.toMarkdown().trim()
const press = (key: string) => {
  const { view } = handle!.editor
  return view.someProp('handleKeyDown', (handler) => handler(view, new KeyboardEvent('keydown', { key, cancelable: true })))
}
/** Position of the block at `index` among the document's top-level blocks. */
const blockStart = (index: number) => {
  let pos = 0
  for (let i = 0; i < index; i++) pos += handle!.editor.state.doc.child(i).nodeSize
  return pos
}
const caretAt = (pos: number) => handle!.editor.view.dispatch(handle!.editor.state.tr.setSelection(TextSelection.create(handle!.editor.state.doc, pos)))
const selectedVideo = () => {
  const { selection } = handle!.editor.state
  return selection instanceof NodeSelection && !!markedVideo(selection.node)
}

function mediaGutter(media: string) {
  const { view } = handle!.editor
  const visible = new Set<number>()
  view.state.doc.forEach((_node, pos) => visible.add(pos))
  view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
  const row = mount!.querySelector(media === VIDEO ? '.document-video' : 'p[data-standalone-image]')!
  const surface = row.querySelector('.video-card, .editor-image')!
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 60, 200, 140))
  const tap = (type: string, stamp: number, x = 325) => {
    const init = { bubbles: true, cancelable: true, clientX: x, clientY: 100, detail: 1 }
    const event = type === 'click' ? new MouseEvent(type, init)
      : new PointerEvent(type, { ...init, isPrimary: true, pointerType: 'mouse', pointerId: 1 })
    Object.defineProperty(event, 'timeStamp', { value: stamp })
    row.dispatchEvent(event)
  }
  return { view, tap }
}

it.each([IMAGE, VIDEO].flatMap(media => ['click', 'release first', 'press first'].map(order => [media, order])))(
  'places a caret beside %s and continues below it with %s', (media, order) => {
    open(media + '\n\n后文')
    const { view, tap } = mediaGutter(media)
    mount!.classList.add('editor-scroll')
    mount!.scrollTop = 120
    if (order === 'click') tap('click', 100)
    else if (order === 'release first') { tap('pointerup', 170); tap('pointerdown', 150) }
    else { tap('pointerdown', 150); tap('pointerup', 170) }
    expect(view.hasFocus()).toBe(true)
    expect(view.state.selection).toBeInstanceOf(media === IMAGE ? TextSelection : GapCursor)
    expect(view.dom.querySelector(media === IMAGE ? '.editor-image.image-end-caret' : '.video-end-caret')).toBeTruthy()
    expect(mount!.scrollTop).toBe(120)
    expect(press('Enter')).toBe(true)
    expect(view.state.selection.from).toBe(blockStart(1) + 1)
    expect(view.state.doc.child(1).content.size).toBe(0)
    expect(view.state.doc.child(2).textContent).toBe('后文')
  })

it.each([IMAGE, VIDEO])('inserts typed text at a gap cursor after %s', (media) => {
  const source = `前文\n\n---\n\n${media}\n\n## 下个标题`
  open(source)
  const { view } = mediaGutter(media)
  view.dispatch(view.state.tr.setSelection(new GapCursor(view.state.doc.resolve(blockStart(3)))))
  expect(view.state.selection).toBeInstanceOf(GapCursor)
  expect(view.state.selection.from).toBe(blockStart(3))
  expect(view.dom.querySelector('.ProseMirror-gapcursor')).toBeTruthy()
  expect(view.state.doc.childCount).toBe(4)
  expect(markdown()).toBe(source)

  const input = new InputEvent('beforeinput', { inputType: 'insertText', data: '正文', bubbles: true, cancelable: true })
  view.dom.dispatchEvent(input)
  expect(input.defaultPrevented).toBe(true)
  expect(view.state.selection).toBeInstanceOf(TextSelection)
  expect(markdown()).toBe(`前文\n\n---\n\n${media}\n\n正文\n\n## 下个标题`)
})

it('pastes at a gap cursor after a terminal video and leaves the document untouched on a read-only gutter click', () => {
  open(`前文\n\n${VIDEO}`)
  const { view, tap } = mediaGutter(VIDEO)
  handle!.editor.setEditable(false, false)
  const before = view.state.selection
  tap('click', 100)
  expect(view.state.selection.eq(before)).toBe(true)

  handle!.editor.setEditable(true, false)
  view.dispatch(view.state.tr.setSelection(new GapCursor(view.state.doc.resolve(view.state.doc.content.size))))
  expect(view.state.selection).toBeInstanceOf(GapCursor)
  expect(view.pasteText('粘贴的正文')).toBe(true)
  expect(markdown()).toBe(`前文\n\n${VIDEO}\n\n粘贴的正文`)
})

it('selects the video on the first Backspace from the next line and deletes it on the second', () => {
  open(`前文\n\n${VIDEO}\n\n后文`)
  caretAt(blockStart(2) + 1)
  expect(press('Backspace')).toBe(true)
  expect(selectedVideo()).toBe(true)
  expect(markdown()).toBe(`前文\n\n${VIDEO}\n\n后文`)
  press('Backspace')
  expect(markdown()).toBe('前文\n\n后文')
})

it('removes an empty line below the video and selects the video', () => {
  open(`前文\n\n${VIDEO}\n\n\n\n后文`)
  handle!.editor.view.dispatch(handle!.editor.state.tr.insert(blockStart(2), handle!.editor.schema.nodes.paragraph.create()))
  caretAt(blockStart(2) + 1)
  press('Backspace')
  expect(selectedVideo()).toBe(true)
  expect(handle!.editor.state.doc.childCount).toBe(3)
})

it('selects the video on Delete from the end of the line above', () => {
  open(`前文\n\n${VIDEO}\n\n后文`)
  caretAt(blockStart(1) - 1)
  press('Delete')
  expect(selectedVideo()).toBe(true)
  expect(markdown()).toBe(`前文\n\n${VIDEO}\n\n后文`)
  press('Delete')
  expect(markdown()).toBe('前文\n\n后文')
})

it('selects the whole video instead of placing a caret inside it', () => {
  open(`前文\n\n${VIDEO}\n\n后文`)
  caretAt(blockStart(1) + 1)
  expect(selectedVideo()).toBe(true)
})

it('selects the video on the first click and removes it with Delete', async () => {
  const source = `前文\n\n${VIDEO}\n\n后文`
  const { view } = open(source)
  const frame = await vi.waitFor(() => {
    const element = view.dom.querySelector('.video-frame')
    expect(element).toBeTruthy()
    return element!
  })
  frame.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  expect(selectedVideo()).toBe(true)
  expect(view.hasFocus()).toBe(true)
  view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
  expect(markdown()).toBe('前文\n\n后文')
  expect(view.state.selection).not.toBeInstanceOf(NodeSelection)
  expect(handle!.editor.commands.undo()).toBe(true)
  expect(markdown()).toBe(source)
})

it('continues writing below a video that was just inserted', () => {
  const editor = open('前文\n\n后文')
  editor.chain().setTextSelection(blockStart(1) - 1)
    .insertContent(videoParagraph({ href: 'assets/v.mp4', name: '样片', poster: 'assets/c.png' })).run()
  const { selection } = editor.state
  expect(selection instanceof TextSelection && !markedVideo(selection.$from.parent)).toBe(true)
})

it('keeps a click in a subtitle field from refocusing the document after video selection', () => {
  open(VIDEO)
  const card = mount!.querySelector('.video-card')!
  card.querySelector('.video-frame')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  expect(selectedVideo()).toBe(true)
  const panel = card.appendChild(document.createElement('div'))
  panel.className = 'video-captions'
  const field = panel.appendChild(document.createElement('textarea'))
  field.focus()
  field.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, button: 0,
  }))
  expect(document.activeElement).toBe(field)
  expect(selectedVideo()).toBe(true)
  expect(markdown()).toBe(VIDEO)
})

it.each(['.document-video', '.video-card'])('keeps %s whitespace unselected and clears a direct selection', async (selector) => {
  const source = `前文\n\n${VIDEO}\n\n后文`
  open(source)
  const figure = await vi.waitFor(() => {
    const figure = mount!.querySelector<HTMLElement>('.document-video')
    expect(figure).toBeTruthy()
    return figure!
  })
  const gutter = mount!.querySelector(selector)!
  const clickGutter = () => {
    for (const type of ['pointerdown', 'pointerup']) {
      gutter.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, button: 0,
      }))
    }
  }
  gutter.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  expect(selectedVideo()).toBe(false)
  clickGutter()
  expect(selectedVideo()).toBe(false)
  figure.querySelector('.video-frame')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  expect(selectedVideo()).toBe(true)
  expect(figure.closest('.ProseMirror-selectednode')).toBeTruthy()
  clickGutter()
  expect(selectedVideo()).toBe(false)
  expect(figure.closest('.ProseMirror-selectednode')).toBeNull()
  expect(markdown()).toBe(source)
})

it.each([true, false])('clears selection at the edge of a video-only document (editable=%s)', (editable) => {
  open(VIDEO, editable)
  const figure = mount!.querySelector('.document-video')!
  figure.querySelector('.video-frame')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  expect(selectedVideo()).toBe(true)
  figure.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerType: 'mouse' }))
  expect(selectedVideo()).toBe(false)
  expect(markdown()).toBe(VIDEO)
})

it('selects and plays on the first click, then pauses on one click even after losing focus', async () => {
  open(`前文\n\n${VIDEO}`)
  const video = await vi.waitFor(() => {
    const video = mount!.querySelector('video')
    expect(video).toBeTruthy()
    return video!
  })
  const play = vi.spyOn(video, 'play').mockResolvedValue(undefined)
  const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
  let paused = true
  let ended = false
  vi.spyOn(video, 'paused', 'get').mockImplementation(() => paused)
  vi.spyOn(video, 'ended', 'get').mockImplementation(() => ended)
  const frame = video.closest('.video-frame')!
  const card = frame.closest('.video-card')!
  await vi.waitFor(() => {
    const skin = video.parentElement!
    const tap = (skin.shadowRoot ?? skin).querySelector<HTMLElement & { disabled: boolean }>(
      'media-gesture[type="tap"][action="togglePaused"][pointer="mouse"]',
    )
    expect(tap?.disabled).toBe(true)
  })
  const click = () => frame.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  click()
  expect(selectedVideo()).toBe(true)
  expect(play).toHaveBeenCalledOnce()

  paused = false
  video.dispatchEvent(new Event('play'))
  expect(card.hasAttribute('data-playing')).toBe(true)
  handle!.editor.view.dom.blur()
  const controls = frame.appendChild(document.createElement('media-controls-content'))
  controls.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  controls.remove()
  expect(pause).not.toHaveBeenCalled()
  click()
  expect(pause).toHaveBeenCalledOnce()
  // Resizing works while it plays, and playback carries on in the same player.
  const grip = card.querySelector('.editor-video-resize')!
  grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
  expect(markdown()).toMatch(/onebox-video width=\d+/u)
  expect(card.querySelector('video')).toBe(video)
  expect(card.hasAttribute('data-playing')).toBe(true)
  paused = true
  video.dispatchEvent(new Event('pause'))
  expect(card.hasAttribute('data-playing')).toBe(false)
  paused = false
  video.dispatchEvent(new Event('play'))
  ended = true
  video.dispatchEvent(new Event('ended'))
  expect(card.hasAttribute('data-playing')).toBe(false)
})

it.each([VIDEO, '[样片](assets/v.mp4 "onebox-video")'])('persists video width without remounting %s', async (source) => {
  const editor = open(`前文\n\n${source}`)
  const card = await vi.waitFor(() => {
    const card = mount!.querySelector<HTMLElement>('.video-card')
    expect(card?.querySelector('video')).toBeTruthy()
    return card!
  })
  const video = card.querySelector('video')
  const grip = card.querySelector('.editor-video-resize[data-side="right"]')!
  const frame = card.querySelector('.video-frame')!
  frame.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 300, 200))
  vi.spyOn(card.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 200))
  grip.dispatchEvent(new MouseEvent('mousedown', { clientX: 400, bubbles: true, cancelable: true }))
  window.dispatchEvent(new MouseEvent('mousemove', { clientX: 425, bubbles: true }))
  window.dispatchEvent(new MouseEvent('mouseup', { clientX: 425, bubbles: true }))
  expect(card.style.getPropertyValue('--editor-video-width')).toBe('70%')
  expect(grip.getAttribute('aria-valuetext')).toBe('70%')
  expect(card.querySelector('.object-toolbar')).toBeNull()
  expect(card.querySelector('video')).toBe(video)
  expect(selectedVideo()).toBe(true)
  const resized = markdown()
  expect(resized).toBe(`前文\n\n${source.replace('onebox-video', 'onebox-video width=70')}`)
  expect(editor.commands.undo()).toBe(true)
  expect(markdown()).toBe(`前文\n\n${source}`)
  expect(card.querySelector('video')).toBe(video)
  handle!.loadMarkdown(resized)
  await vi.waitFor(() => expect(mount!.querySelector<HTMLElement>('.video-card')?.style
    .getPropertyValue('--editor-video-width')).toBe('70%'))
  mount!.querySelector('.editor-video-resize')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  expect(markdown()).toBe(`前文\n\n${source}`)
})

it.each([true, false])('opens the video asset only on a modified click (editable=%s)', async (editable) => {
  const openResource = vi.fn()
  open(`前文\n\n${VIDEO}`, editable, openResource)
  const frame = await vi.waitFor(() => {
    const frame = mount!.querySelector('.video-frame')
    expect(frame).toBeTruthy()
    return frame!
  })
  const gutter = frame.closest('.document-video')!
  gutter.dispatchEvent(new MouseEvent('mouseover', { metaKey: true, bubbles: true }))
  expect(mount!.hasAttribute('data-follow-link')).toBe(false)
  gutter.dispatchEvent(new MouseEvent('click', { metaKey: true, bubbles: true, cancelable: true }))
  expect(openResource).not.toHaveBeenCalled()

  frame.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  expect(mount!.hasAttribute('data-follow-link')).toBe(false)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }))
  expect(mount!.hasAttribute('data-follow-link')).toBe(true)
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }))
  expect(mount!.hasAttribute('data-follow-link')).toBe(false)
  frame.dispatchEvent(new MouseEvent('mouseover', { metaKey: true, bubbles: true }))
  expect(mount!.hasAttribute('data-follow-link')).toBe(true)
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }))

  const playbackClick = vi.fn()
  frame.addEventListener('click', playbackClick)
  const click = (metaKey: boolean) => new MouseEvent('click', { metaKey, bubbles: true, cancelable: true, detail: 1 })
  frame.dispatchEvent(click(false))
  expect(openResource).not.toHaveBeenCalled()
  expect(playbackClick).toHaveBeenCalledOnce()
  frame.dispatchEvent(click(true))
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4', expect.not.objectContaining({ external: true }))
  expect(playbackClick).toHaveBeenCalledOnce()

  openResource.mockClear()
  const releaseTime = performance.now() + 20
  for (const type of ['pointerdown', 'pointerup']) {
    const event = new PointerEvent(type, { isPrimary: true, pointerId: 1, pointerType: 'mouse',
      metaKey: true, bubbles: true, cancelable: true })
    Object.defineProperty(event, 'timeStamp', { value: type === 'pointerdown' ? releaseTime - 10 : releaseTime })
    frame.dispatchEvent(event)
  }
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4', expect.not.objectContaining({ external: true }))
  const nativeClick = click(true)
  Object.defineProperty(nativeClick, 'timeStamp', { value: releaseTime })
  frame.dispatchEvent(nativeClick)
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4', expect.not.objectContaining({ external: true }))
  expect(playbackClick).toHaveBeenCalledOnce()
  expect(markdown()).toBe(`前文\n\n${VIDEO}`)
})

it('round-trips a high-fidelity MP4 animation without the video skin or captions', async () => {
  const doc = VIDEO.replace('onebox-video', 'onebox-animation width=65')
  const editor = open(doc)
  const asset = markedVideo(editor.state.doc.firstChild!)!
  expect(asset.animated).toBe(true)
  expect(asset.widthPercent).toBe(65)
  expect(editor.schema.nodeFromJSON(videoParagraph(asset)).eq(editor.state.doc.firstChild!)).toBe(true)
  await vi.waitFor(() => expect(mount!.querySelector('video.motion-image')).toBeTruthy())
  const loop = mount!.querySelector<HTMLVideoElement>('video.motion-image')!
  expect(loop.muted && loop.loop && loop.autoplay && loop.playsInline).toBe(true)
  expect(mount!.querySelector('video-player, video-skin, .video-cc')).toBeNull()
  expect(markdown()).toBe(doc)
})

it.each(['video', 'animation'])('shows only explicitly saved captions when reopening %s Markdown', mode => {
  const doc = '[![](assets/cover.jpg)](assets/movie.mp4 "onebox-' + mode + '")' +
    '\n\n[![夏日](assets/cover.jpg)](assets/movie.mp4 "onebox-' + mode + ' caption width=60")'
  const editor = open(doc)
  const visible = new Set<number>()
  editor.state.doc.forEach((_node, pos) => visible.add(pos))
  editor.view.dispatch(editor.state.tr.setMeta(visibilityKey, { visible }))
  expect([...mount!.querySelectorAll('.document-video > figcaption')].map(el => el.textContent)).toEqual(['夏日'])
  expect(markdown()).toBe(doc)
})
