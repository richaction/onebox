import { invoke } from './invoke'
import { announceRestore } from './newsBackup'
import { collectWindow, mergeWindow } from './windowBackup'

/** `others` are the computers that use the same folder, and when each of them changed something last. */
export type SyncState = { folder: string; changed: boolean
  /** Stopped by the reader. The folder is remembered to go on with. */
  paused?: boolean; others: { name: string; at: number }[]
  /** Settings and reports of the others, as far as they were not seen before. */
  windows?: unknown[] }

let last: SyncState | null = null
let error: string | undefined
let running: Promise<SyncState | null> | undefined

async function run(start: () => Promise<SyncState | null>) {
  try {
    last = await start()
    error = undefined
  } catch (reason) { error = String(reason) }
  // The panels show what came from the other computers, as after restoring a backup.
  if (!error && last?.changed) announceRestore()
  return last
}

/** Backs up on this computer, and keeps all computers the same through a folder of a cloud drive. */
export const readerSync = {
  /** Backs up when it is time, and brings this computer up to date when there is a folder. Calls while one is running share it. */
  now: () => running ??= run(() => invoke<SyncState | null>('reader_sync', { window: collectWindow() })).finally(() => { running = undefined }),
  /** Uses a folder, or none. A computer that is new to it also takes the settings it does not have yet. */
  async choose(folder: string | null) {
    await running
    const state = await run(() => invoke<SyncState | null>('reader_sync_folder', { folder, window: collectWindow() }))
    if (error) throw new Error(error)
    return { settings: (state?.windows ?? []).reduce<number>((sum, window) => sum + mergeWindow(window).settings, 0) }
  },
  /** Goes on with the folder that syncing was stopped for. */
  resume: () => readerSync.choose(last!.folder),
  state: () => ({ last, error }),
}
