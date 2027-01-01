import { createComponent, createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { afterUiEvent } from './uiEvents'
import { expect, it, vi } from 'vitest'
import WorkspaceSidebar, { type WorkspaceSelection } from '../src/ui/WorkspaceSidebar'
import WorkspaceResizeHandle from '../src/ui/WorkspaceResizeHandle'
import FileName from '../src/ui/FileName'
import { setShowAssets } from '../src/io/assetMaintenance'
import { desktopWorkspace } from '../src/io/tauri'
import type { NotePreview } from '../src/io/knowledge'
import { noteOrder } from '../src/io/noteOrder'
import { enableButtonClickTolerance } from '../src/core/buttonClickTolerance'
import WorkspaceSelectionPreview from '../src/ui/WorkspaceSelectionPreview'
import ViewerFrame from '../src/ui/ViewerFrame'
import { customizeArchivePreview } from '../src/ui/archivePreview'

function tapToolbar(button: HTMLButtonElement) {
  Object.defineProperty(button, 'setPointerCapture', { value: vi.fn() })
  for (const type of ['pointerdown', 'pointerup']) {
    afterUiEvent(() => button.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
      pointerType: 'mouse', isPrimary: true, pointerId: 1, buttons: type === 'pointerdown' ? 1 : 0 })))
  }
}

it('marks notes in gallery mode on the right, as the window or the file says', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const entry = (name: string, gallery?: boolean) => ({ path: '/work/' + name, name, directory: false, markdown: true, gallery })
  const marks = (known?: (entry: { path: string }) => boolean) => {
    const dispose = render(() => createComponent(WorkspaceSidebar, {
      workspace: { root: '/work', entries: [entry('a.md', true), entry('b.md'), entry('c.md.age')] }, gallery: known,
      visible: true, restoring: false, active: null, revision: 0,
      onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
      onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
    }), host)
    const found = ['a.md', 'b.md', 'c.md.age'].map(name => [...host.querySelectorAll(`[data-workspace-entry="/work/${name}"] [data-file-icon]`)].map(icon => icon.getAttribute('data-file-icon')))
    dispose()
    return found
  }
  expect(marks()).toEqual([['document', 'gallery'], ['document'], ['document', 'lock']])
  expect(marks(({ path }) => path !== '/work/a.md')).toEqual([['document'], ['document', 'gallery'], ['document', 'gallery', 'lock']])
  host.remove()
})

it('remembers a collapsed primary root without hiding other roots', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = '/work'
  const linked = '/notes'
  const key = `onebox:workspace-root-collapsed:${root}`
  const previous = localStorage.getItem(key)
  localStorage.removeItem(key)
  const icons = { 'guide.md': 'document', 'photo.JPG': 'image', 'diagram.png': 'image', 'clip.mp4': 'video',
    'track.flac': 'audio', 'report.pdf': 'pdf', 'data.csv': 'spreadsheet', 'deck.pptx': 'slides',
    'backup.tar.gz': 'archive', 'app.tsx': 'code', 'unknown.bin': 'file' }
  const mount = () => render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, folders: [linked], entries: Object.keys(icons).map(name => ({
      path: `${root}/${name}`, name, directory: false, markdown: name.endsWith('.md'),
    })) },
    visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  let dispose = mount()
  const button = () => host.querySelector<HTMLButtonElement>('.workspace-root-toggle')!
  const body = () => host.querySelector<HTMLElement>('.workspace-root-entries')!
  try {
    for (const [name, icon] of Object.entries(icons)) {
      const file = host.querySelector(`[data-workspace-entry="${root}/${name}"] .workspace-row-button`)!
      expect(file.firstElementChild?.getAttribute('data-file-icon')).toBe(icon)
    }
    expect(button().firstElementChild?.classList.contains('workspace-chevron')).toBe(true)
    expect(button().getAttribute('aria-expanded')).toBe('true')
    expect(button().querySelector('[data-file-icon="folder-open"]')).not.toBeNull()
    afterUiEvent(() => button().click())
    expect(button().querySelector('[data-file-icon="folder"]')).not.toBeNull()
    expect(body().hidden).toBe(true)
    expect([...host.querySelectorAll('.workspace-linked-roots > li > .workspace-row')].map(row => row.getAttribute('data-workspace-entry'))).toEqual([root, linked])
    expect(body().contains(host.querySelector(`[data-workspace-entry="${linked}"]`)!)).toBe(false)
    expect(host.querySelector(`.workspace-linked-roots [data-workspace-entry="${linked}"]`)).toBeTruthy()
    dispose()
    dispose = mount()
    expect(button().getAttribute('aria-expanded')).toBe('false')
    expect(body().hidden).toBe(true)
    afterUiEvent(() => button().click())
    expect(body().hidden).toBe(false)
    expect(body().textContent).toContain('guide.md')
  } finally {
    dispose()
    host.remove()
    if (previous === null) localStorage.removeItem(key)
    else localStorage.setItem(key, previous)
  }
})

it.each(['document.typ', 'document.typst', 'artwork.PSD', 'layout.idml'])('offers external opening for %s without loading the preview frame', (name) => {
  const host = document.createElement('div')
  const onSettled = vi.fn()
  const prepare = vi.spyOn(desktopWorkspace, 'preparePreview')
  document.body.append(host)
  const dispose = render(() => createComponent(ViewerFrame, {
    entry: { name, path: name, directory: false, markdown: false },
    onClose: vi.fn(), onSaveHint: vi.fn(), onInteract: vi.fn(), onImageState: vi.fn(), onSettled, pdfOutlineOpen: false,
  }), host)
  try {
    expect(host.querySelector('iframe')).toBeNull()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('可以使用「打开方式」')
    expect(onSettled).toHaveBeenCalledWith(false)
    expect(prepare).not.toHaveBeenCalled()
  } finally {
    dispose()
    prepare.mockRestore()
    host.remove()
  }
})

it('cuts and copies from the multiselection preview on release', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const stop = enableButtonClickTolerance(document)
  const copy = vi.fn()
  const dispose = render(() => createComponent(WorkspaceSelectionPreview, {
    selection: { selectOnly: vi.fn(), entries: () => [], showOverview: () => true, canCopy: () => true, cutPaths: () => new Set(),
      copy, remove: vi.fn(), message: () => undefined, onKeyDown: vi.fn() },
    onFilePreviewOpenChange: vi.fn(), onOpenExternal: vi.fn(), onSaveHint: vi.fn(), saveHint: '',
  }), host)
  try {
    const [cut, duplicate] = host.querySelectorAll<HTMLButtonElement>('header button')
    tapToolbar(cut)
    tapToolbar(duplicate)
    expect(copy.mock.calls).toEqual([[true], [false]])
  } finally {
    dispose()
    stop()
    host.remove()
  }
})

it('returns from an archive entry to the directory on release', () => {
  const shell = document.createElement('div')
  shell.innerHTML = `<div class="archive-sidebar"><input class="archive-search"><div class="archive-list"></div></div>
    <div class="archive-preview"><div class="archive-preview-toolbar"></div></div>`
  document.body.append(shell)
  const stop = enableButtonClickTolerance(document)
  const dispose = customizeArchivePreview(shell)
  try {
    shell.classList.add('ob-archive-detail')
    tapToolbar(shell.querySelector('.ob-archive-back')!)
    expect(shell.classList.contains('ob-archive-detail')).toBe(false)
  } finally {
    dispose?.()
    stop()
    shell.remove()
  }
})

