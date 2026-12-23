import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error The development scripts are plain JavaScript without declarations.
import { pruneBuildCache } from '../scripts/dev-cache.mjs'

it('drops only stale Onebox output, and keeps dependencies and recent builds', async () => {
  const target = await mkdtemp(join(tmpdir(), 'onebox-cache-'))
  const now = Date.now()
  const add = async (path: string, days: number) => {
    const directory = join(target, 'debug', path)
    await mkdir(join(directory, 'out'), { recursive: true })
    await writeFile(join(directory, 'out', 'lib.o'), '')
    const time = new Date(now - days * 86400000)
    await utimes(join(directory, 'out'), time, time)
    await utimes(directory, time, time)
  }
  try {
    await add('build/onebox/old', 5)
    await add('build/onebox/current', 1)
    await add('build/onebox-video/old', 5)
    await add('build/tauri/old', 90)
    await add('incremental/onebox_lib-old', 5)
    await add('incremental/onebox_lib-current', 0)
    // An old configuration that was just built again.
    await add('build/onebox/reused', 5)
    await utimes(join(target, 'debug/build/onebox/reused/out'), new Date(now), new Date(now))
    expect(await pruneBuildCache(target, now)).toBe(3)
    expect((await readdir(join(target, 'debug/build/onebox'))).sort()).toEqual(['current', 'reused'])
    expect(await readdir(join(target, 'debug/build/onebox-video'))).toEqual([])
    expect(await readdir(join(target, 'debug/build/tauri'))).toEqual(['old'])
    expect(await readdir(join(target, 'debug/incremental'))).toEqual(['onebox_lib-current'])
    expect(await pruneBuildCache(join(target, 'missing'))).toBe(0)
  } finally { await rm(target, { recursive: true, force: true }) }
})
