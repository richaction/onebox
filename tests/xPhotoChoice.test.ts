import { afterEach, expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { wholeXPost, xPhotoPost } from '../src/core/mediaLinks'
import { desktopAttachments } from '../src/io/tauri'
import { mediaInsertion } from '../src/ui/mediaInsertion'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog').forEach(d => d.remove()) })

const photo = 'https://x.com/someone/status/2129782048038756403/photo/1'

function open(text: string, info: { total: number; selected: number | null; initialIndex?: number; thumbnail?: string } | null) {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '', onUpdate() {} })
  const controller = mediaInsertion('image', handle.editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  const probe = vi.spyOn(desktopAttachments, 'xPostPhotos').mockResolvedValue(info && { ...info, initialIndex: info.initialIndex ?? (info.selected ?? 1) - 1 })
  const download = vi.spyOn(desktopAttachments, 'downloadImages').mockReturnValue(new Promise(() => {}))
  controller.begin({ from: 1, to: 1 }, text)
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  const buttons = () => [...picker.querySelectorAll<HTMLButtonElement>('.ob-dialog-footer button')]
    .filter(b => b.style.display !== 'none').map(b => b.textContent)
  return { picker, probe, download, buttons, editor: handle.editor }
}

it('recognizes X photo links and strips the photo number for the whole post', () => {
  expect(xPhotoPost(photo)).toBe(true)
  expect(xPhotoPost('https://x.com/someone/status/42')).toBe(true)
  expect(xPhotoPost('https://x.com/someone/status/42/video/1')).toBe(false)
  expect(xPhotoPost('https://x.com/someone/status/42/photo/10')).toBe(true)
  expect(wholeXPost('https://x.com/someone/status/42/photo/10')).toBe('https://x.com/someone/status/42')
  expect(xPhotoPost('https://example.com/a.jpg')).toBe(false)
  expect(wholeXPost(photo + '?s=20')).toBe('https://x.com/someone/status/2129782048038756403?s=20')
})

it('offers this photo or picking from the whole post when the post has several photos', async () => {
  const { picker, probe, download, buttons } = open(photo, { total: 4, selected: 1 })
  const stage = vi.spyOn(desktopAttachments, 'stageImages').mockReturnValue(new Promise(() => {}))
  await vi.waitFor(() => expect(buttons()).toEqual(['取消', '挑选图片', '只插入第 1 张']))
  expect(probe).toHaveBeenCalledWith(photo)
  expect(picker.textContent).toContain('这条帖子共有 4 张图')
  ;[...picker.querySelectorAll('button')].find(b => b.textContent === '挑选图片')!.click()
  expect(download).not.toHaveBeenCalled()
  expect(stage.mock.calls[0].slice(0, 3)).toEqual([photo, expect.any(String), true])
  expect(document.querySelector('dialog.image-tray[open]')).toBeTruthy()
})

it('keeps the linked photo on the primary button and Enter', async () => {
  const { picker, download, buttons } = open(photo, { total: 3, selected: 1 })
  await vi.waitFor(() => expect(buttons()).toContain('只插入第 1 张'))
  picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(download.mock.calls[0][1]).toBe(photo)
})

it('stays quiet for single-photo posts, failed lookups and other links', async () => {
  for (const [text, info] of [[photo, { total: 1, selected: 1 }], [photo, null], ['https://example.com/a.jpg', null]] as const) {
    const { probe, buttons } = open(text, info)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(buttons()).toEqual(['取消', '插入'])
    expect(probe).toHaveBeenCalledTimes(text === photo ? 1 : 0)
    cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog').forEach(d => d.remove())
  }
})

it('opens the picking tray for a bare multi-photo post link', async () => {
  const { picker, download, buttons } = open('https://x.com/someone/status/42', { total: 2, selected: null })
  const stage = vi.spyOn(desktopAttachments, 'stageImages').mockReturnValue(new Promise(() => {}))
  await vi.waitFor(() => expect(picker.textContent).toContain('共有 2 张图'))
  expect(buttons()).toEqual(['取消', '挑选图片'])
  picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(download).not.toHaveBeenCalled()
  expect(stage).toHaveBeenCalledTimes(1)
})

