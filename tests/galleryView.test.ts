import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import EditorShell, { type GalleryControl } from '../src/ui/EditorShell'
import type { EditorHandle } from '../src/core/editor'
import { desktopAttachments } from '../src/io/tauri'
import { endOfDocument, insertAttachmentBlocks } from '../src/core/blockCommands'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog, .gallery-lightbox, .gallery-menu').forEach(el => el.remove()) })

const album = '<!--onebox:gallery-->\n\n# 旅行\n\n![海](a.png)\n\n![山](b.png)\n\n![河](c.png)\n\n一段说明'

function mount(markdown: string, slot?: HTMLElement,
  clipboard: Pick<Parameters<typeof EditorShell>[0], 'onInsertFiles' | 'onCopyMedia' | 'onMediaDetails' | 'readImage' | 'readThumbnail' | 'imageContext'> = {}) {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  let control: GalleryControl | undefined
  const dispose = render(() => createComponent(EditorShell, {
    ...clipboard, markdown, onReady: (value) => { handle = value }, onUpdate: vi.fn(), resolveVideo: async href => href, imageContext: () => '/vault/album.md',
    onGallery: (value) => { control = value }, galleryTools: slot && (() => slot),
  }), host)
  cleanup = () => { dispose(); host.remove() }
  const tiles = () => [...host.querySelectorAll<HTMLElement>('.gallery-tile')]
  const order = () => tiles().map(tile => tile.querySelector('img')?.getAttribute('src'))
  return { host, handle, control: () => control!, tiles, order, markdown: () => handle.toMarkdown() }
}

it('separates video covers and photos, and previews a pasted video link without importing it', async () => {
  const file = album + '\n\n[![Clip](poster.png)](clip.mp4 "onebox-video")'
  const { host, order, markdown } = mount(file, undefined, { onInsertFiles: vi.fn() })
  await vi.waitFor(() => expect(host.querySelector('.gallery-video')).toBeTruthy())
  expect(host.querySelector('.gallery-video-title, .gallery-video[title]')).toBeNull()
  expect(order()).toEqual(['a.png', 'b.png', 'c.png'])
  expect(host.querySelectorAll('.gallery-section-title')).toHaveLength(2)
  const cover = vi.spyOn(desktopAttachments, 'videoCover').mockResolvedValue('https://pbs.twimg.com/cover.jpg')
  const download = vi.spyOn(desktopAttachments, 'downloadVideo')
  vi.spyOn(desktopAttachments, 'stagedUrl').mockReturnValue('asset://cover.jpg')
  vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  vi.spyOn(desktopAttachments, 'stageImages').mockImplementation(async (_url, _id, _all, emit) => {
    emit({ type: 'item', index: 0, path: '/tmp/cover.jpg', bytes: 100 })
    return 1
  })
  const url = 'https://x.com/example/status/42/video/1'
  const data = new DataTransfer()
  data.setData('text/plain', url)
  const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
  host.querySelector('.gallery-video')!.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  await vi.waitFor(() => expect(document.querySelector('.video-picker .image-picker-preview img')?.getAttribute('src')).toBe('asset://cover.jpg'))
  expect(cover).toHaveBeenCalledWith(url)
  expect(download).not.toHaveBeenCalled()
  expect(markdown().trim()).toBe(file)
  vi.spyOn(host.querySelector('.editor-scroll')!, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  document.querySelector<HTMLButtonElement>('.video-picker .media-link-original')!.click()
  expect(markdown().trim()).toBe(file + '\n\n<' + url + '>')
  expect(download).not.toHaveBeenCalled()
})

it('pastes ordinary URLs as links and offers media links in the middle of a paragraph', async () => {
  const { host, handle, markdown } = mount('AB', undefined, { onInsertFiles: vi.fn() })
  await vi.waitFor(() => expect(host.querySelector('.ProseMirror')).toBeTruthy())
  vi.spyOn(host.querySelector('.editor-scroll')!, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const paste = (url: string) => {
    handle.editor.commands.setTextSelection(2)
    const data = new DataTransfer()
    data.setData('text/plain', url)
    handle.editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }
  paste('https://example.org/page')
  expect(markdown().trim()).toBe('A<https://example.org/page>B')
  expect(document.querySelector('dialog[open]')).toBeNull()
  paste('https://example.org/clip.mp4')
  document.querySelector<HTMLButtonElement>('.video-picker .media-link-original')!.click()
  expect(markdown().trim()).toBe('A<https://example.org/clip.mp4><https://example.org/page>B')
  const article = 'https://x.com/wfg8888/status/2134605481348092103'
  const download = vi.spyOn(desktopAttachments, 'downloadXArticle')
  paste(article)
  const picker = document.querySelector<HTMLDialogElement>('dialog.article-picker[open]')!
  expect(picker.querySelector('input')?.value).toBe(article)
  expect(markdown().trim()).toBe('A<https://example.org/clip.mp4><https://example.org/page>B')
  expect(download).not.toHaveBeenCalled()
  picker.querySelector<HTMLButtonElement>('.media-link-original')!.click()
  expect(markdown().trim()).toBe('A<' + article + '><https://example.org/clip.mp4><https://example.org/page>B')
  expect(download).not.toHaveBeenCalled()
})

it('lays videos out by their own shape and shows how long they are', async () => {
  const observed: { seen: (entries: { isIntersecting: boolean }[]) => void; target?: Element }[] = []
  vi.stubGlobal('IntersectionObserver', class {
    entry: (typeof observed)[number]
    constructor(seen: (typeof observed)[number]['seen']) { observed.push(this.entry = { seen }) }
    observe(target: Element) { this.entry.target = target }
    unobserve() {}
    disconnect() {}
  })
  const create = document.createElement.bind(document)
  const probes: HTMLVideoElement[] = []
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const element = create(tag, options)
    if (tag === 'video') probes.push(element as HTMLVideoElement)
    return element
  }) as typeof document.createElement)
  try {
    const { host } = mount('<!--onebox:gallery-->\n\n[![](tall.png)](tall.mp4 "onebox-video")\n\n[Clip](bare.mp4 "onebox-video")')
    const tiles = () => [...host.querySelectorAll<HTMLElement>('.gallery-video')]
    await vi.waitFor(() => expect(tiles()).toHaveLength(2))
    const ratio = (index: number) => Number(tiles()[index].style.getPropertyValue('--ratio'))
    expect(ratio(0)).toBeCloseTo(16 / 9)

    const cover = tiles()[0].querySelector('img')!
    Object.defineProperties(cover, { naturalWidth: { value: 900 }, naturalHeight: { value: 1600 } })
    cover.dispatchEvent(new Event('load'))
    await vi.waitFor(() => expect(ratio(0)).toBeCloseTo(9 / 16))

    // Nothing is read until a tile scrolls into view, and the reader is released after.
    const probe = (name: string) => probes.find(media => media.getAttribute('src') === name)
    expect(probe('tall.mp4') ?? probe('bare.mp4')).toBeUndefined()
    const read = async (index: number, name: string, duration: number, width: number, height: number) => {
      const target = tiles()[index].querySelector('.gallery-video-cover')
      observed.find(entry => entry.target === target)!.seen([{ isIntersecting: true }])
      await vi.waitFor(() => expect(probe(name)).toBeTruthy())
      const media = probe(name)!
      Object.defineProperties(media, { duration: { value: duration }, videoWidth: { value: width }, videoHeight: { value: height } })
      media.dispatchEvent(new Event('loadedmetadata'))
      expect(media.hasAttribute('src')).toBe(false)
    }
    await read(0, 'tall.mp4', 67.2, 1000, 1000)
    await read(1, 'bare.mp4', 3723, 720, 1280)
    const badge = (index: number) => tiles()[index].querySelector('.gallery-video-duration')?.textContent
    await vi.waitFor(() => expect([badge(0), badge(1)]).toEqual(['1:07', '1:02:03']))
    expect(ratio(0)).toBeCloseTo(9 / 16)
    expect(ratio(1)).toBeCloseTo(9 / 16)
  } finally { vi.unstubAllGlobals() }
})

