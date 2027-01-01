import { isPrivate } from '../core/aiPrivacy'
import { isNote, isSealed } from '../core/sealedNote'
import { locale } from '../i18n'
import { ai } from './ai'
import { knowledge, type NotePreview } from './knowledge'
import { preferredModel, structuredTurn } from './structuredTurn'

export interface NoteDescription { text: string; generated: boolean }
type Result = { items: { id: number; summary: string }[] }
const idle = 15_000
const retry = 5 * 60_000

/** A single queue for the expanded part of the tree. No paths or filenames go to GPT. */
export function watchNoteSummaries(
  paths: string[], owner: (path: string) => string | undefined, ready: () => boolean,
  show: (rows: Map<string, NoteDescription>) => void,
) {
  const allowed = (path: string) => {
    const root = owner(path)
    return root && isNote(path) && !isSealed(path) && !isPrivate(path, root)
  }
  const controller = new AbortController()
  const { signal } = controller
  const pending: NotePreview[] = []
  const descriptions = new Map<string, NoteDescription>()
  let timer: ReturnType<typeof setTimeout>
  let lastInput = Date.now()
  const activity = () => { lastInput = Date.now() }
  const events = ['keydown', 'pointerdown', 'wheel', 'input']
  for (const event of events) window.addEventListener(event, activity, true)

  const display = (rows: NotePreview[]) => {
    for (const row of rows) {
      if (!allowed(row.path)) continue
      const text = (row.summary || row.text).replace(/\s+/gu, ' ').trim().slice(0, 180)
      if (text) descriptions.set(row.path, { text, generated: !!row.summary })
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
      const model = await preferredModel()
      if (signal.aborted) return
      if (!ready() || Date.now() - lastInput < idle) return schedule(idle)
      const batch = pending.slice(0, 4).filter(row => allowed(row.path))
      if (batch.length) {
        const notes = batch.map(({ text }, id) => ({ id, text }))
        const result = await structuredTurn<Result>('notesummaries', JSON.stringify({ language: locale, notes }),
          model, AbortSignal.any([signal, AbortSignal.timeout(90_000)]))
        if (signal.aborted) return
        const updates = batch.flatMap(({ path, version }, id) => {
          const item = result.items.find(entry => entry.id === id)
          const text = item?.summary?.trim().slice(0, 180)
          return text && allowed(path) ? [{ path, version, text }] : []
        })
        if (updates.length) {
          const rows = await knowledge.previews(updates.map(row => row.path), locale, updates)
          if (!signal.aborted) display(rows)
        }
      }
      pending.splice(0, 4)
      schedule(idle)
    } catch {
      // Stay on the local excerpt while signed out, offline or rate limited.
      schedule(retry)
    }
  }
  const load = async () => {
    const notes = paths.filter(allowed)
    for (let i = 0; i < notes.length; i += 64) {
      const rows = await knowledge.previews(notes.slice(i, i + 64), locale)
      if (signal.aborted) return
      display(rows)
      pending.push(...rows.filter(row => !row.summary && row.text.trim()))
    }
    if (!descriptions.size) show(new Map())
    schedule(Math.max(0, idle - (Date.now() - lastInput)))
  }
  timer = setTimeout(() => void load().catch(console.warn), 180)
  return () => {
    controller.abort()
    clearTimeout(timer)
    for (const event of events) window.removeEventListener(event, activity, true)
  }
}
