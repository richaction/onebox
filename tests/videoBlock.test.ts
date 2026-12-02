import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { afterEach, expect, it, vi } from 'vitest'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { serializeMarkdown } from '../src/core/markdown'
import { markedVideo, videoParagraph } from '../src/core/video'

const VIDEO = '[![封面](assets/c.png)](assets/v.mp4 "onebox-video")'
let handle: EditorHandle | undefined
let mount: HTMLElement | undefined
afterEach(() => { handle?.destroy(); mount?.remove(); handle = mount = undefined; vi.restoreAllMocks() })

function open(markdown: string, editable = true, openResource?: (href: string) => void) {
  mount = document.body.appendChild(document.createElement('div'))
  handle = createEditor({ element: mount, scrollRoot: mount, onUpdate() {}, editable, resolveVideo: async (href) => href, markdown, openResource })
  return handle.editor
}

const markdown = () => serializeMarkdown(handle!.editor.state.doc).trim()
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

it('selects the video on the first Backspace from the next line and deletes it on the second', () => {
  open(`前文\n\n${VIDEO}\n\n后文`)
  caretAt(blockStart(2) + 1)
  expect(press('Backspace')).toBe(true)
  expect(selectedVideo()).toBe(true)
  expect(mount!.querySelector('[data-media-gutter-selected]')).toBeNull()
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

it('continues writing below a video that was just inserted', () => {
  const editor = open('前文\n\n后文')
  editor.chain().setTextSelection(blockStart(1) - 1)
    .insertContent(videoParagraph({ href: 'assets/v.mp4', name: '样片', poster: 'assets/c.png' })).run()
  const { selection } = editor.state
  expect(selection instanceof TextSelection && !markedVideo(selection.$from.parent)).toBe(true)
})

it.each(['.document-video', '.video-card'])('selects the video from %s and deletes it with the keyboard', async (selector) => {
  open(`前文\n\n${VIDEO}\n\n后文`)
  const figure = await vi.waitFor(() => {
    const figure = mount!.querySelector<HTMLElement>('.document-video')
    expect(figure).toBeTruthy()
    return figure!
  })
  // The player keeps its own pointer input, and hovering the selection area leaves the caret in place.
  figure.querySelector('.video-frame')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  const selectionArea = mount!.querySelector(selector)!
  selectionArea.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  expect(selectedVideo()).toBe(false)
  selectionArea.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  expect(selectedVideo()).toBe(true)
  expect(figure.closest('.ProseMirror-selectednode')).toBeTruthy()
  expect(figure.closest('[data-media-gutter-selected]')).toBeTruthy()

  expect(figure.querySelector('.video-tools')).toBeNull()
  press('Backspace')
  expect(markdown()).toBe('前文\n\n后文')
})

it('switches from gutter selection to video controls before playing the picture', async () => {
  open(`前文\n\n${VIDEO}`)
  const video = await vi.waitFor(() => {
    const video = mount!.querySelector('video')
    expect(video).toBeTruthy()
    return video!
  })
  const play = vi.spyOn(video, 'play').mockResolvedValue(undefined)
  let paused = true
  let ended = false
  vi.spyOn(video, 'paused', 'get').mockImplementation(() => paused)
  vi.spyOn(video, 'ended', 'get').mockImplementation(() => ended)
  const frame = video.closest('.video-frame')!
  const card = frame.closest('.video-card')!
  const figure = frame.closest('.document-video')!
  await vi.waitFor(() => {
    const skin = video.parentElement!
    const tap = (skin.shadowRoot ?? skin).querySelector<HTMLElement & { disabled: boolean }>(
      'media-gesture[type="tap"][action="togglePaused"][pointer="mouse"]',
    )
    expect(tap?.disabled).toBe(true)
  })
  const click = () => frame.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  figure.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  expect(figure.closest('[data-media-gutter-selected]')).toBeTruthy()
  click()
  expect(selectedVideo()).toBe(true)
  expect(figure.closest('[data-media-gutter-selected]')).toBeNull()
  expect(play).not.toHaveBeenCalled()
  click()
  expect(play).toHaveBeenCalledOnce()

  paused = false
  video.dispatchEvent(new Event('play'))
  expect(card.hasAttribute('data-playing')).toBe(true)
  const grip = card.querySelector('.editor-video-resize')!
  grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
  expect(markdown()).toBe(`前文\n\n${VIDEO}`)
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
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4')
  expect(playbackClick).toHaveBeenCalledOnce()

  openResource.mockClear()
  for (const type of ['pointerdown', 'pointerup']) {
    frame.dispatchEvent(new PointerEvent(type, { isPrimary: true, pointerId: 1, pointerType: 'mouse',
      metaKey: true, bubbles: true, cancelable: true }))
  }
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4')
  frame.dispatchEvent(click(true))
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/v.mp4')
  expect(playbackClick).toHaveBeenCalledOnce()
  expect(markdown()).toBe(`前文\n\n${VIDEO}`)
})