it('reorders videos by dragging, as one undoable edit, and still opens them with a click', async () => {
  const clip = (name: string) => '[![](' + name + '.png)](' + name + '.mp4 "onebox-video width=60")'
  const { host, markdown, handle } = mount('<!--onebox:gallery-->\n\n' + [clip('a'), '文字', clip('b'), clip('c')].join('\n\n'))
  const tiles = () => [...host.querySelectorAll<HTMLElement>('.gallery-video')]
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const order = () => tiles().map(tile => tile.dataset.key)
  const before = markdown()
  tiles().forEach((tile, i) => vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(i * 110, 0, 100, 100)))
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(tiles()[0])
  const pointer = (type: string, target: EventTarget, x: number) => afterUiEvent(() =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1,
      pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: 20 })))
  const dragged = tiles()[2]
  pointer('pointerdown', dragged.querySelector('svg')!, 270)
  pointer('pointermove', window, 50)
  await vi.waitFor(() => expect(Number(dragged.style.order)).toBeLessThan(Number(tiles()[0].style.order)))
  pointer('pointerup', window, 50)
  afterUiEvent(() => dragged.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
  expect(document.querySelector('dialog.rich-preview-dialog')).toBeNull()
  expect(order()).toEqual(['v:c.mp4', 'v:a.mp4', 'v:b.mp4'])
  expect(markdown()).toContain([clip('c'), clip('a'), '文字', clip('b')].join('\n\n'))
  pointer('pointerdown', tiles()[0], 20)
  pointer('pointerup', tiles()[0], 20)
  afterUiEvent(() => tiles()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
  await vi.waitFor(() => expect(document.querySelector('dialog.rich-preview-dialog')).toBeTruthy())
  document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')!.close()
  afterUiEvent(() => handle.editor.commands.undo())
  expect(markdown()).toBe(before)
})