it('ends a sidebar resize when the release misses the handle and lets the other handle drag', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const [workspaceWidth, setWorkspaceWidth] = createSignal(258)
  const [aiWidth, setAiWidth] = createSignal(306)
  const workspaceResizing = vi.fn()
  const aiResizing = vi.fn()
  const keys = ['onebox:workspace-width', 'onebox:ai-sidebar-width']
  const saved = keys.map((key) => localStorage.getItem(key))
  const dispose = render(() => [
    createComponent(WorkspaceResizeHandle, { get width() { return workspaceWidth() },
      onWidth: setWorkspaceWidth, onResize: workspaceResizing }),
    createComponent(WorkspaceResizeHandle, { get width() { return aiWidth() },
      onWidth: setAiWidth, onResize: aiResizing }),
  ], host)
  const [left, right] = host.querySelectorAll('div')
  for (const handle of [left, right]) {
    let captured = false
    Object.assign(handle, {
      setPointerCapture: () => { captured = true },
      hasPointerCapture: () => captured,
      releasePointerCapture: () => { captured = false },
    })
  }
  const pointer = (target: EventTarget, type: string, x: number, buttons = 1) =>
    afterUiEvent(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1,
      pointerType: 'mouse', clientX: x, button: 0, buttons })))
  try {
    pointer(left, 'pointerdown', 258)
    pointer(left, 'pointermove', 263)
    expect(workspaceWidth()).toBe(258)
    pointer(left, 'pointermove', 278)
    expect(workspaceWidth()).toBe(278)

    pointer(window, 'pointerup', 280, 0)
    expect(workspaceResizing.mock.calls.map(([value]) => value)).toEqual([true, false])
    expect(left.hasPointerCapture(1)).toBe(false)
    expect(workspaceWidth()).toBe(280)

    pointer(right, 'pointerdown', 718)
    pointer(right, 'pointermove', 738)
    expect(aiWidth()).toBe(326)
    // A second press still ends a resize if the platform never delivered its up.
    pointer(left, 'pointerdown', 278)
    pointer(left, 'pointermove', 268)
    pointer(window, 'pointerup', 268, 0)
    expect(aiResizing.mock.calls.map(([value]) => value)).toEqual([true, false])
    expect(right.hasPointerCapture(1)).toBe(false)
    expect(workspaceWidth()).toBe(270)
  } finally {
    dispose()
    host.remove()
    for (const [index, key] of keys.entries()) {
      if (saved[index] === null) localStorage.removeItem(key)
      else localStorage.setItem(key, saved[index])
    }
  }
})

it('saves the document title after a click moves focus to another control', async () => {
  const host = document.createElement('div')
  const target = document.createElement('button')
  document.body.append(host, target)
  const save = vi.fn()
  const addListener = window.addEventListener.bind(window)
  let attachedAfterMount = false
  const listeners = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'blur') attachedAfterMount = host.querySelector('input')?.isConnected === true
    addListener(type, listener, options)
  })
  const dismiss = render(() => createComponent(FileName, {
    name: 'note.md',
    edit: { stem: 'renamed', onInput: () => {}, onPause: () => {}, onSave: save, onCancel: () => {} },
  }), host)
  try {
    expect(attachedAfterMount).toBe(true)
    const click = vi.fn(() => expect(save).not.toHaveBeenCalled())
    target.addEventListener('click', click)
    host.querySelector('input')!.focus()
    afterUiEvent(() => target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    target.focus()
    afterUiEvent(() => target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(save).not.toHaveBeenCalled()
    afterUiEvent(() => target.click())
    expect(click).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
  } finally {
    dismiss()
    listeners.mockRestore()
    host.remove()
    target.remove()
  }
})

it('hides assets folders by default and restores them last without changing saved order', async () => {
  const root = '/asset-order'
  const reader = root + '/Reader'
  const entry = (parent: string, name: string, directory = false) => ({
    path: parent + '/' + name, name, directory, markdown: name.endsWith('.md'),
  })
  const children = [entry(reader, 'assets', true), entry(reader, 'notes', true),
    entry(reader, 'a.md'), entry(reader, 'b.md'), entry(reader, 'new.pdf')]
  const load = vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue(children)
  const key = 'onebox:workspace-order:' + root
  const saved = JSON.stringify({ [reader]: ['b.md', 'assets', 'notes', 'a.md'].map(name => reader + '/' + name) })
  localStorage.setItem(key, saved)
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [entry(root, 'Assets', true), entry(root, 'Reader', true),
      entry(root, 'assets'), entry(root, 'last.md')] },
    visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const names = (path: string) => [...host.querySelectorAll(`ul[data-workspace-folder="${path}"] > li > .workspace-row`)]
    .map(row => row.querySelector('.workspace-entry-name')?.textContent)
  try {
    expect(names(root)).toEqual(['Reader', 'assets', 'last.md'])
    afterUiEvent(() => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${reader}"] > button`)!.click())
    await vi.waitFor(() => expect(names(reader)).toEqual(['b.md', 'notes', 'a.md', 'new.pdf']))
    afterUiEvent(() => setShowAssets(true))
    expect(names(root)).toEqual(['Reader', 'assets', 'last.md', 'Assets'])
    expect(names(reader)).toEqual(['b.md', 'notes', 'a.md', 'new.pdf', 'assets'])
    expect(localStorage.getItem(key)).toBe(saved)
  } finally {
    dispose()
    setShowAssets(false)
    host.remove()
    load.mockRestore()
    localStorage.removeItem(key)
  }
})

it('keeps the sidebar steady on open and remembers contextual placement after remount', async () => {
  const root = '/pin-test'
  const folder = { path: `${root}/folder`, name: 'folder', directory: true, markdown: false }
  const file = (name: string, parent = root) => ({ path: `${parent}/${name}`, name, directory: false, markdown: name.endsWith('.md') })
  const first = file('first.md')
  const second = file('second.pdf')
  const nested = file('note.md', folder.path)
  const dotfile = file('.gitignore', folder.path)
  const subfolder = { path: `${folder.path}/child`, name: 'child', directory: true, markdown: false }
  let children = [subfolder, file('.DS_Store', folder.path), dotfile, nested]
  const load = vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async (_root, parent) =>
    parent === folder.path ? children : [file('.DS_Store'), folder, first, second])
  const orderKey = `onebox:workspace-order:${root}`
  const savedOrder = JSON.stringify({ [root]: [folder.path, first.path, second.path] })
  localStorage.setItem(orderKey, savedOrder)
  const [active, setActive] = createSignal<string | null>(first.path)
  const [revision, setRevision] = createSignal(0)
  const host = document.createElement('div')
  document.body.append(host)
  const noop = () => {}
  vi.useFakeTimers()
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  const mount = () => render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [file('.DS_Store'), folder, first, second] },
    visible: true, restoring: false, get active() { return active() }, get revision() { return revision() },
    onOpen: (entry) => setActive(entry.path), onOpenFile: async () => { setActive(nested.path); return nested.path }, onOpenWorkspace: noop,
    onRevealLocation: async () => {},
    onCreate: async (parent, name, _directory, onCreated) => {
      const entry = file(name, parent)
      children = [...children, entry]
      onCreated(entry)
      setRevision((value) => value + 1)
      setActive(entry.path)
    },
    onTrash: async () => {}, onRename: async (entry) => entry.path,
    onMove: async () => {}, onPaste: async () => {},
  }), host)
  let dispose = mount()
  const names = (path: string) => [...host.querySelectorAll(`ul[data-workspace-folder="${path}"] > li > .workspace-row`)]
    .map((row) => row.getAttribute('data-workspace-entry'))
  const choose = (path: string, action: string) => {
    afterUiEvent(() => host.querySelector(`[data-workspace-entry="${path}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    afterUiEvent(() => buttons.find((button) => button.textContent === action)!.click())
  }

  try {
    expect(names(root)).toEqual([folder.path, first.path, second.path])
    const button = host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${second.path}"] > button`)!
    afterUiEvent(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(names(root)).toEqual([folder.path, first.path, second.path])
    expect(button.getAttribute('aria-current')).toBe('page')
    expect(button.hasAttribute('aria-busy')).toBe(false)
    const other = host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${first.path}"] > button`)!
    afterUiEvent(() => other.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })))
    const input = host.querySelector<HTMLInputElement>('.filename-field input')!
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('first')
    expect(active()).toBe(second.path)
    expect(scroll).not.toHaveBeenCalled()
    afterUiEvent(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(names(root)).toEqual([folder.path, first.path, second.path])

    afterUiEvent(() => setActive(nested.path))
    await vi.advanceTimersByTimeAsync(0)
    expect(names(root)).toEqual([folder.path, first.path, second.path])
    expect(names(folder.path)).toEqual([subfolder.path, dotfile.path, nested.path])
    expect(localStorage.getItem(orderKey)).toBe(savedOrder)

    choose(folder.path, '导入文件到此处…')
    await vi.advanceTimersByTimeAsync(0)
    expect(names(folder.path)).toEqual([nested.path, subfolder.path, dotfile.path])

    choose(nested.path, '新建文件夹…')
    const sibling = host.querySelector<HTMLInputElement>('input[aria-label="文件夹名称"]')!
    expect(sibling.closest('[data-workspace-folder]')?.getAttribute('data-workspace-folder')).toBe(folder.path)
    afterUiEvent(() => sibling.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    choose(nested.path, '新建文件…')
    const draft = host.querySelector<HTMLInputElement>('input[aria-label="文件名称"]')!
    expect(draft.closest('li')?.previousElementSibling).toBeNull()
    draft.value = 'added.md'
    afterUiEvent(() => draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await vi.advanceTimersByTimeAsync(0)
    const saved = [`${folder.path}/added.md`, nested.path, subfolder.path, dotfile.path]
    expect(names(folder.path)).toEqual(saved)
    expect(JSON.parse(localStorage.getItem(orderKey)!)[folder.path]).toEqual(saved)
    dispose()
    dispose = mount()
    await vi.advanceTimersByTimeAsync(0)
    expect(names(folder.path)).toEqual(saved)
  } finally {
    dispose()
    vi.useRealTimers()
    scroll.mockRestore()
    load.mockRestore()
    localStorage.removeItem(orderKey)
    host.remove()
  }
})

