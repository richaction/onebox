const keyPrefix = 'onebox:workspace-'

/**
 * The sidebar remembers folder order and collapsed roots by path. When a root folder is renamed
 * on disk, move that memory to the new path: keys and the paths stored in their values.
 */
export function moveWorkspaceMemory(source: string, destination: string, storage: Storage = localStorage) {
  // Whole path segments only: renaming /a/Vault must leave /a/Vault2 alone.
  const pattern = new RegExp(source.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '(?=$|[/\\\\"])', 'gu')
  const rewrite = (text: string) => text.replace(pattern, () => destination)
  try {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => !!key?.startsWith(keyPrefix))
    for (const key of keys) {
      const value = storage.getItem(key)
      if (value === null) continue
      const [movedKey, movedValue] = [rewrite(key), rewrite(value)]
      if (movedKey === key && movedValue === value) continue
      storage.setItem(movedKey, movedValue)
      if (movedKey !== key) storage.removeItem(key)
    }
  } catch { /* Storage can be unavailable; the sidebar falls back to its defaults. */ }
}