it('shows only the video collection in video-only files', async () => {
  const { host } = mount('<!--onebox:gallery-->\n\n[Clip](clip.mp4 "onebox-video")')
  await vi.waitFor(() => expect(host.querySelectorAll('.gallery-video')).toHaveLength(1))
  expect(host.querySelectorAll('.gallery-section-title')).toHaveLength(1)
  host.querySelector<HTMLButtonElement>('.gallery-video')!.click()
  const dialog = document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog[open]')!
  expect(dialog.querySelector('.video-card')?.getAttribute('data-video-href')).toBe('clip.mp4')
  dialog.close()
  await vi.waitFor(() => expect(dialog.isConnected).toBe(false))
})

it('opens a gallery file as a photo grid and keeps the editor mounted but hidden', async () => {
  const { host, tiles, order } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  expect(host.querySelector<HTMLElement>('.editor-mount')!.hidden).toBe(true)
  // Only media is shown; the document's text stays in the file, out of sight.
  expect(host.querySelector('.gallery-view')!.textContent).not.toMatch(/旅行|一段说明/)
  expect(order()).toEqual(['a.png', 'b.png', 'c.png'])
  expect(host.querySelector('.gallery-count')!.textContent).toBe('画廊 · 3 张')
})

it('appends the linked image to the visible gallery while the text editor is hidden', async () => {
  const { host, handle, tiles, order, markdown } = mount('<!--onebox:gallery-->\n\n![海](a.png)\n\n![山](b.png)\n\n末尾说明')
  handle.loadBlocks(handle.editor.state.doc.toJSON().content, true, { gallery: 'portrait' })
  await vi.waitFor(() => expect(tiles()).toHaveLength(2))
  vi.spyOn(host.querySelector('.editor-scroll')!, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  expect(host.querySelector<HTMLElement>('.editor-mount')!.hidden).toBe(true)
  vi.spyOn(host.querySelector('.ProseMirror')!, 'getClientRects').mockReturnValue([] as unknown as DOMRectList)
  vi.spyOn(desktopAttachments, 'xPostPhotos').mockResolvedValue({ total: 2, selected: 1, initialIndex: 0 })
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue()
  const download = vi.spyOn(desktopAttachments, 'downloadImages').mockResolvedValue([
    { href: 'assets/c.jpg', name: 'c.jpg', image: true },
  ])
  afterUiEvent(() => [...host.querySelectorAll<HTMLButtonElement>('.gallery-action')].find(b => b.textContent?.includes('添加图片'))!.click())
  const picker = document.querySelector<HTMLDialogElement>('.image-picker[open]')!
  const link = 'https://x.com/example/status/42/photo/1'
  const input = picker.querySelector('input')!
  input.value = link
  input.dispatchEvent(new Event('input'))
  const confirm = picker.querySelector<HTMLButtonElement>('.ob-button-primary')!
  await vi.waitFor(() => expect(confirm.textContent).toBe('只插入第 1 张'))
  confirm.click()
  await vi.waitFor(() => expect(order()).toEqual(['a.png', 'b.png', 'assets/c.jpg']), { timeout: 2000 })
  expect(download.mock.calls[0][1]).toBe(link)
  expect(host.querySelector('.gallery-count')!.textContent).toBe('画廊 · 3 张')
  expect(markdown().trim()).toMatch(/末尾说明\n\n!\[c\.jpg\]\(assets\/c\.jpg\)$/)
  expect(handle.editor.state.doc.lastChild!.type.name).toBe('viewportGroup')
  expect(picker.open).toBe(false)
})

it('toggles gallery mode as a document change and back', async () => {
  const { host, control, markdown } = mount('![a](a.png)\n\n![b](b.png)')
  await vi.waitFor(() => expect(control()).toBeTruthy())
  expect(control().layout()).toBeNull()
  afterUiEvent(() => control().toggle())
  expect(control().layout()).toBe('rows')
  expect(markdown()).toBe('<!--onebox:gallery rows-->\n\n![a](a.png)\n\n![b](b.png)')
  await vi.waitFor(() => expect(host.querySelector('.gallery-view')).toBeTruthy())
  afterUiEvent(() => [...host.querySelectorAll<HTMLButtonElement>('.gallery-action')].find(b => b.textContent === '退出')!.click())
  expect(control().layout()).toBeNull()
  expect(markdown()).toBe('![a](a.png)\n\n![b](b.png)')
  expect(host.querySelector('.gallery-view')).toBeNull()
  expect(host.querySelector<HTMLElement>('.editor-mount')!.hidden).toBe(false)
})

it('switches to proportional rows from the toolbar', async () => {
  const { host, markdown } = mount(album)
  await vi.waitFor(() => expect(host.querySelector('.gallery-view')).toBeTruthy())
  afterUiEvent(() => [...host.querySelectorAll<HTMLButtonElement>('.gallery-segment button')].find(b => b.textContent === '原比例')!.click())
  expect(host.querySelector('.gallery-view')!.getAttribute('data-layout')).toBe('rows')
  expect(markdown().startsWith('<!--onebox:gallery rows-->\n\n# 旅行')).toBe(true)
})

it('sizes the rows from the page width and each image as it loads', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  vi.stubGlobal('ResizeObserver', class {
    constructor(private seen: () => void) {}
    observe() { queueMicrotask(this.seen) }
    unobserve() {}
    disconnect() {}
  })
  try {
    const { tiles } = mount(album.replace('onebox:gallery', 'onebox:gallery rows'))
    const width = (index: number) => parseFloat(tiles()[index].style.getPropertyValue('--row-width'))
    await vi.waitFor(() => expect(width(0)).toBeGreaterThan(0))
    expect(width(0)).toBe(width(1))
    const image = tiles()[0].querySelector('img')!
    Object.defineProperties(image, { naturalWidth: { value: 1600 }, naturalHeight: { value: 800 } })
    image.dispatchEvent(new Event('load'))
    await vi.waitFor(() => expect(width(0) / width(1)).toBeCloseTo(2, 1))
  } finally { vi.unstubAllGlobals() }
})