it.each([['near the top', 22, true], ['near the bottom', 38, true], ['without a final pointermove', 30, false]] as const)(
  'moves a file into a folder on the first drag %s', (_, y, withMove) => {
    const file = { path: '/work/note.md', name: 'note.md', directory: false, markdown: true }
    const folder = { path: '/work/docs', name: 'docs', directory: true, markdown: false }
    const host = document.body.appendChild(document.createElement('div'))
    const onMove = vi.fn(async () => {})
    const dispose = render(() => createComponent(WorkspaceSidebar, {
      workspace: { root: '/work', entries: [file, folder] },
      visible: true, restoring: false, active: null, revision: 0,
      onMove, onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
      onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onPaste: vi.fn(),
    }), host)
    const source = host.querySelector<HTMLElement>('[data-workspace-entry="/work/note.md"]')!
    const target = host.querySelector<HTMLElement>('[data-workspace-entry="/work/docs"]')!
    vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20))
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 200, 20))
    const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target.querySelector('.workspace-entry-name'))
    const send = (type: string, clientY: number) => afterUiEvent(() => source.querySelector('button')!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY,
        button: 0, buttons: type === 'pointerup' ? 0 : 1 })))
    try {
      send('pointerdown', 18)
      send('pointerup', 21)
      expect(onMove).not.toHaveBeenCalled()
      send('pointerdown', 10)
      if (withMove) {
        send('pointermove', y)
        expect(target.classList.contains('workspace-drop-target')).toBe(true)
      }
      send('pointerup', y)
      expect(onMove.mock.calls).toEqual([[file, folder.path]])
      expect(target.classList.contains('workspace-drop-target')).toBe(false)
    } finally {
      hit.mockRestore()
      dispose()
      host.remove()
    }
  },
)

it.each(['move', 'reorder'])('drags selected notes as one batch for %s when grabbing the second note', action => {
  const root = '/multi-drag'
  const [first, other, last] = ['a.md', 'b.md', 'c.md'].map(name => ({
    path: `${root}/${name}`, name, directory: false, markdown: true,
  }))
  const folder = { path: `${root}/docs`, name: 'docs', directory: true, markdown: false }
  const host = document.body.appendChild(document.createElement('div'))
  const onMove = vi.fn(async () => {})
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [first, other, last, folder] },
    visible: true, restoring: false, active: null, revision: 0,
    onMove, onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onPaste: vi.fn(),
  }), host)
  const row = (path: string) => host.querySelector<HTMLElement>(`[data-workspace-entry="${path}"]`)!
  const source = row(last.path).querySelector('button')!
  const target = row(action === 'move' ? folder.path : other.path)
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 200, 20))
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target)
  const send = (type: string, clientY: number) => afterUiEvent(() => source.dispatchEvent(
    new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY,
      button: 0, buttons: type === 'pointerup' ? 0 : 1 })))
  try {
    afterUiEvent(() => row(first.path).querySelector('button')!.click())
    afterUiEvent(() => source.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    send('pointerdown', 50)
    send('pointermove', 75)
    expect([...host.querySelectorAll<HTMLElement>('.workspace-dragged')].map(el => el.dataset.workspaceEntry))
      .toEqual([first.path, last.path])
    send('pointerup', 75)
    if (action === 'move') {
      expect(onMove.mock.calls).toEqual([[[first, last], folder.path]])
    } else {
      expect(onMove).not.toHaveBeenCalled()
      const order = JSON.parse(localStorage.getItem('onebox:workspace-order:' + root)!)[root]
      expect(order).toEqual([other.path, first.path, last.path, folder.path])
    }
    expect(host.querySelector('.workspace-dragged')).toBeNull()
  } finally {
    hit.mockRestore()
    dispose()
    localStorage.removeItem('onebox:workspace-order:' + root)
    host.remove()
  }
})

