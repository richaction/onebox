import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { afterUiEvent } from './uiEvents'

const frame = vi.hoisted(() => ({ glides: [] as { x: number; width: number }[], width: 978, widen: undefined as ((by: number) => Promise<void>) | undefined }))
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async (command: string, { x, width }: (typeof frame.glides)[number]) => {
    if (command !== 'glide_window') return null
    frame.glides.push({ x, width })
    frame.width = width
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
    return true
  },
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => {}, minimize: async () => {},
    isFullscreen: async () => false, isMaximized: async () => false, scaleFactor: async () => 1,
    outerPosition: async () => ({ x: 0, y: 0 }), setPosition: async () => {},
    outerSize: async () => ({ width: frame.width, height: 760 }), innerSize: async () => ({ width: frame.width, height: 760 }),
    setSize: async (size: { width: number }) => { frame.width = size.width; Object.defineProperty(window, 'innerWidth', { value: size.width, configurable: true }) },
  }),
  currentMonitor: async () => ({ workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1000 } } }),
  PhysicalSize: class { constructor(public width: number, public height: number) {} },
  PhysicalPosition: class { constructor(public x: number, public y: number) {} },
}))
vi.mock('@tauri-apps/api/webview', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/webview')>(),
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}))
vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))
vi.mock('../src/ui/ResearchPanels', () => ({ default: (props: { widen?: typeof frame.widen }) => { frame.widen = props.widen; return null } }))

const keys = ['onebox:document-width', 'onebox:workspace-width']
let cleanup = () => {}
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const key of keys) localStorage.removeItem(key) })

it('widens the window for an article and takes that back when subscriptions are closed', async () => {
  localStorage.setItem(keys[0], '692')
  localStorage.setItem(keys[1], '286')
  Object.defineProperty(window, 'innerWidth', { value: 978, configurable: true })
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const toggle = () => afterUiEvent(() => host.querySelector<HTMLButtonElement>('.reader-toggle')!.click())
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(frame.width).toBe(978)
  toggle()
  await vi.waitFor(() => expect(frame.widen).toBeTruthy(), 3000)
  await frame.widen!(580)
  expect(frame.width).toBe(978 + 580)
  // The width of documents is none of this.
  expect(localStorage.getItem(keys[0])).toBe('692')
  toggle()
  await vi.waitFor(() => expect(frame.width).toBe(978), 2000)
  // Only as far as the screen goes.
  toggle()
  await frame.widen!(3000)
  expect(frame.width).toBe(1920)
  toggle()
  await vi.waitFor(() => expect(frame.width).toBe(978), 2000)
})

it('moves the window once each way, and only for an article', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mac OS X')
  localStorage.setItem(keys[0], '692')
  localStorage.setItem(keys[1], '286')
  Object.defineProperty(window, 'innerWidth', { value: 978, configurable: true })
  Object.assign(frame, { width: 978, glides: [], widen: undefined })
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const toggle = () => afterUiEvent(() => host.querySelector<HTMLButtonElement>('.reader-toggle')!.click())
  const settle = () => new Promise(resolve => setTimeout(resolve, 700))
  await settle()
  // Opening and closing subscriptions leaves the size of the window alone.
  toggle()
  await vi.waitFor(() => expect(frame.widen).toBeTruthy(), 3000)
  toggle()
  await settle()
  expect(frame.glides).toEqual([])
  toggle()
  await settle()
  await frame.widen!(366)
  toggle()
  await settle()
  expect(frame.glides).toEqual([{ x: 0, width: 978 + 366 }, { x: 0, width: 978 }])
  // Made wider by hand there, it still goes back, and documents keep their width.
  toggle()
  await settle()
  frame.width = 1300
  Object.defineProperty(window, 'innerWidth', { value: 1300, configurable: true })
  window.dispatchEvent(new Event('resize'))
  await settle()
  expect(localStorage.getItem(keys[0])).toBe('692')
  toggle()
  await vi.waitFor(() => expect(frame.width).toBe(978), 2000)
})
