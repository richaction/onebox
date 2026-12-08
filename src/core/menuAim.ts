// "Menu aim": keep a submenu open only while the pointer is actually travelling
// toward it. Moving to another row in any other direction switches at once.

export interface Point { x: number; y: number }
export interface Box { left: number; right: number; top: number; bottom: number }

const cross = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)

/**
 * Whether a pointer that moved from `from` to `to` is heading into `submenu`,
 * which opens on `side` of the menu: `to` lies in the triangle between `from`
 * and the two corners of the submenu's near edge.
 */
export function headingToward(from: Point | undefined, to: Point, submenu: Box, side: 'left' | 'right') {
  if (!from) return false
  const edge = side === 'right' ? submenu.left : submenu.right
  // Moving away from the submenu, or not at all horizontally, never counts.
  if (side === 'right' ? to.x <= from.x : to.x >= from.x) return false
  const top = { x: edge, y: submenu.top }
  const bottom = { x: edge, y: submenu.bottom }
  const d1 = cross(from, top, to)
  const d2 = cross(top, bottom, to)
  const d3 = cross(bottom, from, to)
  const negative = d1 < 0 || d2 < 0 || d3 < 0
  const positive = d1 > 0 || d2 > 0 || d3 > 0
  return !(negative && positive)
}