it('marks a valid drop folder before moving and clears the mark on release', () => {
  const folder = (name: string) => ({ path: `/work/${name}`, name, directory: true, markdown: false })
  const source = folder('source')
  const target = folder('target')
  const host = document.createElement('div')
  document.body.append(host)
  const onMove = vi.fn(async () => {})
  const noop = () => {}
  const enabled = vi.spyOn(noteOrder, 'enabled').mockReturnValue(true)
  const load = vi.spyOn(noteOrder, 'load').mockResolvedValue({})
  const share = vi.spyOn(noteOrder, 'save').mockResolvedValue()
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root: '/work', entries: [source, target] },
    visible: true,
    restoring: false,
    active: null,
    revision: 0,
    onMove,
    onCreate: async () => {},
    onTrash: async () => {},
    onRename: async (entry) => entry.path,
    onOpen: noop,
    onOpenFile: async () => undefined,
    onOpenWorkspace: noop,
    onRevealLocation: async () => {},
    onPaste: async () => {},
  }), host)
  const sourceRow = host.querySelector<HTMLElement>('[data-workspace-folder="/work/source"]')!
  const targetRow = host.querySelector<HTMLElement>('[data-workspace-folder="/work/target"]')!
  vi.spyOn(sourceRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 32))
  vi.spyOn(targetRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 32, 200, 32))
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(targetRow)
  const pointer = (type: string, y: number, buttons: number) => new PointerEvent(type, {
    bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: 30, clientY: y, button: 0, buttons,
  })
  const clickAtRelease = (button: HTMLButtonElement, timeStamp: number) => {
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    Object.defineProperty(click, 'timeStamp', { value: timeStamp })
    return afterUiEvent(() => button.dispatchEvent(click))
  }

  try {
    afterUiEvent(() => sourceRow.querySelector('button')!.dispatchEvent(pointer('pointerdown', 12, 1)))
    afterUiEvent(() => window.dispatchEvent(pointer('pointermove', 22, 1)))
    expect(targetRow.classList.contains('workspace-drop-target')).toBe(false)

    afterUiEvent(() => window.dispatchEvent(pointer('pointermove', 62, 1)))
    expect(targetRow.parentElement!.classList.contains('workspace-drop-after')).toBe(true)
    const release = pointer('pointerup', 62, 0)
    afterUiEvent(() => window.dispatchEvent(release))
    expect(targetRow.parentElement!.classList.contains('workspace-drop-after')).toBe(false)
    expect([...host.querySelectorAll('[data-workspace-entry]')].map((row) => row.getAttribute('data-workspace-entry')))
      .toEqual(['/work', target.path, source.path])
    expect(onMove).not.toHaveBeenCalled()
    // The new order goes to the other computers, by name.
    expect(share.mock.calls).toEqual([['work', ['target', 'source']]])
    const targetButton = targetRow.querySelector('button')!
    expect(clickAtRelease(targetButton, release.timeStamp)).toBe(false)
    expect(targetButton.getAttribute('aria-expanded')).toBe('false')
    expect(clickAtRelease(targetButton, release.timeStamp + 5)).toBe(true)
    expect(targetButton.getAttribute('aria-expanded')).toBe('true')

    afterUiEvent(() => sourceRow.querySelector('button')!.dispatchEvent(pointer('pointerdown', 12, 1)))
    afterUiEvent(() => window.dispatchEvent(pointer('pointermove', 48, 1)))
    expect(targetRow.classList.contains('workspace-drop-target')).toBe(true)
    expect(onMove).not.toHaveBeenCalled()

    afterUiEvent(() => window.dispatchEvent(pointer('pointerup', 48, 0)))
    expect(targetRow.classList.contains('workspace-drop-target')).toBe(false)
    expect(onMove).toHaveBeenCalledWith(source, target.path)
  } finally {
    localStorage.removeItem('onebox:workspace-order:/work')
    for (const spy of [enabled, load, share]) spy.mockRestore()
    hit.mockRestore()
    dispose()
    host.remove()
  }
})

