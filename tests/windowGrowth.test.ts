import { expect, it, vi } from 'vitest'
import { dragAi, dragDocument, dragFirst, share } from '../src/core/columns'

const frame = { x: 0, width: 0, full: false }
const sizes: number[] = []
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => frame.full, isMaximized: async () => false, scaleFactor: async () => 2,
    outerPosition: async () => ({ x: frame.x, y: 0 }),
    outerSize: async () => ({ width: frame.width, height: 1000 }), innerSize: async () => ({ width: frame.width, height: 1000 }),
    setSize: async (size: { width: number }) => { frame.width = size.width; sizes.push(size.width / 2) },
  }),
  currentMonitor: async () => ({ workArea: { position: { x: 0, y: 0 }, size: { width: 3024, height: 1900 } } }),
  PhysicalSize: class { constructor(public width: number, public height: number) {} },
  PhysicalPosition: class { constructor(public x: number, public y: number) {} },
}))
const { createWindowGrowth, fitSpan } = await import('../src/core/windowGrowth')
const screen = { start: 0, size: 1440 }

it('resizes AI within the available pane and leaves an overlaid document alone', () => {
  expect(dragAi(1100, 340)).toEqual({ side: 340, document: 760 })
  expect(dragAi(1100, 180)).toEqual({ side: 260, document: 840 })
  expect(dragAi(1100, 900)).toEqual({ side: 700, document: 400 })
  expect(dragAi(660, 340)).toEqual({ side: 260, document: 400 })
  expect(dragAi(600, 340)).toEqual({ side: 340, document: undefined })
  expect(dragAi(600, 700)).toEqual({ side: 600, document: undefined })
})

it('grows to the right, slides left at the edge and never past the screen', () => {
  expect(fitSpan({ start: 100, size: 900 }, screen, 1200)).toEqual({ start: 100, size: 1200 })
  expect(fitSpan({ start: 400, size: 900 }, screen, 1200)).toEqual({ start: 240, size: 1200 })
  expect(fitSpan({ start: 100, size: 1300 }, screen, 1600)).toEqual({ start: 0, size: 1440 })
  expect(fitSpan({ start: -1800, size: 1000 }, { start: -1920, size: 1920 }, 1400)).toEqual({ start: -1800, size: 1400 })
  // Getting narrower keeps the place, also of a window that hangs over the edge.
  expect(fitSpan({ start: 700, size: 900 }, screen, 700)).toEqual({ start: 700, size: 700 })
})

it.each([
  { name: 'with room for the whole panel', x: 100, width: 1000, wanted: 306 },
  { name: 'when it has to slide left', x: 206, width: 1100, wanted: 300 },
  { name: 'when the screen is too narrow', x: 206, width: 1100, wanted: 460 },
])('gives the window back its size and place $name, however often', async ({ x, width, wanted }) => {
  const growth = createWindowGrowth()
  Object.assign(frame, { x: x * 2, width: width * 2, full: false })
  for (let i = 0; i < 3; i++) {
    const open = (await growth.plan(width + wanted))!
    Object.assign(frame, open.to)
    expect(open.width).toBe(Math.min(1512, width + wanted))
    Object.assign(frame, (await growth.plan(width))!.to)
    expect({ x: frame.x / 2, width: frame.width / 2 }).toEqual({ x, width })
  }
})

it('keeps the size in full screen, and follows a divider with the newest width only', async () => {
  const growth = createWindowGrowth()
  Object.assign(frame, { x: 0, width: 2000, full: true })
  expect(await growth.plan(1200)).toBeUndefined()
  expect(await growth.hold()).toMatchObject({ fixed: true, most: 1000 })
  Object.assign(frame, { x: 200, full: false })
  const held = await growth.hold()
  expect(held).toMatchObject({ fixed: false, most: 1412 })
  sizes.length = 0
  for (const width of [1010, 1020, 1030]) held.resize(width)
  await held.settled()
  expect(sizes).toEqual([1010, 1030])
})

it('gives every column its own width, and lets the document give way when the screen has no room', () => {
  expect(share(1100, 252, 848, 0)).toEqual({ document: 848, side: 0 })
  expect(share(1406, 252, 848, 306)).toEqual({ document: 848, side: 306 })
  expect(share(1200, 252, 848, 306)).toEqual({ document: 642, side: 306 })
  // At its narrowest the document stops, and the panel gets what is left.
  expect(share(900, 252, 848, 306)).toEqual({ document: 388, side: 260 })
  // A full-screen window is wider than its columns: the last one takes the rest.
  expect(share(1512, 252, 600, 306)).toEqual({ document: 600, side: 660 })
})

it('moves only the column left of a divider while the window has room', () => {
  const start = { first: 252, document: 848, side: 306 }
  const room = { most: 1512, fixed: false }
  expect(dragFirst(start, 300, room, 180, 460)).toEqual({ first: 300, window: 1454, content: 1154, document: 848 })
  expect(dragFirst(start, 100, room, 180, 460)).toEqual({ first: 180, window: 1334, content: 1154, document: 848 })
  expect(dragDocument(start, 700, room)).toEqual({ document: 700, window: 1258, content: 1006 })
  expect(dragDocument(start, 900, room)).toEqual({ document: 900, window: 1458, content: 1206 })
  // Past the edge of the screen the document makes room for the workspace, and the panel for the document.
  expect(dragFirst(start, 400, room, 180, 460)).toEqual({ first: 400, window: 1512, content: 1112, document: 806 })
  expect(dragDocument(start, 980, room)).toEqual({ document: 980, window: 1512, content: 1260 })
  expect(dragDocument(start, 2000, room).document).toBe(1000)
  expect(dragDocument(start, 100, room).document).toBe(400)
  // In full screen the total stays.
  const fixed = { most: 1406, fixed: true }
  expect(dragFirst(start, 300, fixed, 180, 460)).toEqual({ first: 300, window: 1406, content: 1106, document: 800 })
  expect(dragDocument(start, 700, fixed)).toEqual({ document: 700, window: 1406, content: 1154 })
  expect(dragFirst({ first: 252, document: 500, side: 0 }, 460, { most: 752, fixed: true }, 180, 460).first).toBe(352)
})

it('shows the whole movement, also after a slow first frame and while sliding left', async () => {
  let clock = 0
  let slow = true
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  // Building the panel for the first time holds up a frame for longer than the movement takes.
  vi.stubGlobal('requestAnimationFrame', (done: () => void) => { clock += slow ? 400 : 16; slow = false; queueMicrotask(done); return 0 })
  try {
    const at = (x: number, width: number) => ({ x, y: 0, width, height: 1000 })
    const growth = createWindowGrowth(async (x, width) => { placed.push([x, width]); if (placed.length === 3) clock += 500 })
    const placed: number[][] = []
    sizes.length = 0
    await growth.animate(at(0, 2000), at(0, 2600))
    expect(sizes.length).toBeGreaterThan(10)
    expect(sizes[0]).toBe(1000)
    expect(sizes.at(-1)).toBe(1300)
    slow = true
    await growth.animate(at(500, 2000), at(200, 2600))
    expect(placed.length).toBeGreaterThan(10)
    expect(placed.at(-1)).toEqual([200, 2600])
    // Neither edge ever goes back, and no step takes more than half of the way.
    placed.slice(1).forEach(([x, width], i) => {
      expect(x).toBeLessThanOrEqual(placed[i][0])
      expect(x + width).toBeGreaterThanOrEqual(placed[i][0] + placed[i][1])
      expect(width - placed[i][1]).toBeLessThan(300)
    })
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals() }
})
