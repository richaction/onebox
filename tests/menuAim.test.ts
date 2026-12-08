import { expect, it } from 'vitest'
import { headingToward } from '../src/core/menuAim'

// Menu rows span x 0–220; a submenu opens on the right at x 226–446, y 0–300.
const submenu = { left: 226, right: 446, top: 0, bottom: 300 }

it('counts a move toward the open submenu as aiming', () => {
  expect(headingToward({ x: 120, y: 20 }, { x: 160, y: 50 }, submenu, 'right')).toBe(true)
  expect(headingToward({ x: 200, y: 100 }, { x: 210, y: 90 }, submenu, 'right')).toBe(true)
})

it('switches at once for vertical moves, moves away, and moves that miss the submenu', () => {
  expect(headingToward({ x: 120, y: 20 }, { x: 120, y: 60 }, submenu, 'right')).toBe(false)
  expect(headingToward({ x: 160, y: 20 }, { x: 120, y: 50 }, submenu, 'right')).toBe(false)
  // Steeply downward: below the line to the submenu's bottom-left corner.
  expect(headingToward({ x: 200, y: 280 }, { x: 205, y: 340 }, submenu, 'right')).toBe(false)
  expect(headingToward(undefined, { x: 160, y: 50 }, submenu, 'right')).toBe(false)
})

it('mirrors for a submenu on the left', () => {
  const left = { left: -226, right: -6, top: 0, bottom: 300 }
  expect(headingToward({ x: 100, y: 20 }, { x: 60, y: 50 }, left, 'left')).toBe(true)
  expect(headingToward({ x: 100, y: 20 }, { x: 140, y: 50 }, left, 'left')).toBe(false)
})