it('uses the same menu for right click and overflow, with inline creation and confirmed deletion', async () => {
  const entry = { path: '/work/note.md', name: 'note.md', directory: false, markdown: true }
  const folder = { path: '/work/folder', name: 'folder', directory: true, markdown: false }
  const host = document.createElement('div')
  document.body.append(host)
  const onCreate = vi.fn(async (_parent, _name, _directory, onCreated: (entry: typeof folder) => void) => {
    onCreated(folder)
  })
  const onTrash = vi.fn(async () => {})
  const onRename = vi.fn(async () => '/work/renamed.md')
  const onRevealLocation = vi.fn(async () => {})
  const onOpen = vi.fn()
  const noop = () => {}
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root: '/work', entries: [entry, folder] },
    visible: true,
    restoring: false,
    active: null,
    revision: 0,
    onCreate,
    onTrash,
    onRename,
    onMove: async () => {},
    onOpen,
    onOpenFile: async () => undefined,
    onOpenWorkspace: noop,
    onRevealLocation,
    onPaste: async () => {},
  }), host)
  const row = host.querySelector<HTMLElement>(`[data-workspace-entry="${entry.path}"]`)!
  const more = row.querySelector<HTMLButtonElement>('.workspace-row-action')!
  const menuItems = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))

  try {
    const rowButton = (path: string) => host.querySelector<HTMLButtonElement>(
      `[data-workspace-entry="${path}"] > .workspace-row-button`,
    )!
    const clickRow = (path: string, detail: number, type = 'click') =>
      afterUiEvent(() => rowButton(path).dispatchEvent(new MouseEvent(type, { bubbles: true, detail })))
    clickRow(entry.path, 1)
    clickRow(entry.path, 2)
    clickRow(entry.path, 2, 'dblclick')
    const input = host.querySelector<HTMLInputElement>('.filename-field input')!
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('note')
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4])
    afterUiEvent(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(entry)

    clickRow(folder.path, 1)
    expect(rowButton(folder.path).getAttribute('aria-expanded')).toBe('true')
    clickRow(folder.path, 2)
    clickRow(folder.path, 2, 'dblclick')
    expect(rowButton(folder.path).getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.filename-field input')).toBeNull()
    clickRow(folder.path, 3)
    expect(rowButton(folder.path).getAttribute('aria-expanded')).toBe('true')
    afterUiEvent(() => rowButton(folder.path).dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })))
    const folderName = host.querySelector<HTMLInputElement>('.filename-field input')!
    expect(folderName.value).toBe('folder')
    afterUiEvent(() => folderName.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    // AppKit can report detail=2 on the first click of an adjacent row.
    afterUiEvent(() => rowButton(folder.path).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    afterUiEvent(() => rowButton(entry.path).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
    afterUiEvent(() => rowButton(entry.path).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 })))
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(host.querySelector('.filename-field input')).toBeNull()

    // Native click counts can keep increasing while crossing the boundary in both directions.
    for (const [index, path] of [entry.path, folder.path, entry.path, folder.path].entries()) {
      afterUiEvent(() => rowButton(path).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: index + 1 })))
    }
    expect(onOpen).toHaveBeenCalledTimes(4)
    expect(rowButton(folder.path).getAttribute('aria-expanded')).toBe('false')

    afterUiEvent(() => more.click())
    afterUiEvent(() => more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 })))
    afterUiEvent(() => window.dispatchEvent(new Event('resize')))
    afterUiEvent(() => more.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 })))
    afterUiEvent(() => more.click())
    expect(menuItems()).toHaveLength(0)

    afterUiEvent(() => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    const rightClickLabels = menuItems().map((button) => button.textContent)
    afterUiEvent(() => more.click())
    expect(menuItems().map((button) => button.textContent)).toEqual(rightClickLabels)
    afterUiEvent(() => menuItems().find((button) => button.textContent === '打开文件位置')!.click())
    expect(onRevealLocation).toHaveBeenCalledExactlyOnceWith(entry.path)
    afterUiEvent(() => more.click())
    expect(rightClickLabels.slice(0, 2)).toEqual(['新建文件…', '新建文件夹…'])
    expect(rightClickLabels).toContain('复制路径')
    expect(rightClickLabels).not.toContain('打开此文档')
    expect(rightClickLabels).not.toContain('移动到…')
    expect(rightClickLabels).not.toContain('复制到…')
    const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    afterUiEvent(() => menuItems().find((button) => button.textContent === '剪切文件')!.click())
    expect(row.classList.contains('workspace-row-cut')).toBe(true)
    afterUiEvent(() => more.click())
    afterUiEvent(() => menuItems().find((button) => button.textContent === '复制路径')!.click())
    expect(clipboard).toHaveBeenCalledWith('/work/note.md')
    await vi.waitFor(() => expect(row.classList.contains('workspace-row-cut')).toBe(false))
    clipboard.mockRestore()
    afterUiEvent(() => more.click())
    const rename = menuItems().find((button) => button.textContent === '重命名…')!
    afterUiEvent(() => rename.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => rename.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => window.dispatchEvent(new Event('resize')))
    expect(rename.isConnected).toBe(true)
    afterUiEvent(() => rename.click())
    const name = host.querySelector<HTMLInputElement>('.filename-field input')!
    expect(name.value).toBe('note')
    expect(name.closest('.filename-field')?.querySelector('.filename-field-suffix')?.textContent).toBe('.md')
    name.value = 'renamed'
    afterUiEvent(() => name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(onRename).toHaveBeenCalledWith(entry, 'renamed')
    await Promise.resolve()
    await Promise.resolve()

    const rootMore = host.querySelector<HTMLButtonElement>('[data-workspace-entry="/work"] > .workspace-row-action')!
    for (const kind of ['文件', '文件夹']) {
      afterUiEvent(() => rootMore.click())
      afterUiEvent(() => menuItems().find((button) => button.textContent === `新建${kind}…`)!.click())
      const selector = `input[aria-label="${kind}名称"]`
      const unnamed = host.querySelector<HTMLInputElement>(selector)!
      expect(document.activeElement).toBe(unnamed)
      unnamed.value = '   '
      afterUiEvent(() => more.focus())
      expect(host.querySelector(selector)).toBeNull()
      expect(document.activeElement).toBe(more)
    }
    expect(onCreate).not.toHaveBeenCalled()

    afterUiEvent(() => rootMore.click())
    afterUiEvent(() => menuItems().find((button) => button.textContent === '新建文件…')!.click())
    const emptyDraft = host.querySelector<HTMLInputElement>('input[aria-label="文件名称"]')!
    const target = rowButton(entry.path)
    onOpen.mockClear()
    afterUiEvent(() => target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    target.focus()
    expect(host.contains(emptyDraft)).toBe(true)
    afterUiEvent(() => target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => target.click())
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(entry)
    await vi.waitFor(() => expect(host.contains(emptyDraft)).toBe(false))

    afterUiEvent(() => rootMore.click())
    afterUiEvent(() => menuItems().find((button) => button.textContent === '新建文件…')!.click())
    const named = host.querySelector<HTMLInputElement>('input[aria-label="文件名称"]')!
    named.value = 'draft.md'
    more.focus()
    expect(host.contains(named)).toBe(true)
    afterUiEvent(() => named.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    afterUiEvent(() => rootMore.click())
    afterUiEvent(() => menuItems().find((button) => button.textContent === '新建文件夹…')!.click())
    const field = host.querySelector<HTMLInputElement>('.workspace-rows input')!
    expect(host.querySelector('dialog')).toBeNull()
    field.value = 'alpha'
    afterUiEvent(() => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(onCreate).toHaveBeenCalledWith('/work', 'alpha', true, expect.any(Function))
    await Promise.resolve()

    afterUiEvent(() => more.click())
    const trash = menuItems().find((button) => button.textContent === '删除…')!
    afterUiEvent(() => trash.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => window.dispatchEvent(new Event('resize')))
    expect(menuItems()).toContain(trash)
    afterUiEvent(() => trash.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => trash.click())
    expect(onTrash).not.toHaveBeenCalled()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.workspace-trash-confirm')!.click())
    expect(onTrash).toHaveBeenCalledWith(entry)
    await Promise.resolve()
  } finally {
    dispose()
    host.remove()
  }
})

it('copies and cuts one focused file and pastes into the focused folder or root', async () => {
  const root = '/clipboard-test'
  const source = { path: `${root}/sample.pdf`, name: 'sample.pdf', directory: false, markdown: false }
  const folder = { path: `${root}/target`, name: 'target', directory: true, markdown: false }
  const nested = { ...source, path: `${folder.path}/sample.pdf` }
  const load = vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue([nested])
  const stopWatching = vi.fn(async () => {})
  let onFileEvent: Parameters<typeof desktopWorkspace.watchDirectories>[1] | undefined
  const watch = vi.spyOn(desktopWorkspace, 'watchDirectories').mockImplementation(async (_paths, onEvent) => {
    onFileEvent = onEvent
    return stopWatching
  })
  const host = document.createElement('div')
  document.body.append(host)
  const onOpen = vi.fn()
  const onPaste = vi.fn(async () => {})
  const onCopy = vi.fn(async () => 1)
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [source, folder] },
    visible: true,
    restoring: false,
    active: null,
    revision: 0,
    onOpen,
    onPaste,
    onCopy,
    onRevealLocation: async () => {},
    onMove: async () => {},
    onCreate: async () => {},
    onTrash: async () => {},
    onRename: async (entry) => entry.path,
    onOpenFile: async () => undefined,
    onOpenWorkspace: () => {},
  }), host)
  const row = (path: string) => host.querySelector<HTMLElement>(`[data-workspace-entry="${path}"]`)!
  const select = (path: string) => afterUiEvent(() => row(path).querySelector<HTMLButtonElement>('.workspace-row-button')!.click())
  const hint = () => host.querySelector('[role="status"]')?.textContent
  const press = (key: string, metaKey = false) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ctrlKey: !metaKey, metaKey })
    afterUiEvent(() => document.activeElement!.dispatchEvent(event))
    return event.defaultPrevented
  }

  try {
    select(source.path)
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(source)
    expect(press('c', true)).toBe(true)
    expect(press('v')).toBe(true)
    expect(onPaste).toHaveBeenLastCalledWith(source, root, false)
    await Promise.resolve()
    expect(onCopy).toHaveBeenCalledExactlyOnceWith([source])
    await vi.waitFor(() => expect(hint()).toBe('已复制'))

    select(folder.path)
    expect(press('v', true)).toBe(true)
    expect(onPaste).toHaveBeenLastCalledWith(source, folder.path, false)
    await Promise.resolve()

    select(nested.path)
    expect(press('x', true)).toBe(true)
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(true)
    await vi.waitFor(() => expect(hint()).toBe('已剪切 · 到 Finder 按 ⌥⌘V 移动'))
    expect(onCopy).toHaveBeenLastCalledWith([nested])
    afterUiEvent(() => host.querySelector<HTMLElement>('.workspace-root-toggle')!.focus())
    const pasteAttempts = onPaste.mock.calls.length
    onPaste.mockRejectedValueOnce(new Error('目标已存在同名文件'))
    expect(press('v')).toBe(true)
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(false)
    await vi.waitFor(() => expect(host.textContent).toContain('目标已存在同名文件'))
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(false)
    expect(press('v')).toBe(true)
    expect(onPaste).toHaveBeenCalledTimes(pasteAttempts + 2)
    expect(onPaste).toHaveBeenLastCalledWith(nested, root, true)
    await Promise.resolve()
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(press('v')).toBe(false)

    select(nested.path)
    expect(press('x')).toBe(true)
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledTimes(3))
    expect(press('v')).toBe(true)
    expect(onPaste).toHaveBeenLastCalledWith(nested, folder.path, false)
    await Promise.resolve()
    expect(hint()).toBe('')

    select(nested.path)
    expect(press('x', true)).toBe(true)
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(true)
    select(source.path)
    expect(press('c', true)).toBe(true)
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(false)
    await vi.waitFor(() => expect(hint()).toBe('已复制'))

    select(nested.path)
    expect(press('x', true)).toBe(true)
    await vi.waitFor(() => expect(hint()).toBe('已剪切 · 到 Finder 按 ⌥⌘V 移动'))
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    afterUiEvent(() => document.activeElement!.dispatchEvent(escape))
    expect(escape.defaultPrevented).toBe(true)
    expect(row(nested.path).classList.contains('workspace-row-cut')).toBe(false)
    expect(hint()).toBe('')
    expect(press('v')).toBe(false)

    select(nested.path)
    expect(press('x', true)).toBe(true)
    await vi.waitFor(() => expect(hint()).toBe('已剪切 · 到 Finder 按 ⌥⌘V 移动'))
    expect(watch).toHaveBeenLastCalledWith([folder.path], expect.any(Function))
    stopWatching.mockClear()
    load.mockResolvedValueOnce([])
    onFileEvent?.({ paths: [nested.path], type: { modify: { kind: 'rename', mode: 'from' } } })
    await vi.waitFor(() => expect(row(nested.path)).toBeNull())
    expect(stopWatching).toHaveBeenCalled()
    afterUiEvent(() => host.querySelector<HTMLElement>('.workspace-root-toggle')!.focus())
    expect(press('v')).toBe(false)

    const button = row(source.path).querySelector<HTMLButtonElement>('.workspace-row-button')!
    button.focus()
    expect(press('c')).toBe(true)
    afterUiEvent(() => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })))
    expect(document.activeElement?.tagName).toBe('INPUT')
    expect(press('x')).toBe(false)
    expect(press('v')).toBe(false)
    expect(onPaste).toHaveBeenCalledTimes(5)
  } finally {
    dispose()
    load.mockRestore()
    watch.mockRestore()
    host.remove()
  }
})

