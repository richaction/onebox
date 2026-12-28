import { isTauri } from '@tauri-apps/api/core'
import { invoke } from './invoke'
import { readerSync } from './readerSync'

/** The names in every folder that was put in order, by the name of the folder. */
export type FolderOrders = Record<string, string[]>
let sharing: ReturnType<typeof setTimeout> | undefined

/** Kept with what else the reader decided, so it goes to the other computers by backup and shared folder. */
export const noteOrder = {
  enabled: isTauri,
  /** All orders. `known` are those of this window: they are taken in where none is kept yet. */
  load: (known: FolderOrders) => invoke<FolderOrders>('note_orders', { known }),
  async save(folder: string, names: string[]) {
    await invoke<void>('note_order_set', { folder, names })
    clearTimeout(sharing)
    sharing = setTimeout(() => void readerSync.now(), 3000)
  },
}
