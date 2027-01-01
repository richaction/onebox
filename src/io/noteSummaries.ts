import { isPrivate, privacyRules } from '../core/aiPrivacy'
import { isNote, isSealed } from '../core/sealedNote'
import { locale } from '../i18n'
import { ai } from './ai'
import { knowledge, type NotePreview } from './knowledge'
import { preferredModel, structuredTurn } from './structuredTurn'

export interface NoteDescription { text: string; generated: boolean; stale?: boolean }
type Result = { items: { id: number; summary: string }[] }
const idle = 15_000
const retry = 5 * 60_000

/** A single queue for the expanded part of the tree. No paths or filenames go to GPT. */
export function watchNoteSummaries(
  paths: string[], owner: (path: string) => string | undefined, ready: () => boolean,
  show: (rows: Map<string, NoteDescription>) => void,
  options: {
    previous?: Map<string, NoteDescription>
    updating?: (paths: Set<string>) => void
  } = {},
) {
  const allowed = (path: string, rules = privacyRules()) => {
    const root = owner(path)
    return root && isNote(path) && !isSealed(path) && !isPrivate(path, root, rules)
  }
  const controller = new AbortController()
  const { signal } = controller
  const pending: NotePreview[] = []
  // Keep earlier batches and collapsed folders visible while their replacements load.
  const descriptions = new Map(options.previous)
  let updating = false
  const finish = () => {
    if (!updating) return
    updating = false
    options.updating?.(new Set())
  }
  let timer: ReturnType<typeof setTimeout>
  let lastInput = Date.now()
  const activity = () => { lastInput = Date.now() }
  const events = ['keydown', 'pointerdown', 'wheel', 'input']
  for (const event of events) window.addEventListener(event, activity, true)

  const display = (requested: string[], rows: NotePreview[]) => {
    const found = new Map(rows.map(row => [row.path, row]))
    const rules = privacyRules()
    for (const path of requested) {
      const row = found.get(path)
      const text = row && (row.summary || row.text).replace(/\s+/gu, ' ').trim().slice(0, 180)
      const previous = descriptions.get(path)
      if (!row || !text || !allowed(path, rules)) descriptions.delete(path)
      else if (!row.summary && previous?.generated) descriptions.set(path, { ...previous, stale: true })
      else descriptions.set(path, { text, generated: !!row.summary })
    }
    show(new Map(descriptions))
  }
  const schedule = (delay: number) => {
    if (!signal.aborted && pending.length) timer = setTimeout(() => void generate(), delay)
  }
  const generate = async () => {
    const remaining = idle - (Date.now() - lastInput)
    if (remaining > 0) return schedule(remaining)
    if (!ready()) return schedule(idle)
    try {
      if (!await ai.account()) return schedule(retry)
      if (signal.aborted) return
      const model = await preferredModel()
      if (signal.aborted) return
      if (!ready() || Date.now() - lastInput < idle) return schedule(idle)
      const count = Math.min(pending.length, 4)
      const batch = pending.slice(0, count).filter(row => allowed(row.path))
      let delay = idle
      if (batch.length) {
        const notes = batch.map(({ text }, id) => ({ id, text }))
        updating = true
        options.updating?.(new Set(batch.map(row => row.path)))
        const result = await structuredTurn<Result>('notesummaries', JSON.stringify({ language: locale, notes }),
          model, AbortSignal.any([signal, AbortSignal.timeout(90_000)]))
        if (signal.aborted) return
        const updates = batch.flatMap(({ path, version }, id) => {
          const item = result.items.find(entry => entry.id === id)
          const text = item?.summary?.trim().slice(0, 180)
          return text && allowed(path) ? [{ path, version, text }] : []
        })
        if (updates.length) {
          const requested = updates.map(row => row.path)
          const rows = await knowledge.previews(requested, locale, updates)
          if (signal.aborted) return
          display(requested, rows)
          // The file may have changed during generation. Queue only its new version.
          pending.push(...rows.filter(row => !row.summary && row.text.trim()))
        }
        if (updates.length < batch.length) {
          pending.push(...batch.filter(row => allowed(row.path) && !updates.some(update => update.path === row.path)))
          delay = retry
        }
      }
      pending.splice(0, count)
      schedule(delay)
    } catch {
      // Stay on the local excerpt while signed out, offline or rate limited.
      schedule(retry)
    } finally {
      finish()
    }
  }
  const load = async () => {
    const rules = privacyRules()
    const notes = paths.filter(path => allowed(path, rules))
    for (let i = 0; i < notes.length; i += 64) {
      const requested = notes.slice(i, i + 64)
      const rows = await knowledge.previews(requested, locale)
      if (signal.aborted) return
      display(requested, rows)
      pending.push(...rows.filter(row => !row.summary && row.text.trim()))
    }
    if (!notes.length) show(new Map())
    schedule(Math.max(0, idle - (Date.now() - lastInput)))
  }
  void load().catch(console.warn)
  return () => {
    controller.abort()
    finish()
    clearTimeout(timer)
    for (const event of events) window.removeEventListener(event, activity, true)
  }
}
