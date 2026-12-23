import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const own = /^onebox(?:-|$)/
const day = 24 * 60 * 60 * 1000

async function lastBuilt(directory) {
  let latest = (await stat(directory)).mtimeMs
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    latest = Math.max(latest, (await stat(join(directory, entry.name))).mtimeMs)
  }
  return latest
}

/**
 * Cargo keeps the output of every configuration it has ever built, and never removes one.
 * Drop Onebox's own output that no build has touched lately. Dependencies stay, since they are
 * built once and used for months. Removing too much only costs a rebuild.
 */
export async function pruneBuildCache(target, now = Date.now(), age = 2 * day) {
  let removed = 0
  const prune = async directory => {
    for (const name of await readdir(directory).catch(() => [])) {
      const path = join(directory, name)
      try {
        if (now - await lastBuilt(path) < age) continue
        await rm(path, { recursive: true, force: true })
        removed++
      } catch { /* Another build may be using it. Try again next time. */ }
    }
  }
  const debug = join(target, 'debug')
  for (const name of await readdir(join(debug, 'build')).catch(() => [])) {
    if (own.test(name)) await prune(join(debug, 'build', name))
  }
  await prune(join(debug, 'incremental'))
  return removed
}
