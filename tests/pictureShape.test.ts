import { flush } from 'solid-js'
import { expect, it } from 'vitest'
import { pictureShape, sawPicture } from '../src/ui/pictureShape'

it('gives all pictures of a source the shape most of them have, and keeps it', () => {
  const see = (source: string, ...sizes: [number, number][]) => { for (const [i, [width, height]] of sizes.entries()) { sawPicture(source, String(i), width, height); flush() } }
  expect(pictureShape('a')).toBe(4 / 3)
  // One tall picture among wide ones changes nothing.
  see('a', [1200, 675], [600, 1000], [900, 383], [1280, 720], [1200, 675])
  expect(pictureShape('a')).toBe(16 / 9)
  see('a', [10, 10], [10, 10], [10, 10], [10, 10], [10, 10], [10, 10])
  expect(pictureShape('a')).toBe(16 / 9)
  see('b', [800, 800])
  expect(pictureShape('b')).toBe(1)
  // The same picture seen again counts once, and only settled shapes are remembered.
  see('b', [810, 800], [0, 0])
  sawPicture('b', '0', 800, 800)
  expect(JSON.parse(localStorage.getItem('onebox.reader.shapes')!)).toEqual({ a: 16 / 9 })
})
