import { createSignal, onCleanup } from 'solid-js'
import { t } from '../i18n'
import { aiFailure } from '../io/aiSession'
import { documentUpdates, type UpdateHistory, type UpdateRequest } from '../io/documentUpdates'
import { addStep, type AiStep } from '../io/ai'
import type { WorkspaceEntry } from '../io/tauri'

/** A check as the AI sidebar of the note shows it. */
export type UpdateCheck = { id: number; steps: AiStep[]; started: number; ended?: number
  status: 'working' | 'done' | 'stopped' | 'failed'; text: string; error?: string
  /** Something was written, and the text before it can be had back. */
  written?: boolean }

export function createDocumentUpdateActions(
  /** Brings the note and its AI sidebar up, where the check can be followed. */
  show: (entry: WorkspaceEntry) => Promise<void>,
  prepare: (path: string) => Promise<void>,
  apply: (path: string, expected: string, change: UpdateRequest) => Promise<void>,
) {
  const jobs = new Map<string, AbortController>()
  const [running, setRunning] = createSignal<string[]>([])
  const [checks, setChecks] = createSignal<Readonly<Record<string, UpdateCheck>>>({})
  let count = 0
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
    let current: UpdateCheck | undefined
    const change = (patch: Partial<UpdateCheck>) => {
      if (!current || disposed) return
      const next = current = { ...current, ...patch }
      setChecks(all => ({ ...all, [path]: next }))
    }
    const finish = (status: UpdateCheck['status'], text: string, more: Partial<UpdateCheck> = {}) => {
      change({ status, ended: Date.now(), ...(status === 'failed' ? { error: text } : { text }), ...more })
      if (text) notify(entry, text)
    }
    try {
      await show(entry)
      signal.throwIfAborted()
      current = { id: ++count, steps: [], started: Date.now(), status: 'working', text: '' }
      change({})
      await prepare(path)
      const { text, version } = await documentUpdates.read(path)
      if (!text.trim() || /^\s*<!--onebox:gallery(?: rows)?-->/.test(text)) return finish('failed', t('Choose a non-empty Markdown note.'))
      signal.throwIfAborted()
      const stopped = Promise.withResolvers<never>()
      signal.addEventListener('abort', () => stopped.reject(signal.reason), { once: true })
      const result = await Promise.race([documentUpdates.check(entry.name, text, signal, step => {
        const steps = current!.steps.map(known => ({ ...known }))
        addStep(steps, step)
        change({ steps })
      }), stopped.promise])
      signal.throwIfAborted()
      if (!result.count) return finish('done', result.missed ? t('No new information could be verified.') : t('No new information found.'))
      clearTimeout(deadline)
      await apply(path, version, { action: 'update', section: result.section })
      finish('done', result.missed ? t('Added {0} updates. Unverified items were skipped.', result.count) : t('Added {0} updates.', result.count), { written: true })
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason === 'timeout') finish('failed', t('Update check timed out.'))
        else finish('stopped', '')
      } else if (aiFailure(error) === 'expired' || String(error).includes(t('Sign in with ChatGPT in the AI sidebar first'))) {
        finish('failed', t('Sign in with ChatGPT in the AI sidebar first'))
      } else if (aiFailure(error) === 'limited') {
        finish('failed', t('ChatGPT usage limit reached. Try again later.'))
      } else {
        finish('failed', error instanceof UpdateConflict ? error.message : t('The update check failed.'))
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
  return { running, checks, checking: (path: string) => running().includes(path), check, history, dialog, restore, close: () => setDialog(undefined), message }
}

export class UpdateConflict extends Error {
  constructor(message = t('This document changed. Check again.')) { super(message) }
}