it('selects files across folders and applies the clipboard action to the selection', async () => {
  const root = '/multi-clipboard'
  const files = ['A.md', 'B.pdf', 'C.JPG', 'D.tar.gz'].map((name) => ({
    path: `${root}/${name}`, name, directory: false, markdown: name.endsWith('.md'),
  }))
  const [first, second, third, fourth] = files
  const folder = { path: `${root}/target`, name: 'target', directory: true, markdown: false }
  const nested = { path: `${folder.path}/nested.pdf`, name: 'nested.pdf', directory: false, markdown: false }
  const destination = { path: `${root}/destination`, name: 'destination', directory: true, markdown: false }
  const entries = [first, second, folder, third, fourth, destination]
  const host = document.createElement('div')
  document.body.append(host)
  const onOpen = vi.fn()
  const onCopy = vi.fn(async () => 1)
  const onPaste = vi.fn(async () => {})
  const onMove = vi.fn(async () => {})
  // The sidebar clears it on unmount, a cleanup write (as App's signal allows).
  const [selectionApi, setSelectionApi] = createSignal<WorkspaceSelection | undefined>(undefined, { ownedWrite: true })
  const [sidebarVisible, setSidebarVisible] = createSignal(true)
  const load = vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async (_root, path) =>
    path === root ? entries : path === folder.path ? [nested] : [])
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries },
    get visible() { return sidebarVisible() },
    restoring: false,
    active: null,
    revision: 0,
    onOpen,
    onCopy,
    onPaste,
    onSelectionReady: setSelectionApi,
    onRevealLocation: async () => {},
    onMove,
    onCreate: async () => {},
    onTrash: async () => {},
    onRename: async (entry) => entry.path,
    onOpenFile: async () => undefined,
    onOpenWorkspace: () => {},
  }), host)
  const button = (path: string) => host.querySelector<HTMLButtonElement>(
    `[data-workspace-entry="${path}"] > .workspace-row-button`,
  )!
  const selected = () => [...host.querySelectorAll('[aria-pressed="true"]')].map((el) =>
    el.closest<HTMLElement>('[data-workspace-entry]')?.dataset.workspaceEntry)
  const controlClick = (path: string) => {
    afterUiEvent(() => button(path).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: true })))
    afterUiEvent(() => button(path).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, ctrlKey: true })))
    afterUiEvent(() => button(path).dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, ctrlKey: true })))
  }
  const press = (key: string) => afterUiEvent(() => document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, metaKey: true }),
  ))
  const showMenu = (path: string) =>
    afterUiEvent(() => button(path).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
  const hints = () => [...host.querySelectorAll('.workspace-row .workspace-clipboard-hint')].map((el) =>
    [el.closest<HTMLElement>('[data-workspace-entry]')?.dataset.workspaceEntry, el.textContent])

  try {
    afterUiEvent(() => button(first.path).click())
    afterUiEvent(() => button(third.path).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))
    controlClick(folder.path)
    afterUiEvent(() => button(folder.path).dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    afterUiEvent(() => button(folder.path).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))
    expect(selected()).toEqual([first.path, second.path, third.path])
    expect(button(folder.path).getAttribute('aria-expanded')).toBe('false')
    expect(button(folder.path).hasAttribute('aria-pressed')).toBe(false)
    controlClick(second.path)
    controlClick(third.path)
    controlClick(fourth.path)
    expect(selected()).toEqual([first.path, fourth.path])
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(first)
    expect(host.querySelector('[role="menu"]')).toBeNull()

    showMenu(first.path)
    expect([...host.querySelectorAll('[role="menuitem"]')].map(item => item.textContent))
      .toEqual(['复制选中的 2 个文件', '剪切选中的 2 个文件'])
    press('Escape')

    press('c')
    await vi.waitFor(() => expect(hints()).toEqual([[first.path, '已复制'], [fourth.path, '已复制']]))
    expect(onCopy).toHaveBeenCalledExactlyOnceWith([first, fourth])

    press('x')
    await vi.waitFor(() => expect(hints()).toEqual([[first.path, '已剪切'], [fourth.path, '已剪切']]))
    expect(host.querySelectorAll('.workspace-row-cut')).toHaveLength(2)
    expect(onCopy).toHaveBeenLastCalledWith([first, fourth])
    afterUiEvent(() => button(folder.path).click())
    expect(selected()).toEqual([first.path, fourth.path])
    expect(button(folder.path).getAttribute('aria-expanded')).toBe('true')
    onMove.mockRejectedValueOnce(new Error('目标已存在同名文件'))
    press('v')
    expect(host.querySelectorAll('.workspace-row-cut')).toHaveLength(0)
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain('目标已存在同名文件'))
    expect(onMove.mock.calls).toEqual([[[first, fourth], folder.path]])
    expect(onPaste).not.toHaveBeenCalled()
    press('v')
    await vi.waitFor(() => expect(onMove).toHaveBeenCalledTimes(2))
    expect(onMove).toHaveBeenLastCalledWith([first, fourth], folder.path)

    const overview = selectionApi()!
    controlClick(nested.path)
    expect(overview.entries()).toEqual([first, nested, fourth])
    afterUiEvent(() => button(folder.path).click())
    expect(button(folder.path).getAttribute('aria-expanded')).toBe('false')
    await vi.waitFor(() => expect(button(nested.path)).toBeNull())
    expect(overview.entries()).toEqual([first, nested, fourth])
    expect(overview.showOverview()).toBe(true)
    expect(overview.canCopy()).toBe(true)
    overview.copy(false)
    await vi.waitFor(() => expect(onCopy).toHaveBeenLastCalledWith([first, nested, fourth]))
    afterUiEvent(() => button(folder.path).click())
    expect(button(nested.path).getAttribute('aria-pressed')).toBe('true')

    afterUiEvent(() => overview.remove(nested.path))
    afterUiEvent(() => overview.remove(fourth.path))
    expect(selected()).toEqual([first.path])
    expect(overview.showOverview()).toBe(true)
    expect(overview.canCopy()).toBe(true)
    overview.copy(true)
    await vi.waitFor(() => expect(hints()).toEqual([[first.path, '已剪切']]))
    expect(overview.message()).toBeUndefined()
    expect(overview.cutPaths()).toEqual(new Set([first.path]))
    overview.copy(false)
    await vi.waitFor(() => expect(hints()).toEqual([[first.path, '已复制']]))
    expect(overview.message()).toBeUndefined()
    expect(overview.cutPaths().size).toBe(0)
    expect(onCopy.mock.calls.slice(-2)).toEqual([[[first]], [[first]]])
    afterUiEvent(() => button(first.path).click())
    expect(overview.showOverview()).toBe(false)
    afterUiEvent(() => button(folder.path).click())
    press('c')
    await vi.waitFor(() => expect(onCopy).toHaveBeenLastCalledWith([folder]))
    expect(selected()).toEqual([first.path])
    press('x')
    await vi.waitFor(() => expect(hints()).toEqual([[folder.path, '已剪切']]))
    expect(selected()).toEqual([first.path])
    controlClick(fourth.path)
    showMenu(folder.path)
    expect(selected()).toEqual([first.path, fourth.path])
    expect(overview.showOverview()).toBe(true)
    const folderActions = Array.from(host.querySelectorAll('[role="menuitem"]'), (item) => item.textContent)
    expect(folderActions).toContain('新建文件…')
    expect(folderActions).toContain('复制文件夹')
    expect(folderActions).toContain('剪切文件夹')
    expect(folderActions).not.toContain('复制文件')
    expect(folderActions).not.toContain('剪切文件')
    const menuAction = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((item) => item.textContent === label)!
    afterUiEvent(() => menuAction('复制文件夹').click())
    await vi.waitFor(() => expect(onCopy.mock.calls.slice(-2)).toEqual([[[folder]], [[folder]]]))
    await vi.waitFor(() => expect(hints()).toEqual([[folder.path, '已复制']]))
    expect(overview.entries()).toEqual([first, fourth])
    expect(overview.message()).toBeUndefined()
    showMenu(root)
    afterUiEvent(() => menuAction('粘贴').click())
    await vi.waitFor(() => expect(onPaste).toHaveBeenLastCalledWith(folder, root, false))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const cutFolder = async () => {
      showMenu(folder.path)
      afterUiEvent(() => menuAction('剪切文件夹').click())
      await vi.waitFor(() => expect(hints()).toEqual([[folder.path, '已剪切']]))
      expect(overview.cutPaths()).toEqual(new Set([folder.path]))
      expect(overview.message()).toBeUndefined()
      expect(overview.entries()).toEqual([first, fourth])
    }
    await cutFolder()
    press('Escape')
    expect(overview.cutPaths().size).toBe(0)
    expect(hints()).toEqual([])

    await cutFolder()
    const pasteCount = onPaste.mock.calls.length
    showMenu(root)
    afterUiEvent(() => menuAction('粘贴').click())
    expect(onPaste).toHaveBeenCalledTimes(pasteCount)
    expect(overview.cutPaths().size).toBe(0)

    await cutFolder()
    showMenu(destination.path)
    afterUiEvent(() => menuAction('粘贴').click())
    await vi.waitFor(() => expect(onPaste).toHaveBeenLastCalledWith(folder, destination.path, true))
    expect(overview.cutPaths().size).toBe(0)

    await new Promise((resolve) => setTimeout(resolve, 0))
    afterUiEvent(() => setSidebarVisible(false))
    expect(overview.message()).toBeUndefined()
    afterUiEvent(() => overview.copy(false))
    await vi.waitFor(() => expect(overview.message()).toBe('已复制 2 个文件'))
    afterUiEvent(() => overview.remove(fourth.path))
    expect(overview.message()).toBeUndefined()
  } finally {
    dispose()
    load.mockRestore()
    host.remove()
  }
})

