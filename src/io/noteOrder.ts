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
  /** Which folders are open, by the names of the folders. `known` is taken in as for the orders. */
  opened: (known: Record<string, boolean>) => invoke<Record<string, boolean>>('note_folders', { known }),
  /** Goes along with the next regular look at the other computers: folders are opened and closed all the time. */
  open: (folders: Record<string, boolean>) => invoke<void>('note_folders_set', { folders }),
}