it('browses in the shared image preview, paging with the arrow keys', async () => {
  const { tiles } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const preview = () => document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')
  const cached = tiles()[0].querySelector('img')!
  vi.spyOn(cached, 'complete', 'get').mockReturnValue(true)
  vi.spyOn(cached, 'naturalWidth', 'get').mockReturnValue(960)
  vi.spyOn(cached, 'naturalHeight', 'get').mockReturnValue(1440)
  afterUiEvent(() => tiles()[0].click())
  const shown = () => preview()!.querySelector('.rich-preview-dialog-content img')?.getAttribute('src')
  const status = () => preview()!.querySelector('.rich-preview-pager')!.textContent
  expect(shown()).toBe('a.png')
  expect(preview()!.querySelector('img')!.getAttribute('height')).toBe('1440')
  expect(status()).toBe('1 / 3 · 海')
  expect(preview()!.querySelector<HTMLButtonElement>('.rich-preview-step[aria-label^="上一张"]')!.disabled).toBe(true)
  // The same preview as the editor: zoom controls are there too.
  expect(preview()!.querySelector('.rich-preview-zoom-tools')).toBeTruthy()
  // The counter is for screen readers only.
  expect(preview()!.querySelector('.rich-preview-pager')!.getAttribute('aria-live')).toBe('polite')
  afterUiEvent(() => preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  await vi.waitFor(() => expect(shown()).toBe('b.png'))
  expect(status()).toBe('2 / 3 · 山')
  expect(preview()!.querySelectorAll('.rich-preview-zoom-tools')).toHaveLength(1)
  afterUiEvent(() => preview()!.querySelector<HTMLButtonElement>('.rich-preview-close')!.click())
  expect(preview()).toBeNull()
  // Nothing is selected; keyboard focus returns to the image the preview ended on.
  expect(tiles().some(tile => tile.hasAttribute('aria-selected'))).toBe(false)
  expect(document.activeElement).toBe(tiles()[1])
})

it('scrolls with small versions of the photos and opens the originals', async () => {
  const names = new Map<string, string>()
  const urls = vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    const url = 'blob:' + names.size + '-' + (blob as Blob).type
    names.set(url, (blob as Blob).type)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLImageElement.prototype, 'decode').mockResolvedValue(undefined)
  const read = (kind: string) => vi.fn(async (href: string) => href === 'c.png' && kind === 'original' ? undefined : new Blob([href], { type: kind + '/' + href }))
  const readThumbnail = read('small')
  const readImage = read('original')
  const { tiles } = mount(album, undefined, { readThumbnail, readImage, imageContext: () => '/notes/a.md' })
  const kind = (image?: HTMLImageElement | null) => names.get(image?.getAttribute('src') ?? '')
  await vi.waitFor(() => expect(tiles().map(tile => kind(tile.querySelector('img')))).toEqual(['small/a.png', 'small/b.png', 'small/c.png']))
  const preview = () => document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')!
  const shown = () => kind(preview().querySelector<HTMLImageElement>('.rich-preview-dialog-content img'))
  afterUiEvent(() => tiles()[1].click())
  await vi.waitFor(() => expect(shown()).toBe('original/b.png'))
  expect(kind(tiles()[1].querySelector('img'))).toBe('small/b.png')
  // A photo that cannot be read in full still shows what there is.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    afterUiEvent(() => preview().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    await vi.advanceTimersByTimeAsync(3100)
  } finally { vi.useRealTimers() }
  await vi.waitFor(() => expect(shown()).toBe('small/c.png'))
  afterUiEvent(() => preview().querySelector<HTMLButtonElement>('.rich-preview-close')!.click())
  expect(urls).toHaveBeenCalled()
})

