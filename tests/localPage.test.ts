import { createComponent, createSignal, flush } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { localPage } from '../src/io/browser'
import { desktopWorkspace, type WorkspaceEntry } from '../src/io/tauri'
import FilePreview from '../src/ui/FilePreview'
import { afterUiEvent } from './uiEvents'

vi.mock('../src/ui/ViewerFrame', () => ({ default: () => Object.assign(document.createElement('div'), { className: 'safe' }) }))
let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const file = (name: string): WorkspaceEntry => ({ path: '/w/' + name, name, directory: false, markdown: false } as WorkspaceEntry)

function mount(name: string, canRun = true) {
  const calls: string[] = []
  vi.spyOn(desktopWorkspace, 'fileApplications').mockResolvedValue({})
  vi.spyOn(localPage, 'open').mockImplementation(async path => { calls.push('open ' + path) })
  vi.spyOn(localPage, 'close').mockImplementation(async () => { calls.push('close') })
  vi.spyOn(localPage, 'bounds').mockResolvedValue(undefined)
  vi.spyOn(localPage, 'visible').mockResolvedValue(undefined)
  vi.spyOn(localPage, 'events').mockResolvedValue(() => {})
  const [entry, setEntry] = createSignal(file(name))
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(FilePreview, { get entry() { return entry() }, canRun, saveHint: '', onOpenExternal() {}, onSaveHint() {}, onClose() {} }), host)
  cleanup = () => { dispose(); host.remove(); cleanup = () => {} }
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('.file-preview-run')]
  return { host, calls, buttons, press: (at: number) => afterUiEvent(() => buttons()[at].click()), open: (next: string) => { setEntry(file(next)); flush() } }
}

it('runs an HTML file only when asked, one page after the other, and ends it with the preview', async () => {
  const { host, calls, buttons, press, open } = mount('a.html')
  expect(host.querySelector('.safe')).toBeTruthy()
  expect(calls).toEqual([])
  press(0)
  await vi.waitFor(() => expect(calls).toEqual(['open /w/a.html']))
  expect(host.querySelector('.safe')).toBeNull()
  // Running again starts from the beginning. The old page is gone first.
  press(0)
  await vi.waitFor(() => expect(calls).toEqual(['open /w/a.html', 'close', 'open /w/a.html']))
  press(1)
  await vi.waitFor(() => expect(calls.at(-1)).toBe('close'))
  expect(host.querySelector('.safe')).toBeTruthy()
  press(0)
  await vi.waitFor(() => expect(calls.at(-1)).toBe('open /w/a.html'))
  // Another file begins with its safe preview.
  open('b.htm')
  await vi.waitFor(() => expect(calls.at(-1)).toBe('close'))
  expect(host.querySelector('.safe')).toBeTruthy()
  expect(buttons().map(button => button.textContent)).toEqual(['运行'])
  press(0)
  await vi.waitFor(() => expect(calls.at(-1)).toBe('open /w/b.htm'))
  cleanup()
  await vi.waitFor(() => expect(calls.at(-1)).toBe('close'))
})

it('offers this for HTML files, and only where there is a browser for it', () => {
  expect(mount('a.pdf').buttons()).toHaveLength(0)
  cleanup()
  expect(mount('a.html', false).buttons()).toHaveLength(0)
})