it('waits for the photo count and preserves the linked selection in a mixed-media post', async () => {
  const link = photo.replace('/photo/1', '/photo/3')
  const { picker, download, buttons } = open(link, { total: 2, selected: 3, initialIndex: 1 })
  const stage = vi.spyOn(desktopAttachments, 'stageImages').mockReturnValue(new Promise(() => {}))
  picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(download).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(buttons()).toContain('挑选图片'))
  expect(stage).not.toHaveBeenCalled()
  expect(document.querySelector('.image-tray')).toBeNull()
  ;[...picker.querySelectorAll('button')].find(b => b.textContent === '挑选图片')!.click()
  stage.mock.calls[0][3]({ type: 'total', count: 2 })
  expect([...document.querySelectorAll('.image-tray-tile')].map(el => el.getAttribute('aria-pressed')))
    .toEqual(['false', 'true'])
})

it('previews the indicated X photo and imports the original link only after confirmation', async () => {
  const thumb = 'https://pbs.twimg.com/media/second.jpg?name=small'
  const link = photo.replace('/photo/1', '/photo/2')
  const { picker, download, editor } = open(link, { total: 3, selected: 2, thumbnail: thumb })
  vi.spyOn(desktopAttachments, 'stagedUrl').mockReturnValue('asset://preview.jpg')
  vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  const stage = vi.spyOn(desktopAttachments, 'stageImages').mockImplementation(async (_url, _id, _all, emit) => {
    emit({ type: 'item', index: 0, path: '/tmp/preview.jpg', bytes: 120 })
    return 1
  })
  await vi.waitFor(() => expect(picker.querySelector('.image-picker-preview img')?.getAttribute('src')).toBe('asset://preview.jpg'))
  expect(stage.mock.calls.map(call => call[0])).toEqual([thumb])
  const trigger = picker.querySelector<HTMLButtonElement>('button[aria-label="放大预览图片"]')!
  trigger.click()
  const expanded = document.querySelector<HTMLDialogElement>('dialog.rich-preview-dialog[open]')!
  expect(expanded.querySelector('.rich-preview-zoom-tools')).toBeTruthy()
  expect(stage.mock.calls[1][0]).toBe(thumb.replace('name=small', 'name=large'))
  expect(stage.mock.calls[1][2]).toBe(false)
  expect(picker.open).toBe(true)
  expanded.querySelector<HTMLButtonElement>('.rich-preview-close')!.click()
  await vi.waitFor(() => expect(expanded.isConnected).toBe(false))
  expect(document.activeElement).toBe(trigger)
  expect(picker.querySelector('input')!.value).toBe(link)
  expect(editor.state.doc.firstChild!.childCount).toBe(0)
  expect(download).not.toHaveBeenCalled()
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(download.mock.calls[0][1]).toBe(link)
})

it('clears a stale preview on edit and reuses the confirmed direct-link download', async () => {
  const { picker, download } = open('https://example.com/old.jpg', null)
  vi.spyOn(desktopAttachments, 'stagedUrl').mockImplementation(path => 'asset://' + path)
  const discard = vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue()
  const commit = vi.spyOn(desktopAttachments, 'commitStaged').mockReturnValue(new Promise(() => {}))
  const stage = vi.spyOn(desktopAttachments, 'stageImages').mockResolvedValue(1)
  await vi.waitFor(() => expect(stage).toHaveBeenCalledTimes(1))
  const [, oldID, , oldEmit] = stage.mock.calls[0]
  const input = picker.querySelector('input')!
  input.value = 'https://example.com/new.jpg'
  input.dispatchEvent(new Event('input'))
  oldEmit({ type: 'item', index: 0, path: 'old.jpg', bytes: 120 })
  expect(discard).toHaveBeenCalledWith(oldID)
  expect(picker.querySelector('.image-picker-preview img')).toBeNull()
  await vi.waitFor(() => expect(stage).toHaveBeenCalledTimes(2))
  const [, newID, , newEmit] = stage.mock.calls[1]
  newEmit({ type: 'item', index: 0, path: 'new.jpg', bytes: 120 })
  expect(picker.querySelector('.image-picker-preview img')?.getAttribute('src')).toBe('asset://new.jpg')
  picker.querySelector<HTMLButtonElement>('.ob-button-primary')!.click()
  expect(commit.mock.calls[0].slice(1, 3)).toEqual([newID, [0]])
  expect(download).not.toHaveBeenCalled()
})
