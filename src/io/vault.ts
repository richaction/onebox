import { isTauri } from '@tauri-apps/api/core'
import { invoke } from './invoke'

/** What a note to be encrypted holds besides its text. `shared` pictures belong to other notes, too. */
export type NoteContents = { images: number; shared: number; videos: number; existing: boolean }

/** Encrypted notes. Only the native side has the key, and only while the vault is open. */
export const vault = {
  enabled: isTauri,
  status: () => invoke<{ exists: boolean; open: boolean; canSeal: boolean }>('vault_status'),
  /** Sets the first password. Resolves to the recovery code, which is shown once and kept nowhere. */
  create: (password: string) => invoke<string>('vault_create', { password }),
  /** Takes the password or the recovery code. */
  unlock: (password: string) => invoke<void>('vault_unlock', { password }),
  lock: () => invoke<void>('vault_lock'),
  /** `secret` is the present password, or the recovery code. */
  changePassword: (secret: string, recovery: boolean, password: string) => invoke<void>('vault_change_password', { secret, recovery, password }),
  inspect: (path: string) => invoke<NoteContents>('vault_inspect', { path }),
  /** Encrypts a note with its pictures, or decrypts it. Resolves to its new path. */
  seal: (path: string, seal: boolean) => invoke<string>('vault_seal', { path, seal }),
}

/** What the native side answers when the password is needed. It is also the event for a locked screen. */
export const vaultLocked = 'vault-locked'
export const needsUnlock = (error: unknown) => String(error instanceof Error ? error.message : error).includes(vaultLocked)
