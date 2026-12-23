import { expect, it, vi } from 'vitest'

const frame = { x: 0, width: 0 }
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => false, isMaximized: async () => false, scaleFactor: async () => 2,
    outerPosition: async () => ({ x: frame.x, y: 0 }),
    outerSize: async () => ({ width: frame.width, height: 1000 }), innerSize: async () => ({ width: frame.width, height: 1000 }),
  }),
  currentMonitor: async () => ({ workArea: { position: { x: 0, y: 0 }, size: { width: 3024, height: 1900 } } }),
}))
const { createWindowGrowth, growSpan } = await import('../src/core/windowGrowth')

const screen = { start: 0, size: 1440 }

it('widens to the right when the screen has room', () => {
  expect(growSpan({ start: 100, size: 900 }, screen, 300)).toEqual({ start: 100, size: 1200 })
})

it('slides left when the right edge would leave the screen', () => {
  expect(growSpan({ start: 400, size: 900 }, screen, 300)).toEqual({ start: 240, size: 1200 })
})

it('grows only as far as the screen allows', () => {
  expect(growSpan({ start: 100, size: 1300 }, screen, 300)).toEqual({ start: 0, size: 1440 })
  expect(growSpan({ start: 0, size: 1440 }, screen, 300)).toEqual({ start: 0, size: 1440 })
})

it('respects screens that do not start at zero', () => {
  expect(growSpan({ start: -1800, size: 1000 }, { start: -1920, size: 1920 }, 400)).toEqual({ start: -1800, size: 1400 })
})

it.each([
  // [window x, window width, panel width wanted, panel width shown]: all in CSS pixels on a 1512 px screen.
  { name: 'with room for the whole panel', x: 100, width: 1000, wanted: 306, shown: 306 },
  { name: 'with room for a part of it', x: 206, width: 1100, wanted: 460, shown: 412 },
  { name: 'when the document gives up some width', x: 0, width: 1400, wanted: 460, shown: 260 },
])('gives the window back its size and place $name, however often', async ({ x, width, wanted, shown }) => {
  const growth = createWindowGrowth()
  Object.assign(frame, { x: x * 2, width: width * 2 })
  for (let i = 0; i < 3; i++) {
    Object.assign(frame, (await growth.plan(undefined, wanted))!.to)
    expect(frame.width).toBe(Math.min(3024, (width + wanted) * 2))
    Object.assign(frame, (await growth.plan(shown, 0))!.to)
    expect({ x: frame.x / 2, width: frame.width / 2 }).toEqual({ x, width })
  }
})
