import { createSignal, onCleanup } from 'solid-js'
import { t } from '../i18n'
import { aiFailure } from '../io/aiSession'
import { documentUpdates, type UpdateHistory, type UpdateRequest } from '../io/documentUpdates'
import type { WorkspaceEntry } from '../io/tauri'

export function createDocumentUpdateActions(
  prepare: (path: string) => Promise<void>,
  apply: (path: string, expected: string, change: UpdateRequest) => Promise<void>,
) {
  const jobs = new Map<string, AbortController>()
  const [running, setRunning] = createSignal<string[]>([])
  const [message, setMessage] = createSignal('')
  const [dialog, setDialog] = createSignal<{ entry: WorkspaceEntry; history: UpdateHistory }>()
  let timer: ReturnType<typeof setTimeout>
  let disposed = false
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
    for (const job of jobs.values()) job.abort()
  })
  function notify(entry: WorkspaceEntry, text: string) {
    if (disposed) return
    clearTimeout(timer)
    setMessage(entry.name + ' · ' + text)
    timer = setTimeout(() => setMessage(''), 9000)
  }
  async function check(entry: WorkspaceEntry) {
    const { path } = entry
    const pending = jobs.get(path)
    if (pending) { pending.abort(); return }
    const task = new AbortController()
    const { signal } = task
    jobs.set(path, task)
    setRunning([...jobs.keys()])
    const deadline = setTimeout(() => task.abort('timeout'), 5 * 60_000)
    try {
      await prepare(path)
      const { text, version } = await documentUpdates.read(path)
      if (!text.trim() || /^\s*<!--onebox:gallery(?: rows)?-->/.test(text)) return notify(entry, t('Choose a non-empty Markdown note.'))
      signal.throwIfAborted()
      const stopped = Promise.withResolvers<never>()
      signal.addEventListener('abort', () => stopped.reject(signal.reason), { once: true })
      const result = await Promise.race([documentUpdates.check(entry.name, text, signal), stopped.promise])
      signal.throwIfAborted()
      if (!result.count) return notify(entry, result.missed ? t('No new information could be verified.') : t('No new information found.'))
      clearTimeout(deadline)
      await apply(path, version, { action: 'update', section: result.section })
      notify(entry, result.missed ? t('Added {0} updates. Unverified items were skipped.', result.count) : t('Added {0} updates.', result.count))
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason === 'timeout') notify(entry, t('Update check timed out.'))
      } else if (aiFailure(error) === 'expired' || String(error).includes(t('Sign in with ChatGPT in the AI sidebar first'))) {
        notify(entry, t('Sign in with ChatGPT in the AI sidebar first'))
      } else if (aiFailure(error) === 'limited') {
        notify(entry, t('ChatGPT usage limit reached. Try again later.'))
      } else {
        notify(entry, error instanceof UpdateConflict ? error.message : t('The update check failed.'))
      }
    } finally {
      clearTimeout(deadline)
      jobs.delete(path)
      if (!disposed) setRunning([...jobs.keys()])
    }
  }
  async function history(entry: WorkspaceEntry) {
    try {
      await prepare(entry.path)
      const history = await documentUpdates.history(entry.path)
      if (!disposed) setDialog({ entry, history })
    } catch (error) {
      notify(entry, error instanceof UpdateConflict ? error.message : t('Could not load update history.'))
    }
  }
  async function restore(id: number) {
    const current = dialog()
    if (!current) return
    const { entry, history } = current
    jobs.get(entry.path)?.abort()
    await apply(entry.path, history.version, { action: 'restore', id })
    notify(entry, t('Version restored.'))
  }
  return { checking: (path: string) => running().includes(path), check, history, dialog, restore, close: () => setDialog(undefined), message }
}

export class UpdateConflict extends Error {
  constructor() { super(t('This document changed. Check again.')) }
}