it('pastes Finder contents into the focused folder and only moves files from the current Onebox cut', async () => {
  const root = '/system-clipboard'
  const file = { path: `${root}/note.pdf`, name: 'note.pdf', directory: false, markdown: false }
  const folder = { path: `${root}/target`, name: 'target', directory: true, markdown: false }
  const host = document.createElement('div')
  document.body.append(host)
  let changeCount = 10
  const onCopy = vi.fn(async () => ++changeCount)
  const onPaste = vi.fn(async () => {})
  const onPasteSystem = vi.fn(async (_target: string, localChangeCount?: number) =>
    localChangeCount === changeCount ? 'local' as const : 'pasted' as const)
  const load = vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue([])
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [file, folder] },
    visible: true,
    restoring: false,
    active: null,
    revision: 0,
    onCopy,
    onPaste,
    onPasteSystem,
    onOpen: () => {},
    onOpenFile: async () => undefined,
    onOpenWorkspace: () => {},
    onRevealLocation: async () => {},
    onMove: async () => {},
    onCreate: async () => {},
    onTrash: async () => {},
    onRename: async (entry) => entry.path,
  }), host)
  const button = (path: string) => host.querySelector<HTMLButtonElement>(
    `[data-workspace-entry="${path}"] > .workspace-row-button`,
  )!
  const press = (key: string) => afterUiEvent(() => document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, metaKey: true }),
  ))
  const isCut = () => button(file.path).closest('.workspace-row')!.classList.contains('workspace-row-cut')

  try {
    afterUiEvent(() => button(folder.path).click())
    press('v')
    await vi.waitFor(() => expect(onPasteSystem).toHaveBeenLastCalledWith(folder.path, undefined))
    expect(onPaste).not.toHaveBeenCalled()

    afterUiEvent(() => button(file.path).click())
    press('x')
    afterUiEvent(() => button(folder.path).click())
    press('v')
    await vi.waitFor(() => expect(onPaste).toHaveBeenCalledExactlyOnceWith(file, folder.path, true))
    expect(onPasteSystem).toHaveBeenLastCalledWith(folder.path, 11)
    expect(isCut()).toBe(false)

    afterUiEvent(() => button(file.path).click())
    press('x')
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledTimes(2))
    expect(isCut()).toBe(true)
    changeCount++
    afterUiEvent(() => button(folder.path).click())
    press('v')
    await vi.waitFor(() => expect(onPasteSystem).toHaveBeenLastCalledWith(folder.path, 12))
    expect(onPaste).toHaveBeenCalledTimes(1)
    expect(isCut()).toBe(false)
  } finally {
    dispose()
    load.mockRestore()
    host.remove()
  }
})

it('opens the folders that were open last time, and leaves a closed one closed', async () => {
  const root = '/memory-test'
  const folder = (path: string) => ({ path, name: path.split('/').at(-1)!, directory: true, markdown: false })
  const file = (path: string) => ({ path, name: path.split('/').at(-1)!, directory: false, markdown: true })
  const tree: Record<string, ReturnType<typeof folder>[]> = {
    [root + '/a']: [folder(root + '/a/b')], [root + '/a/b']: [file(root + '/a/b/deep.md')], [root + '/c']: [file(root + '/c/note.md')],
  }
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockResolvedValue(async () => {})
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async (_root, path) => {
    if (!tree[path]) throw new Error('gone')
    return tree[path]
  })
  let dispose = () => {}
  let host!: HTMLElement
  const open = (active: string | null) => {
    host = document.body.appendChild(document.createElement('div'))
    const [restoring, setRestoring] = createSignal(true)
    const [shown, setShown] = createSignal<string | null>(null)
    const end = render(() => createComponent(WorkspaceSidebar, {
      workspace: { root, entries: [folder(root + '/a'), folder(root + '/c')] }, visible: true, get restoring() { return restoring() }, get active() { return shown() }, revision: 0,
      onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
      onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
    }), host)
    dispose = () => { end(); host.remove(); dispose = () => {} }
    afterUiEvent(() => setShown(active))
    afterUiEvent(() => setRestoring(false))
    return { show: (path: string) => afterUiEvent(() => setShown(path)) }
  }
  const row = (path: string) => host.querySelector<HTMLElement>(`[data-workspace-entry="${root + path}"]`)
  const toggle = (path: string) => afterUiEvent(() => row(path)!.querySelector<HTMLElement>('.workspace-row-button')!.click())
  try {
    // Without a memory the document's own folder opens, as before.
    open(root + '/c/note.md')
    await vi.waitFor(() => expect(row('/c/note.md')).toBeTruthy())
    toggle('/c')
    toggle('/a')
    await vi.waitFor(() => expect(row('/a/b')).toBeTruthy())
    toggle('/a/b')
    await vi.waitFor(() => expect(row('/a/b/deep.md')).toBeTruthy())
    dispose()

    const { show } = open(root + '/c/note.md')
    await vi.waitFor(() => expect(row('/a/b/deep.md')).toBeTruthy())
    expect(row('/c/note.md')).toBeNull()
    // Going to a document afterwards still shows where it is.
    show(root + '/a/b/deep.md')
    show(root + '/c/note.md')
    await vi.waitFor(() => expect(row('/c/note.md')).toBeTruthy())
    dispose()

    delete tree[root + '/a/b']
    open(null)
    await vi.waitFor(() => expect((JSON.parse(localStorage.getItem('onebox:workspace-expanded:' + root)!) as string[]).sort()).toEqual([root + '/a', root + '/c']))
  } finally { dispose(); localStorage.removeItem('onebox:workspace-expanded:' + root) }
})

