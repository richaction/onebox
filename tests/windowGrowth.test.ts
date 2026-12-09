import { expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/window', () => ({}))
const { growSpan } = await import('../src/core/windowGrowth')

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
