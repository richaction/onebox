import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import EditorShell, { type GalleryControl } from '../src/ui/EditorShell'
import type { EditorHandle } from '../src/core/editor'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog, .gallery-lightbox, .gallery-menu').forEach(el => el.remove()) })

const album = '<!--onebox:gallery-->\n\n# 旅行\n\n![海](a.png)\n\n![山](b.png)\n\n![河](c.png)\n\n一段说明'

function mount(markdown: string, slot?: HTMLElement) {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  let control: GalleryControl | undefined
  const dispose = render(() => createComponent(EditorShell, {
    markdown, onReady: (value) => { handle = value }, onUpdate: vi.fn(), imageContext: () => '/vault/album.md',
    onGallery: (value) => { control = value }, galleryTools: slot && (() => slot),
  }), host)
  cleanup = () => { dispose(); host.remove() }
  const tiles = () => [...host.querySelectorAll<HTMLElement>('.gallery-tile')]
  const order = () => tiles().map(tile => tile.querySelector('img')?.getAttribute('src'))
  return { host, handle, control: () => control!, tiles, order, markdown: () => handle.toMarkdown() }
}

it('opens a gallery file as a photo grid and keeps the editor mounted but hidden', async () => {
  const { host, tiles, order } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  expect(host.querySelector<HTMLElement>('.editor-mount')!.hidden).toBe(true)
  expect(host.querySelector('.gallery-heading')!.textContent).toBe('旅行')
  expect(host.querySelector('.gallery-text')!.textContent).toBe('一段说明')
  expect(order()).toEqual(['a.png', 'b.png', 'c.png'])
  expect(host.querySelector('.gallery-count')!.textContent).toBe('画廊 · 3 张')
})

it('toggles gallery mode as a document change and back', async () => {
  const { host, control, markdown } = mount('![a](a.png)\n\n![b](b.png)')
  await vi.waitFor(() => expect(control()).toBeTruthy())
  expect(control().layout()).toBeNull()
  afterUiEvent(() => control().toggle())
  expect(control().layout()).toBe('portrait')
  expect(markdown()).toBe('<!--onebox:gallery-->\n\n![a](a.png)\n\n![b](b.png)')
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

it('browses in the shared image preview, paging with the arrow keys', async () => {
  const { tiles } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  const preview = () => document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog')
  // A single click opens the preview.
  afterUiEvent(() => tiles()[0].click())
  const shown = () => preview()!.querySelector('.rich-preview-dialog-content img')?.getAttribute('src')
  const status = () => preview()!.querySelector('.rich-preview-pager')!.textContent
  await vi.waitFor(() => expect(shown()).toBe('a.png'))
  expect(status()).toBe('1 / 3 · 海')
  expect(preview()!.querySelector<HTMLButtonElement>('.rich-preview-step[aria-label^="上一张"]')!.disabled).toBe(true)
  // The same preview as the editor: zoom controls are there too.
  expect(preview()!.querySelector('.rich-preview-zoom-tools')).toBeTruthy()
  // The bar, counter included, still drags the window.
  const bar = preview()!.querySelector('.rich-preview-dialog-bar')!
  expect(bar.querySelector('.rich-preview-pager')!.hasAttribute('data-tauri-drag-region')).toBe(true)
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

it('deletes with the Delete key and reorders by dragging, both undoable edits', async () => {
  const { tiles, order, markdown, handle } = mount(album)
  await vi.waitFor(() => expect(tiles()).toHaveLength(3))
  // Drag 河 before 海: drop on the left half of the first tile.
  vi.spyOn(tiles()[0], 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
  const drag = (type: string, target: HTMLElement, x = 0) => afterUiEvent(() =>
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: x })))
  drag('dragstart', tiles()[2])
  drag('dragover', tiles()[0], 20)
  drag('drop', tiles()[0], 20)
  expect(order()).toEqual(['c.png', 'a.png', 'b.png'])
  expect(markdown()).toContain('![河](c.png)\n\n![海](a.png)')
  afterUiEvent(() => tiles()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })))
  expect(order()).toEqual(['c.png', 'b.png'])
  expect(markdown()).not.toContain('a.png')
  afterUiEvent(() => handle.editor.commands.undo())
  expect(order()).toEqual(['c.png', 'a.png', 'b.png'])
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