it('switches between standard rows and cached summaries from the view menu', async () => {
  const { knowledge } = await import('../src/io/knowledge')
  const root = '/view-mode'
  const entry = { path: root + '/topic.md', name: 'topic.md', markdown: true, directory: false }
  const key = 'onebox:workspace-summaries:' + JSON.stringify([root])
  const cached = Promise.withResolvers<NotePreview[]>()
  const previews = vi.spyOn(knowledge, 'previews').mockReturnValue(cached.promise)
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [entry] }, visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const menu = () => {
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.workspace-view-mode')!.click())
    return host.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')
  }
  try {
    expect(previews).not.toHaveBeenCalled()
    const actions = menu()
    expect(actions[0].getAttribute('aria-checked')).toBe('true')
    afterUiEvent(() => actions[1].click())
    const placeholder = host.querySelector('.workspace-note-summary')
    expect(placeholder?.textContent).toBe('')
    cached.resolve([{ path: entry.path, version: '1', text: '', summary: 'Cached summary' }])
    await vi.waitFor(() => expect(host.querySelector('.workspace-note-summary')?.textContent).toBe('Cached summary'))
    expect(host.querySelector('.workspace-note-summary')).toBe(placeholder)
    expect(localStorage.getItem(key)).toBe('true')
    const back = menu()
    expect(back[1].getAttribute('aria-checked')).toBe('true')
    afterUiEvent(() => back[0].click())
    expect(host.querySelector('.workspace-note-summary')).toBeNull()
    expect(localStorage.getItem(key)).toBe('false')
  } finally {
    dispose()
    previews.mockRestore()
    host.remove()
    localStorage.removeItem(key)
  }
})

it('shows pictures instead of a summary for galleries, and neither for encrypted notes', async () => {
  const { knowledge } = await import('../src/io/knowledge')
  const root = '/summary-skips'
  const key = 'onebox:workspace-summaries:' + JSON.stringify([root])
  localStorage.setItem(key, 'true')
  const entry = (name: string, gallery?: boolean) => ({ path: root + '/' + name, name, markdown: true, directory: false, gallery })
  const previews = vi.spyOn(knowledge, 'previews').mockImplementation(async paths => paths.map(path => ({ path, version: '1', text: 'About ' + path, summary: null })))
  const { desktopAttachments } = await import('../src/io/tauri')
  // Every row counts as in sight.
  const observer = globalThis.IntersectionObserver
  Object.assign(globalThis, { IntersectionObserver: undefined })
  const pictures = vi.spyOn(desktopAttachments, 'galleryPictures').mockResolvedValue({ count: 16, pictures: ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map((href, i) => ({ href, video: i === 1 })) })
  vi.spyOn(desktopAttachments, 'imageVersion').mockResolvedValue('1')
  vi.spyOn(desktopAttachments, 'readThumbnail').mockRejectedValue(new Error('gone'))
  const host = document.body.appendChild(document.createElement('div'))
  // Gallery mode is switched on in the open note, before its file says so.
  const [switched, setSwitched] = createSignal(false)
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [entry('a.md'), entry('b.md'), entry('album.md', true), entry('secret.md.age', true)] },
    gallery: note => note.name === 'b.md' ? switched() : !!note.gallery,
    visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const described = () => [...host.querySelectorAll('.workspace-note-summary')].map(node => node.closest('[data-workspace-entry]')!.getAttribute('data-workspace-entry'))
  try {
    await vi.waitFor(() => expect(previews).toHaveBeenCalledTimes(1))
    expect(previews.mock.calls[0][0]).toEqual([root + '/a.md', root + '/b.md'])
    expect(described()).toEqual([root + '/a.md', root + '/b.md'])
    afterUiEvent(() => setSwitched(true))
    await vi.waitFor(() => expect(previews).toHaveBeenCalledTimes(2))
    expect(previews.mock.calls[1][0]).toEqual([root + '/a.md'])
    expect(described()).toEqual([root + '/a.md'])
    const strip = (name: string) => host.querySelector(`[data-workspace-entry="${root}/${name}"] .workspace-gallery-strip`)
    await vi.waitFor(() => expect(strip('b.md')?.querySelectorAll('.workspace-gallery-picture')).toHaveLength(4))
    expect(strip('album.md')!.textContent).toBe('+12')
    expect([...strip('album.md')!.children].map(tile => !!tile.querySelector('svg'))).toEqual([false, true, false, false, false])
    expect(strip('a.md')).toBeNull()
    expect(strip('secret.md.age')).toBeNull()
    expect(pictures.mock.calls.flat().sort()).toEqual([root + '/album.md', root + '/b.md'])
  } finally {
    dispose()
    Object.assign(globalThis, { IntersectionObserver: observer })
    vi.restoreAllMocks()
    host.remove()
    localStorage.removeItem(key)
  }
})

it('shows activity beside the filename only while generating and keeps the summary in place', async () => {
  const { knowledge } = await import('../src/io/knowledge')
  const { ai } = await import('../src/io/ai')
  const turns = await import('../src/io/structuredTurn')
  vi.useFakeTimers()
  const root = '/summary-activity'
  const entry = { path: root + '/topic.md', name: 'topic.md', markdown: true, directory: false }
  const key = 'onebox:workspace-summaries:' + JSON.stringify([root])
  localStorage.setItem(key, 'true')
  const result = Promise.withResolvers<{ items: { id: number; summary: string }[] }>()
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'test', plan: 'test' })
  vi.spyOn(turns, 'preferredModel').mockResolvedValue({ model: 'test' })
  vi.spyOn(turns, 'structuredTurn').mockReturnValue(result.promise)
  vi.spyOn(knowledge, 'previews')
    .mockResolvedValueOnce([{ path: entry.path, version: '1', text: 'Local excerpt', summary: null }])
    .mockResolvedValueOnce([{ path: entry.path, version: '1', text: '', summary: 'New summary' }])
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root, entries: [entry] }, visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const indicator = () => host.querySelector<HTMLElement>('.workspace-summary-working')
  try {
    await vi.advanceTimersByTimeAsync(1000)
    const summary = host.querySelector('.workspace-note-summary')
    expect(summary?.textContent).toBe('Local excerpt')
    expect(indicator()).toBeNull()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(indicator()?.title).toBeTruthy()
    expect(summary?.textContent).toBe('Local excerpt')
    result.resolve({ items: [{ id: 0, summary: 'New summary' }] })
    await vi.advanceTimersByTimeAsync(1)
    expect(indicator()).toBeNull()
    expect(host.querySelector('.workspace-note-summary')).toBe(summary)
    expect(summary?.textContent).toBe('New summary')
  } finally {
    dispose()
    host.remove()
    localStorage.removeItem(key)
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})
