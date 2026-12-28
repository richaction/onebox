import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

const frame = vi.hoisted(() => ({ width: 1512, full: false }))
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => {}, minimize: async () => {},
    isFullscreen: async () => frame.full, isMaximized: async () => false, scaleFactor: async () => 1,
    outerPosition: async () => ({ x: 0, y: 0 }), setPosition: async () => {},
    outerSize: async () => ({ width: frame.width, height: 760 }), innerSize: async () => ({ width: frame.width, height: 760 }),
    setSize: async (size: { width: number }) => { frame.width = size.width },
  }),
  currentMonitor: async () => ({ workArea: { position: { x: 0, y: 0 }, size: { width: 1512, height: 949 } } }),
  PhysicalSize: class { constructor(public width: number, public height: number) {} },
  PhysicalPosition: class { constructor(public x: number, public y: number) {} },
}))
vi.mock('@tauri-apps/api/webview', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/webview')>(),
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}))
vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))

const keys = ['onebox:document-width', 'onebox:workspace-width', 'onebox:ai-sidebar-width']
let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const key of keys) localStorage.removeItem(key) })

it('takes only the AI column away, even when the document would like to be wider than the screen allows', async () => {
  localStorage.setItem(keys[0], '1246')
  localStorage.setItem(keys[1], '301')
  localStorage.setItem(keys[2], '321')
  const doc = { name: 'a.md', path: '/notes/a.md', markdown: true, directory: false }
  vi.spyOn(desktopWorkspace, 'droppedDirectories').mockResolvedValue([])
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root: '/notes', entries: [doc] })
  vi.spyOn(desktopWorkspace, 'entries').mockResolvedValue([doc])
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockResolvedValue(async () => {})
  vi.spyOn(desktopDocuments, 'open').mockResolvedValue({ id: 1, total: 1, readonly: false, version: 'x', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '正文' }] }] })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopDocuments, 'version').mockResolvedValue('x')
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const row = await vi.waitFor(() => {
    const row = host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${doc.path}"] .workspace-row-button`)
    expect(row).toBeTruthy()
    return row!
  })
  afterUiEvent(() => row.click())
  await vi.waitFor(() => expect(host.querySelector('.ProseMirror')?.textContent).toBe('正文'))
  const toggle = async (open: boolean) => {
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-toggle')!.click())
    await vi.waitFor(() => expect(host.querySelector('#onebox-ai-sidebar')!.hasAttribute('inert')).toBe(!open), 2000)
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  // Beside the AI sidebar there is room for 890 of the 1246 pixels.
  const main = vi.spyOn(host.querySelector('.editor-document-main')!, 'getBoundingClientRect')
  await toggle(true)
  expect(frame.width).toBe(1512)
  main.mockReturnValue(new DOMRect(301, 0, 890, 600))
  await toggle(false)
  expect(frame.width).toBe(301 + 890)
  // Opening and closing it again changes neither the document nor the place of the window.
  await toggle(true)
  expect(frame.width).toBe(301 + 890 + 321)
  await toggle(false)
  expect(frame.width).toBe(301 + 890)

  // A full-screen window keeps its size, and the width chosen for the document.
  await toggle(true)
  frame.full = true
  main.mockReturnValue(new DOMRect(301, 0, 700, 600))
  await toggle(false)
  expect(localStorage.getItem(keys[0])).toBe('890')
  frame.full = false
})
