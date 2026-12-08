import { afterEach, expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { wholeXPost, xPhotoPost } from '../src/core/mediaLinks'
import { desktopAttachments } from '../src/io/tauri'
import { mediaInsertion } from '../src/ui/mediaInsertion'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog').forEach(d => d.remove()) })

const photo = 'https://x.com/someone/status/2129782048038756403/photo/1'

function open(text: string, info: { total: number; selected: number | null } | null) {
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '', onUpdate() {} })
  const controller = mediaInsertion('image', handle.editor, () => '/vault/doc.md', tray)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); tray.remove() }
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  const probe = vi.spyOn(desktopAttachments, 'xPostPhotos').mockResolvedValue(info)
  const download = vi.spyOn(desktopAttachments, 'downloadImages').mockReturnValue(new Promise(() => {}))
  controller.begin({ from: 1, to: 1 }, text)
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  const buttons = () => [...picker.querySelectorAll<HTMLButtonElement>('.ob-dialog-footer button')]
    .filter(b => b.style.display !== 'none').map(b => b.textContent)
  return { picker, probe, download, buttons }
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
  await vi.waitFor(() => expect(buttons()).toEqual(['取消', '挑选全部 4 张…', '只插入第 1 张']))
  expect(probe).toHaveBeenCalledWith(photo)
  expect(picker.textContent).toContain('这条帖子共有 4 张图')
  ;[...picker.querySelectorAll('button')].find(b => b.textContent === '挑选全部 4 张…')!.click()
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
  await vi.waitFor(() => expect(picker.textContent).toContain('共有 2 张图，下载后勾选要插入的'))
  expect(buttons()).toEqual(['取消', '挑选全部 2 张…'])
  picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(download).not.toHaveBeenCalled()
  expect(stage).toHaveBeenCalledTimes(1)
})
