import { createSignal } from 'solid-js'

// The pictures of one source share one shape: square for some, wide for others, whatever most of its own are.
const key = 'onebox.reader.shapes'
const shapes = [3 / 4, 1, 4 / 3, 16 / 9]
/** So many pictures settle the shape. It then stays, so that the list does not move. */
const enough = 5
const seen = new Map<string, Map<string, number>>()

function stored(): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}')
    return Object.fromEntries(Object.entries(value).filter((row): row is [string, number] => shapes.includes(row[1] as number)))
  } catch { return {} }
}
const [settled, setSettled] = createSignal(stored())
const [guessed, setGuessed] = createSignal<Record<string, number>>({})

/** Width by height for the pictures of a source. */
export const pictureShape = (source: string) => settled()[source] ?? guessed()[source] ?? 4 / 3

/** Takes the size of a picture that has loaded into account. */
export function sawPicture(source: string, address: string, width: number, height: number) {
  if (settled()[source] || !width || !height) return
  const sizes = seen.get(source) ?? new Map<string, number>()
  seen.set(source, sizes.set(address, width / height))
  const sorted = [...sizes.values()].sort((a, b) => a - b)
  const middle = sorted[Math.floor(sorted.length / 2)]
  const shape = shapes.reduce((best, next) => Math.abs(Math.log(next / middle)) < Math.abs(Math.log(best / middle)) ? next : best)
  if (sizes.size < enough) return void setGuessed(old => old[source] === shape ? old : { ...old, [source]: shape })
  const all = { ...settled(), [source]: shape }
  setSettled(all)
  seen.delete(source)
  try { localStorage.setItem(key, JSON.stringify(all)) } catch { /* Session only. */ }
}
