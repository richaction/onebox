import { flush } from 'solid-js'
import { createComponent, render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { folderId, folderPath, reorder } from '../src/core/noteOrder'
import { afterUiEvent } from './uiEvents'
import { announceRestore } from '../src/io/newsBackup'
import { noteOrder } from '../src/io/noteOrder'
import { desktopWorkspace } from '../src/io/tauri'
import WorkspaceSidebar from '../src/ui/WorkspaceSidebar'

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

it('names folders the same wherever they lie', () => {
  const [home, work] = [['/Users/a/Cloud/Reader', '/Users/a/Cloud/Studio'], ['/Volumes/x/Reader', '/other/Studio']]
  expect(folderId(home, '/Users/a/Cloud/Reader/X 学习')).toBe('Reader/X 学习')
  expect(folderPath(work, 'Reader/X 学习')).toBe('/Volumes/x/Reader/X 学习')
  expect([folderId(home, '/Users/a/Cloud/Reader'), folderPath(work, 'Reader')]).toEqual(['Reader', '/Volumes/x/Reader'])
  // Not in the workspace, two with the same name, or out of the folder: left alone.
  expect([folderId(home, '/Users/a/Cloud/Reader2'), folderId(['/a/Notes', '/b/Notes'], '/a/Notes'), folderPath(home, 'Else'), folderPath(home, 'Reader/../x')]).toEqual([undefined, undefined, undefined, undefined])
})

it('keeps the place of a file that is still on its way', () => {
  expect(reorder(['c', 'a'], ['a', 'x', 'c', 'y'])).toEqual(['c', 'y', 'a', 'x'])
  expect(reorder(['b', 'a'], ['first', 'a', 'b'])).toEqual(['first', 'b', 'a'])
  expect(reorder(['a'], [])).toEqual(['a'])
})

it('follows the order that was set last on another computer, and keeps it here', async () => {
  const root = '/cloud/Reader'
  const file = (name: string) => ({ path: `${root}/${name}`, name, directory: false, markdown: true })
  const entries = ['a.md', 'b.md', 'c.md'].map(file)
  localStorage.setItem('onebox:workspace-order:' + root, JSON.stringify({ [root]: ['b.md', 'a.md', 'c.md'].map(name => `${root}/${name}`) }))
  vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue(entries)
  vi.spyOn(noteOrder, 'enabled').mockReturnValue(true)
  const load = vi.spyOn(noteOrder, 'load').mockImplementation(async known => known)
  const save = vi.spyOn(noteOrder, 'save').mockResolvedValue()
  const host = document.body.appendChild(document.createElement('div'))
  const noop = vi.fn()
  const dispose = render(() => createComponent(WorkspaceSidebar, { workspace: { root, entries }, visible: true, restoring: false, active: null, revision: 0,
    onOpen: noop, onOpenFile: noop, onOpenWorkspace: noop, onRevealLocation: noop, onCreate: noop, onTrash: noop, onRename: noop, onMove: noop, onPaste: noop } as never), host)
  const names = () => [...host.querySelectorAll(`ul[data-workspace-folder="${root}"] > li > .workspace-row .workspace-entry-name`)].map(node => node.textContent)
  try {
    expect(names()).toEqual(['b.md', 'a.md', 'c.md'])
    // What this window had before is taken in once.
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith({ Reader: ['b.md', 'a.md', 'c.md'] }))
    load.mockResolvedValue({ Reader: ['c.md', 'later.md', 'b.md', 'a.md'], Elsewhere: ['x'] })
    announceRestore()
    await vi.waitFor(() => { flush(); expect(names()).toEqual(['c.md', 'b.md', 'a.md']) })
    // It is there after a restart, and is not sent back as if it had been decided here.
    expect(JSON.parse(localStorage.getItem('onebox:workspace-order:' + root)!)[root]).toEqual(['c.md', 'later.md', 'b.md', 'a.md'].map(name => `${root}/${name}`))
    expect(save).not.toHaveBeenCalled()
  } finally { dispose() }
})

it('puts the workspace folders in an order of their own, the same on every computer', async () => {
  const folders = ['/cloud/Studio', '/cloud/Inbox']
  vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue([])
  vi.spyOn(noteOrder, 'enabled').mockReturnValue(true)
  const load = vi.spyOn(noteOrder, 'load').mockImplementation(async known => known)
  const save = vi.spyOn(noteOrder, 'save').mockResolvedValue()
  const host = document.body.appendChild(document.createElement('div'))
  const noop = vi.fn()
  const dispose = render(() => createComponent(WorkspaceSidebar, { workspace: { root: '/cloud/Reader', entries: [], folders }, visible: true, restoring: false, active: null, revision: 0,
    onOpen: noop, onOpenFile: noop, onOpenWorkspace: noop, onRevealLocation: noop, onCreate: noop, onTrash: noop, onRename: noop, onMove: noop, onPaste: noop } as never), host)
  const rows = () => [...host.querySelectorAll<HTMLElement>('.workspace-linked-roots > li > .workspace-row')]
  const names = () => rows().map(row => row.querySelector('.workspace-entry-name')!.textContent)
  try {
    expect(names()).toEqual(['Reader', 'Studio', 'Inbox'])
    await vi.waitFor(() => expect(load.mock.calls[0]![0]['/']).toEqual(['Reader', 'Studio', 'Inbox']))
    for (const [i, row] of rows().entries()) vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, i * 32, 200, 32))
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => rows()[0])
    const pointer = (type: string, y: number, buttons: number) => new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: 30, clientY: y, button: 0, buttons })
    afterUiEvent(() => rows()[2].querySelector('button')!.dispatchEvent(pointer('pointerdown', 80, 1)))
    afterUiEvent(() => window.dispatchEvent(pointer('pointermove', 5, 1)))
    expect(rows()[0].parentElement!.classList.contains('workspace-drop-before')).toBe(true)
    afterUiEvent(() => window.dispatchEvent(pointer('pointerup', 5, 0)))
    expect(names()).toEqual(['Inbox', 'Reader', 'Studio'])
    expect(noop).not.toHaveBeenCalled()
    expect(save.mock.calls).toEqual([['/', ['Inbox', 'Reader', 'Studio']]])
    await Promise.resolve()
    // Set on the other computer, which has a folder more.
    load.mockResolvedValue({ '/': ['Studio', 'Work', 'Reader', 'Inbox'] })
    announceRestore()
    await vi.waitFor(() => { flush(); expect(names()).toEqual(['Studio', 'Reader', 'Inbox']) })
  } finally { dispose() }
})
