import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { afterUiEvent } from './uiEvents'

const frame = vi.hoisted(() => ({ glides: [] as { height?: number; drop: number; across?: { x: number; width: number } }[], width: 978, height: 760, widen: undefined as ((by: number) => Promise<void>) | undefined }))
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async (command: string, args: (typeof frame.glides)[number]) => {
    if (command !== 'glide_window') return null
    frame.glides.push(args)
    const before = frame.height
    frame.height = args.height ?? before
    if (args.across) frame.width = args.across.width
    for (const [name, value] of [['innerWidth', frame.width], ['innerHeight', frame.height]] as const) Object.defineProperty(window, name, { value, configurable: true })
    return { before, after: frame.height, rise: 0 }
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

it('takes width and height back in one movement', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mac OS X')
  localStorage.setItem(keys[0], '692')
  localStorage.setItem(keys[1], '286')
  for (const [name, value] of [['innerWidth', 978], ['innerHeight', 760]] as const) Object.defineProperty(window, name, { value, configurable: true })
  Object.assign(frame, { width: 978, height: 760, glides: [], widen: undefined })
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const toggle = () => afterUiEvent(() => host.querySelector<HTMLButtonElement>('.reader-toggle')!.click())
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(frame.glides).toEqual([])
  toggle()
  await vi.waitFor(() => expect(frame.widen).toBeTruthy(), 3000)
  await vi.waitFor(() => expect(frame.height).toBe(900))
  await frame.widen!(580)
  expect(frame.width).toBe(1558)
  frame.glides = []
  toggle()
  await vi.waitFor(() => expect(frame.glides).toHaveLength(1), 2000)
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(frame.glides).toMatchObject([{ height: 760, drop: 0, across: { x: 0, width: 978 } }])
  // Without an article there is only the height to take back.
  toggle()
  await vi.waitFor(() => expect(frame.height).toBe(900))
  frame.glides = []
  toggle()
  await vi.waitFor(() => expect(frame.height).toBe(760), 2000)
  expect(frame.glides).toHaveLength(1)
  expect(frame.width).toBe(978)
})
