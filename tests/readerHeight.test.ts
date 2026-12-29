import { afterEach, expect, it, vi } from 'vitest'
import { createReaderHeight, type Across } from '../src/core/readerHeight'

afterEach(() => localStorage.removeItem('onebox.reader.window-height'))

it('is taller while reading, takes the height back, and remembers one chosen there', async () => {
  let height = 760
  const stretch = vi.fn(async (wanted: number, _drop: number, _across?: Across) => {
    const change = { before: height, after: Math.min(1000, wanted), rise: wanted > height ? 30 : 0 }
    height = change.after
    return change
  })
  const reading = createReaderHeight(stretch, () => height)
  await reading(false)
  expect(stretch).not.toHaveBeenCalled()
  await reading(true)
  await reading(true)
  expect([height, stretch.mock.calls.length]).toEqual([900, 1])
  await reading(false)
  expect(height).toBe(760)
  // What the top edge went up, it comes down again.
  expect(stretch).toHaveBeenLastCalledWith(760, 30, undefined)
  await reading(true)
  height = 820
  await reading(false)
  expect(height).toBe(760)
  await reading(true)
  expect(height).toBe(820)
  // The width goes back in the same movement.
  expect(await reading(false, { x: 5, width: 978 })).toBe(true)
  expect(stretch).toHaveBeenLastCalledWith(760, 30, { x: 5, width: 978 })
  expect(await reading(false, { x: 5, width: 978 })).toBe(false)
  // Never made smaller for reading.
  height = 950
  await reading(true)
  expect(height).toBe(950)
})

it('leaves a window alone that fills the screen', async () => {
  const stretch = vi.fn(async () => null)
  const reading = createReaderHeight(stretch, () => 900)
  await reading(true)
  await reading(false)
  expect(stretch).toHaveBeenCalledTimes(1)
})