it('deletes with the Delete key and reorders by dragging, both undoable edits', async () => {
  const { tiles, order, markdown, handle } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  // Drag 河 into 海's slot. Only the visual order changes before release.
  tiles().forEach((tile, i) => vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(i * 110, 0, 100, 100)))
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(tiles()[0])
  const pointer = (type: string, target: EventTarget, x: number) => afterUiEvent(() =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1,
      pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: 20 })))
  pointer('pointerdown', tiles()[2], 220)
  pointer('pointermove', window, 20)
  await vi.waitFor(() => expect(Number(tiles()[2].style.order)).toBeLessThan(Number(tiles()[0].style.order)))
  expect(tiles()[2].hasAttribute('data-moving')).toBe(true)
  expect(tiles()[2].querySelector('img')!.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }))).toBe(false)
  expect(order()).toEqual(['a.png', 'b.png', 'c.png'])
  afterUiEvent(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  pointer('pointerup', window, 20)
  expect(document.querySelector('.gallery-drag-preview')).toBeNull()
  expect(order()).toEqual(['a.png', 'b.png', 'c.png'])
  pointer('pointerdown', tiles()[2], 220)
  pointer('pointermove', window, 130)
  await vi.waitFor(() => expect(Number(tiles()[2].style.order)).toBeLessThan(Number(tiles()[1].style.order)))
  pointer('lostpointercapture', tiles()[2].parentElement!, 130)
  expect(tiles()[2].hasAttribute('data-moving')).toBe(true)
  pointer('pointermove', window, 235)
  await vi.waitFor(() => expect(Number(tiles()[2].style.order)).toBeGreaterThan(Number(tiles()[1].style.order)))
  pointer('pointermove', window, 20)
  await vi.waitFor(() => expect(Number(tiles()[2].style.order)).toBeLessThan(Number(tiles()[0].style.order)))
  // Release in the gutter. Commit exactly the arrangement already shown.
  pointer('pointerup', window, 105)
  expect(document.querySelector('[data-reordering]')).toBeNull()
  afterUiEvent(() => tiles()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
  expect(document.querySelector('dialog.rich-preview-dialog')).toBeNull()
  expect(order()).toEqual(['c.png', 'a.png', 'b.png'])
  expect(markdown()).toContain('![河](c.png)\n\n![海](a.png)')
  afterUiEvent(() => tiles()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })))
  expect(order()).toEqual(['c.png', 'b.png'])
  expect(markdown()).not.toContain('a.png')
  afterUiEvent(() => handle.editor.commands.undo())
  expect(order()).toEqual(['c.png', 'a.png', 'b.png'])
})

it.each(['held move', 'stationary after release', 'late press', 'mouse only'])('handles the first trackpad drag starting with %s', async gesture => {
  const { tiles, order } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const [first, second, third] = tiles()
  tiles().forEach((tile, i) => vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(i * 110, 0, 100, 100)))
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(first)
  const send = (type: string, target: EventTarget, x: number, buttons: number, time: number) => {
    const init = { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: 20 }
    const event = type.startsWith('mouse') ? new MouseEvent(type, init)
      : new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true })
    Object.defineProperty(event, 'timeStamp', { value: time })
    afterUiEvent(() => target.dispatchEvent(event))
  }
  send('pointermove', third, 250, 0, 10)
  // A drag that started outside the gallery must never pick up the hovered tile.
  send('pointerdown', document.body, 800, 1, 20)
  send('pointermove', third, 240, 1, 30)
  expect(third.closest('[data-gallery-press]')).toBeNull()
  send('pointerup', third, 240, 0, 40)
  if (gesture === 'late press') {
    send('pointerdown', third, 240, 1, 35)
    expect(third.closest('[data-gallery-press]')).toBeNull()
  } else if (gesture === 'mouse only') {
    send('mousedown', third, 240, 1, 50)
  } else if (gesture === 'held move') {
    send('pointerover', third, 240, 0, 50)
  }
  const move = gesture === 'mouse only' ? 'mousemove' : 'pointermove'
  send(move, third, 230, 1, 60)
  expect(third.hasAttribute('data-moving')).toBe(true)
  send(move, second, 135, 1, 70)
  send(move, first, 25, 1, 80)
  send(gesture === 'mouse only' ? 'mouseup' : 'pointerup', first, 25, 0, 90)
  expect(order()).toEqual(['c.png', 'a.png', 'b.png'])
  expect(document.querySelector('[data-gallery-press], dialog.rich-preview-dialog')).toBeNull()
})

