/** Splits images, in order, into rows that each fill `width` with every image whole.
 *
 * Breaks are chosen for the whole run at once, as in paragraph typesetting: filling
 * rows one by one strands the last image and leaves odd heights beside panoramas.
 * Returns the width of each image; dividing by its ratio gives the row's height. */
export function fitRows(ratios: readonly number[], width: number, height: number, gap: number): number[] {
  const count = ratios.length
  const cost = new Array<number>(count + 1).fill(Infinity)
  const start = new Array<number>(count + 1).fill(0)
  const heights = new Array<number>(count + 1).fill(height)
  cost[0] = 0
  for (let end = 1; end <= count; end++) {
    let sum = 0
    for (let from = end - 1; from >= 0; from--) {
      sum += ratios[from]
      const full = (width - gap * (end - from - 1)) / sum
      // More images only make the row lower; one alone is always allowed.
      if (from < end - 1 && full < height * 0.4) break
      // A last row that nearly fills the width does so, or it looks misaligned. One that
      // would have to grow a lot stays at the usual height, left-aligned.
      const short = end === count && full > height * 1.5
      const penalty = short ? 0.3 * (1 - height / full) : Math.log2(full / height) ** 2
      if (cost[from] + penalty >= cost[end]) continue
      cost[end] = cost[from] + penalty
      start[end] = from
      heights[end] = short ? height : full
    }
  }
  const widths = new Array<number>(count)
  for (let end = count; end > 0; end = start[end]) {
    // Browsers lay out in 1/64 px; rounding down keeps a full row from wrapping.
    for (let i = start[end]; i < end; i++) widths[i] = Math.floor(ratios[i] * heights[end] * 64) / 64
  }
  return widths
}
