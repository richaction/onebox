import { expect, it } from 'vitest'
import { fitRows } from '../src/ui/galleryRows'

/** Groups widths back into rows, by the height each image ends up with. */
function rows(ratios: number[], width: number, height = 240, gap = 4) {
  const result: { count: number; height: number; used: number }[] = []
  fitRows(ratios, width, height, gap).forEach((w, i) => {
    const h = w / ratios[i], last = result.at(-1)
    if (last && Math.abs(last.height - h) < 0.2 && last.used + gap + w <= width) {
      last.count++
      last.used += gap + w
    } else result.push({ count: 1, height: h, used: w })
  })
  return result
}

it('keeps the last image with the others instead of stranding it', () => {
  const found = rows([0.78, 0.67, 0.75, 0.67, 1.33, 0.56], 1152)
  expect(found.map(row => row.count)).toEqual([6])
  expect(found[0].used).toBeCloseTo(1152, 0)
})

it('fills every row but the last, in order, without overflowing', () => {
  const mixed = [0.75, 1.5, 0.67, 1.78, 0.56, 1, 4.5, 1.33, 0.75, 0.75, 1.78, 1.5, 0.67, 0.3, 1.33]
  for (const width of [1152, 752, 432]) {
    const found = rows(mixed, width)
    expect(found.reduce((sum, row) => sum + row.count, 0)).toBe(mixed.length)
    for (const row of found) expect(row.used).toBeLessThanOrEqual(width)
    for (const row of found.slice(0, -1)) expect(row.used).toBeGreaterThan(width - 1)
  }
})

it('leaves a lone image at the usual height and fits a panorama to the page', () => {
  expect(fitRows([0.75], 1152, 240, 4)).toEqual([180])
  expect(fitRows([8], 1152, 240, 4)).toEqual([1152])
  expect(fitRows([], 1152, 240, 4)).toEqual([])
})

it('fills the width with a last row that is nearly full, like the rows above it', () => {
  const landscape = 1.767, portrait = 0.5625
  const found = rows([landscape, landscape, portrait, landscape], 691, 300, 12)
  expect(found.map(row => row.count)).toEqual([1, 2, 1])
  for (const row of found) expect(row.used).toBeGreaterThan(690)
  // On a wide page the same video would become huge, so it keeps its size.
  expect(fitRows([landscape], 1152, 300, 12)[0]).toBeCloseTo(530, 0)
})