it('leaves gallery mode with Enter and selects that image in the editor', async () => {
  const { tiles, handle, host } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  afterUiEvent(() => tiles()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(host.querySelector('.gallery-view')).toBeNull()
  const { selection } = handle.editor.state
  expect(handle.editor.state.doc.nodeAt(selection.from)?.attrs.src).toBe('b.png')
})

it('puts the gallery controls in the title bar slot instead of above the grid', async () => {
  const slot = document.body.appendChild(document.createElement('div'))
  const { host, control } = mount(album, slot)
  try {
    await vi.waitFor(() => expect(host.querySelector('.gallery-view')).toBeTruthy())
    expect(host.querySelector('.gallery-toolbar')).toBeNull()
    expect(slot.querySelector('.gallery-toolbar')!.textContent).toContain('画廊 · 3 张')
    afterUiEvent(() => [...slot.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '退出')!.click())
    expect(control().layout()).toBeNull()
    expect(slot.querySelector('.gallery-toolbar')).toBeNull()
  } finally {
    slot.remove()
  }
})

it('enables the gallery controls once the editor turns editable again after loading', async () => {
  const { host, handle } = mount(album)
  await vi.waitFor(() => expect(host.querySelector('.gallery-view')).toBeTruthy())
  const layoutButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.gallery-segment[aria-label="排法"] button')]
  const addImage = () => [...host.querySelectorAll<HTMLButtonElement>('.gallery-action')].find(b => b.textContent?.includes('添加图片'))
  // Opening a document makes the editor read-only and editable again without changing the document.
  afterUiEvent(() => handle.editor.setEditable(false, false))
  expect(layoutButtons().every(button => button.disabled)).toBe(true)
  expect(addImage()).toBeUndefined()
  afterUiEvent(() => handle.editor.setEditable(true, false))
  expect(layoutButtons().some(button => button.disabled)).toBe(false)
  expect(addImage()).toBeTruthy()
})

function pasteTo(target: EventTarget, files: File[], itemsOnly = false) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: {
    files: itemsOnly ? [] : files, items: files.map(file => ({ kind: 'file', getAsFile: () => file })),
    getData: () => '',
  } })
  afterUiEvent(() => target.dispatchEvent(event))
  return event.defaultPrevented
}

it('pastes image files in order at the end of a grouped gallery as a single undo step', async () => {
  const insert = vi.fn((files: (File | string)[], range: unknown) => {
    expect(range).toBe('end')
    const { editor } = handle
    insertAttachmentBlocks(editor, endOfDocument(editor.state.doc), files.map(file => ({
      type: 'paragraph', content: [{ type: 'image', attrs: { src: 'assets/' + (file as File).name } }],
    })))
  })
  const { handle, tiles, order, markdown } = mount(album, undefined, { onInsertFiles: insert })
  handle.loadBlocks(handle.editor.state.doc.toJSON().content, true, { gallery: 'portrait' })
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const before = markdown()
  const images = [new File(['png'], 'one.png', { type: 'image/png' }), new File(['jpg'], 'two.jpg')]
  expect(pasteTo(document.body, [...images, new File(['file'], 'a.txt')])).toBe(true)
  expect(insert).toHaveBeenCalledWith(images, 'end')
  await vi.waitFor(() => expect(order()).toEqual(['a.png', 'b.png', 'c.png', 'assets/one.png', 'assets/two.jpg']))
  expect(markdown().indexOf('一段说明')).toBeLessThan(markdown().indexOf('assets/one.png'))
  expect(handle.editor.state.doc.lastChild?.type.name).toBe('viewportGroup')
  afterUiEvent(() => handle.editor.commands.undo())
  expect(markdown()).toBe(before)
})

it('receives WebKit image items on paste and leaves inputs, dialogs and other panels alone', async () => {
  const insert = vi.fn()
  const { host, tiles, control } = mount(album, undefined, { onInsertFiles: insert })
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const files = [new File(['image'], 'clipboard', { type: 'image/png' })]
  const tile = tiles()[0]
  tile.focus()
  tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true }))
  expect(pasteTo(document.activeElement!, files, true)).toBe(true)
  expect(insert).toHaveBeenCalledWith(files, 'end')
  await vi.waitFor(() => expect(document.activeElement).toBe(tile))
  const input = host.appendChild(document.createElement('input'))
  expect(pasteTo(input, files)).toBe(false)
  expect(pasteTo(host.appendChild(document.createElement('button')), files)).toBe(false)
  const dialog = host.appendChild(document.createElement('dialog'))
  dialog.showModal()
  expect(pasteTo(document.body, files)).toBe(false)
  dialog.close()
  expect(pasteTo(tile, [])).toBe(false)
  afterUiEvent(() => control().toggle())
  expect(pasteTo(document.body, files)).toBe(false)
  expect(insert).toHaveBeenCalledOnce()
})

