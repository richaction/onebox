import { createSignal, onCleanup } from 'solid-js'
import { t } from '../i18n'
import { aiFailure } from '../io/aiSession'
import { documentUpdates } from '../io/documentUpdates'
import { addStep, type AiStep } from '../io/ai'
import type { WorkspaceEntry } from '../io/tauri'

/** A check as the AI sidebar of the note shows it. */
export type UpdateCheck = { id: number; steps: AiStep[]; started: number; ended?: number
  status: 'working' | 'done' | 'stopped' | 'failed'; text: string; error?: string }

export function createDocumentUpdateActions(
  /** Brings the note and its AI sidebar up, where the check can be followed. */
  show: (entry: WorkspaceEntry) => Promise<void>,
  prepare: (path: string) => Promise<void>,
  apply: (path: string, expected: string, section: string) => Promise<void>,
) {
  const jobs = new Map<string, AbortController>()
  const [running, setRunning] = createSignal<string[]>([])
  const [checks, setChecks] = createSignal<Readonly<Record<string, UpdateCheck>>>({})
  let count = 0
  const [message, setMessage] = createSignal('')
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
    const finish = (status: UpdateCheck['status'], text: string) => {
      change({ status, ended: Date.now(), ...(status === 'failed' ? { error: text } : { text }) })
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
      await apply(path, version, result.section)
      finish('done', result.missed ? t('Added {0} updates. Unverified items were skipped.', result.count) : t('Added {0} updates.', result.count))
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
  return { running, checks, checking: (path: string) => running().includes(path), check, message }
}

export class UpdateConflict extends Error {
  constructor(message = t('This document changed. Check again.')) { super(message) }
}
