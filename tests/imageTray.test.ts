import { afterEach, expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { serializeMarkdown } from '../src/core/markdown'
import { desktopAttachments, type StageEvent } from '../src/io/tauri'
import { mediaInsertion } from '../src/ui/mediaInsertion'

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, save: async () => null }))

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); document.querySelectorAll('dialog').forEach(d => d.remove()) })

const post = 'https://x.com/someone/status/42'

/** Opens the image dialog for a 3-photo post and confirms, which opens the tray. */
async function openTray(append = false) {
  const mount = document.body.appendChild(document.createElement('div'))
  const notices = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '前文', onUpdate() {} })
  const { editor } = handle
  const controller = mediaInsertion('image', editor, () => '/vault/doc.md', notices)
  cleanup = () => { controller.destroy(); handle.destroy(); mount.remove(); notices.remove() }
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'checkImageBudget').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'xPostPhotos').mockResolvedValue({ total: 3, selected: null, initialIndex: 0 })
  vi.spyOn(desktopAttachments, 'stagedUrl').mockImplementation(path => 'asset://' + path)
  const discard = vi.spyOn(desktopAttachments, 'discardStaged').mockResolvedValue(undefined)
  let emit!: (event: StageEvent) => void
  let finishStage!: (count: number) => void
  vi.spyOn(desktopAttachments, 'stageImages').mockImplementation((_text, _id, _all, onEvent) => {
    emit = onEvent
    return new Promise(done => { finishStage = done })
  })
  const commit = vi.spyOn(desktopAttachments, 'commitStaged').mockImplementation(async (_doc, _id, picks) =>
    picks.map(index => ({ href: `assets/p${index + 1}.png`, name: `p${index + 1}.png`, image: true })))
  const end = editor.state.doc.content.size - 1
  controller.begin(append ? 'end' : { from: end, to: end }, post)
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  await vi.waitFor(() => expect(picker.textContent).toContain('共有 3 张图'))
  picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  const tray = document.querySelector<HTMLDialogElement>('dialog.image-tray[open]')!
  expect(tray).toBeTruthy()
  emit({ type: 'total', count: 3 })
  const tiles = () => [...tray.querySelectorAll<HTMLButtonElement>('.image-tray-tile')]
  const button = (label: string) => [...tray.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)!
  const status = () => tray.querySelector('.image-tray-status')!.textContent
  const confirm = () => tray.querySelector<HTMLButtonElement>('.ob-button-primary')!
  return { editor, tray, tiles, button, status, confirm, emit, finishStage, commit, discard }
}

it('lists images as they download, retries a failure, and inserts the ticked ones in tray order', async () => {
  const { editor, tiles, button, status, confirm, emit, finishStage, commit, discard } = await openTray()
  expect(tiles()).toHaveLength(3)
  expect(tiles().every(tile => tile.dataset.state === 'loading')).toBe(true)
  emit({ type: 'item', index: 0, path: '/tmp/s/001.png', bytes: 2048 })
  emit({ type: 'failed', index: 1, error: '服务器返回 HTTP 500' })
  emit({ type: 'item', index: 2, path: '/tmp/s/003.png', bytes: 1048576 })
  finishStage(3)
  expect(tiles().map(tile => tile.dataset.state)).toEqual(['ready', 'failed', 'ready'])
  expect(tiles()[0].querySelector('img')!.getAttribute('src')).toBe('asset:///tmp/s/001.png')
  // The bare post initially selects only the first photo.
  expect(status()).toContain('已选 1 / 3')
  expect(status()).toContain('1 张失败')
  expect(confirm().textContent).toBe('插入 1 张')
  expect(tiles().map(tile => tile.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false'])
  button('全选').click()
  expect(confirm().disabled).toBe(true)

  vi.spyOn(desktopAttachments, 'retryStaged').mockResolvedValue({ type: 'item', index: 1, path: '/tmp/s/002.png', bytes: 4096 })
  tiles()[1].click()
  await vi.waitFor(() => expect(tiles()[1].dataset.state).toBe('ready'))
  expect(confirm().textContent).toBe('插入 3 张')

  // Untick the first image, then drag the third before the second.
  tiles()[0].click()
  expect(tiles()[0].getAttribute('aria-pressed')).toBe('false')
  expect(confirm().textContent).toBe('插入 2 张')
  tiles()[2].dispatchEvent(new Event('dragstart'))
  tiles()[1].dispatchEvent(new Event('drop', { cancelable: true }))
  expect(tiles().map(tile => tile.querySelector('.image-tray-number')!.textContent)).toEqual(['1', '3', '2'])

  button('全选').click()
  button('清空').click()
  expect(confirm().disabled).toBe(true)
  button('全选').click()
  tiles()[0].click()
  confirm().click()
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('p3.png'))
  expect(commit.mock.calls[0][2]).toEqual([2, 1])
  expect(serializeMarkdown(editor.state.doc).trim()).toBe('前文\n\n![p3.png](assets/p3.png)\n\n![p2.png](assets/p2.png)')
  expect(discard).not.toHaveBeenCalled()
})

it('inserts the picks as one grid paragraph when chosen', async () => {
  const { editor, button, confirm, emit, finishStage } = await openTray(true)
  editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph', content: [{ type: 'text', text: '新增说明' }] })
  editor.commands.setTextSelection(1)
  for (const index of [0, 1, 2]) emit({ type: 'item', index, path: `/tmp/s/00${index + 1}.png`, bytes: 1 })
  finishStage(3)
  button('全选').click()
  button('组合为网格').click()
  confirm().click()
  await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('p3.png'))
  expect(serializeMarkdown(editor.state.doc).trim())
    .toBe('前文\n\n新增说明\n\n![p1.png](assets/p1.png)\n![p2.png](assets/p2.png)\n![p3.png](assets/p3.png)')
})

it('discards the downloads and steps back to the link dialog when the tray is cancelled', async () => {
  const { editor, button, emit, commit, discard } = await openTray()
  emit({ type: 'item', index: 0, path: '/tmp/s/001.png', bytes: 1 })
  button('取消').click()
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1))
  expect(commit).not.toHaveBeenCalled()
  expect(serializeMarkdown(editor.state.doc).trim()).toBe('前文')
  expect(document.querySelector('dialog.image-tray[open]')).toBeNull()
  // Back at the first step, with the same link, so another choice is one click away.
  const picker = document.querySelector<HTMLDialogElement>('dialog.image-picker[open]')!
  expect(picker.querySelector('input')!.value).toBe(post)
  await vi.waitFor(() => expect(picker.textContent).toContain('共有 3 张图'))
})