it('copies the original gallery image from the menu or the current preview page', async () => {
  const copy = vi.fn()
  const { tiles } = mount(album, undefined, { onCopyMedia: copy })
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  afterUiEvent(() => tiles()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const button = [...document.querySelectorAll<HTMLButtonElement>('.gallery-menu button')].find(b => b.textContent === '复制图片')
  afterUiEvent(() => button!.click())
  expect(copy.mock.calls[0][0]).toEqual({ kind: 'image', href: 'a.png' })
  afterUiEvent(() => tiles()[0].click())
  const dialog = document.querySelector('dialog.rich-preview-dialog')!
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }))
  expect(copy.mock.lastCall![0]).toEqual({ kind: 'image', href: 'b.png' })
})

it('cuts images with the keyboard and videos from their menu', async () => {
  const copy = vi.fn().mockResolvedValue(true)
  const { host, tiles, markdown } = mount(album + '\n\n[Clip](clip.mp4 "onebox-video")', undefined, { onCopyMedia: copy })
  await vi.waitFor(() => expect(host.querySelector('.gallery-video')).toBeTruthy())
  afterUiEvent(() => tiles()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'x', metaKey: true, bubbles: true, cancelable: true })))
  await vi.waitFor(() => expect(markdown()).not.toContain('b.png'))
  expect(copy.mock.lastCall![1]).toMatchObject({ type: 'image', attrs: { src: 'b.png' } })
  afterUiEvent(() => host.querySelector('.gallery-video')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const cut = [...document.querySelectorAll<HTMLButtonElement>('.gallery-menu button')].find(b => b.textContent === '剪切')!
  afterUiEvent(() => cut.click())
  await vi.waitFor(() => expect(markdown()).not.toContain('clip.mp4'))
  expect(copy.mock.lastCall![0]).toEqual({ kind: 'video', href: 'clip.mp4' })
  expect(markdown()).toContain('a.png')
})

it('switches a saved video to a silent looping image, and back, without changing its files', async () => {
  const clip = '[![old world](assets/cover.jpg)](assets/old.mp4 "onebox-video width=64")'
  const { host, markdown, tiles } = mount(album + '\n\n' + clip)
  await vi.waitFor(() => expect(host.querySelector('.gallery-video')).toBeTruthy())
  const menu = async (target: Element, label: string) => {
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const option = () => [...document.querySelectorAll<HTMLButtonElement>('.gallery-menu button')].find(b => b.textContent?.trim() === label)
    await vi.waitFor(() => expect(option()).toBeTruthy())
    option()!.click()
  }
  await menu(host.querySelector('.gallery-video')!, '显示为动图')
  await vi.waitFor(() => expect(tiles()).toHaveLength(4))
  const loop = host.querySelector<HTMLVideoElement>('.gallery-tile video')!
  await vi.waitFor(() => expect(loop.getAttribute('src')).toBe('assets/old.mp4'))
  expect(loop.autoplay && loop.loop && loop.muted && loop.playsInline).toBe(true)
  expect(loop.controls).toBe(false)
  let paused = false
  Object.defineProperty(loop, 'paused', { get: () => paused })
  const pause = vi.spyOn(loop, 'pause').mockImplementation(() => { paused = true; loop.dispatchEvent(new Event('pause')) })
  const play = vi.spyOn(loop, 'play').mockImplementation(async () => { paused = false; loop.dispatchEvent(new Event('play')) })
  loop.dispatchEvent(new Event('play'))
  const toggle = tiles()[3].querySelector<HTMLButtonElement>('.motion-toggle')!
  expect(toggle.getAttribute('aria-label')).toBe('暂停动图')
  toggle.click()
  expect(pause).toHaveBeenCalledTimes(1)
  expect(toggle.getAttribute('aria-label')).toBe('播放动图')
  toggle.click()
  expect(play).toHaveBeenCalledTimes(1)
  expect(document.querySelector('dialog.rich-preview-dialog')).toBeNull()
  expect(tiles()[3].querySelector('input, [role=slider], video[controls]')).toBeNull()
  expect(host.querySelector('.gallery-videos, .gallery-video-cover')).toBeNull()
  expect(markdown()).toContain(clip.replace('onebox-video', 'onebox-animation'))
  tiles()[3].click()
  await vi.waitFor(() => expect(document.querySelector('dialog.rich-preview-dialog video.motion-image')).toBeTruthy())
  document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')!.close()
  await menu(tiles()[3], '显示为视频')
  await vi.waitFor(() => expect(host.querySelector('.gallery-video')).toBeTruthy())
  expect(markdown()).toContain(clip)
})

