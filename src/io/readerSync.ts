import { invoke } from './invoke'
import { announceRestore } from './newsBackup'

/** `others` are the computers that use the same folder, and when each of them changed something last. */
export type SyncState = { folder: string; changed: boolean; others: { name: string; at: number }[] }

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

/** Keeps all computers the same through a folder of a cloud drive. */
export const readerSync = {
  /** Brings this computer up to date. Nothing without a folder. Calls while one is running share it. */
  now: () => running ??= run(() => invoke<SyncState | null>('reader_sync')).finally(() => { running = undefined }),
  /** Uses a folder, or none. */
  async choose(folder: string | null) {
    await running
    const state = await run(() => invoke<SyncState | null>('reader_sync_folder', { folder }))
    if (error) throw new Error(error)
    return state
  },
  state: () => ({ last, error }),
}
