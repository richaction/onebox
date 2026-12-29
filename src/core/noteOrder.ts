// The order the reader gave the files of a folder. It is kept by names below a workspace folder, so that it means the
// same on every computer, wherever the folder lies there.
const separator = (path: string) => path.includes('\\') && !path.includes('/') ? '\\' : '/'
const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
/** The same name can be written in two ways, and cloud drives change one into the other. */
export const sameName = (text: string) => text.normalize('NFC')

/** `Reader/X 学习` for a folder in the workspace folder `Reader`. Nothing when two of them have the same name. */
export function folderId(roots: readonly string[], path: string) {
  const root = roots.filter(root => path === root || path.startsWith(root + separator(root))).sort((a, b) => b.length - a.length)[0]
  if (!root) return
  const name = sameName(nameOf(root))
  if (roots.some(other => other !== root && sameName(nameOf(other)) === name)) return
  return [name, ...path.slice(root.length).split(separator(root)).filter(Boolean).map(sameName)].join('/')
}

export function folderPath(roots: readonly string[], id: string) {
  const [name, ...rest] = id.split('/')
  const found = roots.filter(root => sameName(nameOf(root)) === name)
  if (found.length !== 1 || rest.some(part => !part || part === '..')) return
  return [found[0], ...rest].join(separator(found[0]))
}

export const namesOf = (paths: readonly string[]) => paths.map(path => sameName(nameOf(path)))
export const pathsOf = (folder: string, names: readonly string[]) => names.map(name => folder + (folder.endsWith(separator(folder)) ? '' : separator(folder)) + name)

/** A new order for what is there now. A file that is known but missing, because it is still on its way here, keeps its
 *  place behind the one it followed. */
export function reorder(now: readonly string[], before: readonly string[] = []) {
  const known = new Set(now.map(sameName))
  const order = [...now]
  for (const [i, path] of before.entries()) {
    if (known.has(sameName(path))) continue
    const previous = before.slice(0, i).findLast(other => known.has(sameName(other)))
    const at = previous === undefined ? -1 : order.findIndex(other => sameName(other) === sameName(previous))
    order.splice(at + 1, 0, path)
    known.add(sameName(path))
  }
  return order.slice(0, 5000)
}