it('keeps animation playback in the preview bar and removes it on static images', async () => {
  const { tiles } = mount(album + '\n\n[![loop](cover.jpg)](loop.mp4 "onebox-animation")')
  await vi.waitFor(() => expect(tiles()).toHaveLength(4))
  tiles()[3].click()
  const dialog = document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')!
  const toggle = () => dialog.querySelector<HTMLButtonElement>('.rich-preview-dialog-bar .motion-toggle')
  await vi.waitFor(() => expect(toggle()).toBeTruthy())
  const media = dialog.querySelector<HTMLVideoElement>('video.motion-image')!
  expect(dialog.querySelector('.rich-preview-dialog-content button, video[controls], [role=slider]')).toBeNull()
  let paused = false
  Object.defineProperty(media, 'paused', { get: () => paused })
  vi.spyOn(media, 'pause').mockImplementation(() => { paused = true; media.dispatchEvent(new Event('pause')) })
  vi.spyOn(media, 'play').mockImplementation(async () => { paused = false; media.dispatchEvent(new Event('play')) })
  media.dispatchEvent(new Event('play'))
  expect(toggle()!.title).toBe('暂停动图')
  toggle()!.click()
  expect(media.paused).toBe(true)
  expect(toggle()!.title).toBe('播放动图')
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
  expect(media.paused).toBe(false)
  expect(toggle()!.title).toBe('暂停动图')
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
  await vi.waitFor(() => expect(dialog.querySelector('.rich-preview-dialog-content img')).toBeTruthy())
  expect(toggle()).toBeNull()
  expect(media.paused).toBe(true)
  dialog.close()
})

it('imports an X GIF from Add Images as an MP4 in the photo grid', async () => {
  const { host, markdown, tiles } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  vi.spyOn(host.querySelector('.editor-scroll')!, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  vi.spyOn(desktopAttachments, 'videoCover').mockResolvedValue('https://pbs.twimg.com/tweet_video_thumb/loop.jpg')
  vi.spyOn(desktopAttachments, 'stageImages').mockResolvedValue(0)
  vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  const download = vi.spyOn(desktopAttachments, 'downloadVideo').mockResolvedValue({
    animated: true, href: 'assets/loop.mp4', poster: 'assets/loop.jpg', name: 'old world',
  })
  afterUiEvent(() => [...host.querySelectorAll<HTMLButtonElement>('.gallery-action')].find(b => b.textContent?.includes('添加图片'))!.click())
  const picker = document.querySelector<HTMLDialogElement>('.image-picker[open]')!
  const input = picker.querySelector('input')!
  input.value = 'https://x.com/example/status/42/video/1'
  input.dispatchEvent(new Event('input'))
  await vi.waitFor(() => expect(picker.querySelector('.ob-dialog-title')!.textContent).toContain('动图'))
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  await vi.waitFor(() => expect(tiles()).toHaveLength(4), { timeout: 2000 })
  expect(download).toHaveBeenCalledTimes(1)
  expect(host.querySelector('.gallery-video')).toBeNull()
  expect(markdown()).toContain('[![](assets/loop.jpg)](assets/loop.mp4 "onebox-animation")')
  expect(tiles()[3].querySelector('figcaption')).toBeNull()
})

it.each(['video', 'animation'])('keeps %s captions opt-in, editable and removable', async mode => {
  const original = '[![X text](cover.jpg)](file.mp4 "onebox-' + mode + ' width=55")'
  const { host, markdown } = mount('<!--onebox:gallery-->\n\n' + original)
  const tile = () => host.querySelector<HTMLElement>(mode === 'video' ? '.gallery-video' : '.gallery-tile')!
  const caption = () => tile().querySelector('figcaption, .gallery-video-title')?.textContent
  await vi.waitFor(() => expect(tile()).toBeTruthy())
  expect(caption()).toBeUndefined()
  expect(markdown()).toContain(original)
  const set = async (text: string) => {
    tile().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const action = () => [...document.querySelectorAll<HTMLButtonElement>('.gallery-menu button')].find(b => b.textContent?.includes('文案'))
    await vi.waitFor(() => expect(action()).toBeTruthy())
    action()!.click()
    const dialog = document.querySelector<HTMLDialogElement>('.gallery-caption[open]')!
    dialog.querySelector('input')!.value = text
    dialog.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
    await vi.waitFor(() => expect(caption()).toBe(text || undefined))
  }
  await set('我的文案')
  expect(markdown()).toContain('[![我的文案](cover.jpg)](file.mp4 "onebox-' + mode + ' caption width=55")')
  await set('')
  expect(markdown()).toContain('[![](cover.jpg)](file.mp4 "onebox-' + mode + ' width=55")')
})

it('offers the properties of images and videos', async () => {
  const details = vi.fn()
  const { host, tiles } = mount(album + '\n\n[Clip](clip.mp4 "onebox-video")', undefined, { onMediaDetails: details })
  await vi.waitFor(() => expect(host.querySelector('.gallery-video')).toBeTruthy())
  for (const [target, media] of [[tiles()[0], { kind: 'image', href: 'a.png' }], [host.querySelector('.gallery-video')!, { kind: 'video', href: 'clip.mp4' }]] as const) {
    afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const button = [...document.querySelectorAll<HTMLButtonElement>('.gallery-menu button')].find(b => b.textContent === '属性')!
    afterUiEvent(() => button.click())
    expect(details.mock.lastCall![0]).toEqual(media)
  }
})
