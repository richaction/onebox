export type HeightChange = { before: number; after: number; rise: number }
/** The left edge and the width that change along with the height, in physical pixels. */
export type Across = { x: number; width: number }
type Stretch = (height: number, drop: number, across?: Across) => Promise<HeightChange | null>

const key = 'onebox.reader.window-height'
/** How much taller the window gets for reading, until the reader chooses a height there. */
const more = 140

/** Makes the window taller while subscriptions are open, and gives it its height back afterwards.
 *  Resolves to whether the window moved, and `across` with it. */
export function createReaderHeight(stretch: Stretch, height = () => window.innerHeight) {
  let held: HeightChange | undefined
  return async (reading: boolean, across?: Across) => {
    if (reading === !!held) return false
    if (!held) {
      const now = height()
      let own = 0
      try { own = Number(localStorage.getItem(key)) || 0 } catch { /* The usual height. */ }
      const wanted = own ? Math.max(now, own) : now + more
      if (wanted > now) held = await stretch(wanted, 0, across) ?? undefined
      return !!held
    }
    const { before, after, rise } = held
    held = undefined
    // Dragged to another height while reading: that is the one wanted there from now on.
    const chosen = height()
    if (Math.abs(chosen - after) > 2) try { localStorage.setItem(key, String(chosen)) } catch { /* This time only. */ }
    return !!await stretch(before, rise, across)
  }
}
