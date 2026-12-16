import { afterEach, expect, it, vi } from 'vitest'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { desktopWorkspace } from '../src/io/tauri'
import { openAssetCleanup } from '../src/ui/assetCleanup'
import WorkspaceSidebar from '../src/ui/WorkspaceSidebar'
import { afterUiEvent } from './uiEvents'

const items = [
  { name: '1234567890ab.mp4', bytes: 21062773, hash: 'one' },
  { name: 'abcdefabc123.pdf', bytes: 66719, hash: 'two' },
]
const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent === label)!
const boxes = () => [...document.querySelectorAll<HTMLInputElement>('.asset-cleanup input')]

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

it('offers cleanup in the assets folder menu only', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const onCleanAssets = vi.fn()
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root: '/work', entries: ['docs', 'assets'].map(name => ({
      name, path: '/work/' + name, directory: true, markdown: false,
    })) },
    visible: true, restoring: false, active: null, revision: 0, onCleanAssets,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const show = (folder: string) => afterUiEvent(() => host.querySelector<HTMLButtonElement>(
    '[data-workspace-entry="/work/' + folder + '"] > .workspace-row-action')!.click())
  try {
    show('docs')
    expect(button('清理未引用附件…')).toBeUndefined()
    show('assets')
    afterUiEvent(() => button('清理未引用附件…').click())
    expect(onCleanAssets).toHaveBeenCalledExactlyOnceWith('/work/assets')
  } finally {
    dispose()
  }
})

it('moves only explicitly checked attachments after saving, with Windows paths', async () => {
  const scan = vi.spyOn(desktopWorkspace, 'unusedAssets').mockResolvedValueOnce(items).mockResolvedValueOnce([items[1]])
  const save = vi.fn(async () => true)
  const done = openAssetCleanup('C:\\notes', 'C:\\notes\\assets', save)
  await vi.waitFor(() => expect(boxes()).toHaveLength(3))
  expect(button('移到废纸篓').disabled).toBe(true)
  const [all, first] = boxes()
  all.click()
  first.click()
  expect(all.indeterminate).toBe(true)
  expect(document.querySelector('[role=status]')?.textContent).toContain('已选 1 个')
  button('移到废纸篓').click()
  expect(await done).toEqual(['C:\\notes\\assets\\abcdefabc123.pdf'])
  expect(save).toHaveBeenCalledOnce()
  expect(scan).toHaveBeenLastCalledWith('C:\\notes\\assets', [items[1]])
})

it('does not move anything after a save failure or cancellation', async () => {
  const scan = vi.spyOn(desktopWorkspace, 'unusedAssets').mockResolvedValue(items)
  const done = openAssetCleanup('/notes', '/notes/assets', async () => false)
  await vi.waitFor(() => expect(boxes()).toHaveLength(3))
  boxes()[0].click()
  button('移到废纸篓').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('保存失败'))
  button('取消').click()
  expect(await done).toEqual([])
  expect(scan).toHaveBeenCalledExactlyOnceWith('/notes/assets')
})

it('requires a fresh selection after a reference changes', async () => {
  vi.spyOn(desktopWorkspace, 'unusedAssets').mockResolvedValueOnce(items)
    .mockRejectedValueOnce('附件或引用已变化').mockResolvedValueOnce([])
  const done = openAssetCleanup('/notes', '/notes/assets', async () => true)
  await vi.waitFor(() => expect(boxes()).toHaveLength(3))
  boxes()[0].click()
  button('移到废纸篓').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('引用已变化'))
  button('重新扫描').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('没有发现可清理的附件'))
  expect(button('移到废纸篓')).toBeUndefined()
  button('完成').click()
  expect(await done).toEqual([])
})
