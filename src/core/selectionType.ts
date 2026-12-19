import { Selection } from '@tiptap/pm/state'

// ProseMirror keeps JSON IDs for the lifetime of its Selection class. Reuse
// the same constructor across module reloads, including for instanceof checks.
export function selectionType<T extends Parameters<typeof Selection.jsonID>[1]>(id: string, type: T): T {
  const key = Symbol.for('onebox.selection.' + id)
  const registered: T | undefined = Reflect.get(Selection, key)
  if (registered) return registered
  Selection.jsonID(id, type)
  Object.defineProperty(Selection, key, { value: type })
  return type
}
