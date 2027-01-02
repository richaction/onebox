import { isPrivate, privacyRules } from '../core/aiPrivacy'
import { isNote, isSealed } from '../core/sealedNote'
import { locale } from '../i18n'
import { ai } from './ai'
import { automaticAi, type AiSession } from './aiSession'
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
    session?: AiSession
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
  const enabled = () => !signal.aborted && (options.session?.automatic() ?? automaticAi())
  const pending: NotePreview[] = []
  const deferred = new Set<string>()
  const nextDay = () => new Date(Date.now()).setHours(24, 0, 0, 0)
  let midnight = nextDay()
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

  const accept = (requested: string[], rows: NotePreview[]) => {
    const found = new Map(rows.map(row => [row.path, row]))
    const rules = privacyRules()
    for (const path of requested) {
      const row = found.get(path)
      const text = row && (row.summary || row.text).replace(/\s+/gu, ' ').trim().slice(0, 180)
      const previous = descriptions.get(path)
      deferred.delete(path)
      if (!row || !text || !allowed(path, rules)) descriptions.delete(path)
      else {
        if (row.refresh === 'deferred') deferred.add(path)
        else if ((!row.summary || row.refresh === 'due') && row.text.trim()) pending.push(row)
        if (row.refresh) descriptions.set(path, { text, generated: true, stale: true })
        else if (!row.summary && previous?.generated) descriptions.set(path, { ...previous, stale: true })
        else descriptions.set(path, { text, generated: !!row.summary })
      }
    }
    show(new Map(descriptions))
  }
  const schedule = (delay: number) => {
    if (!enabled() || (!pending.length && !deferred.size)) return
    const wait = pending.length ? delay : Math.max(delay, midnight - Date.now())
    timer = setTimeout(() => void generate(), wait)
  }
  const generate = async () => {
    if (!enabled()) return
    const remaining = idle - (Date.now() - lastInput)
    if (remaining > 0) return schedule(remaining)
    if (!ready()) return schedule(idle)
    try {
      // Recheck changed notes locally at midnight. A seven-day wait can span
      // several checks without any account, model or generation requests.
      if (deferred.size && Date.now() >= midnight) {
        await load([...deferred])
        midnight = nextDay()
        if (signal.aborted || !pending.length) return schedule(idle)
      }
      if (!await (options.session ? options.session.check() : ai.account())) return schedule(retry)
      if (!enabled()) return
      const model = await preferredModel('notesummaries')
      if (!enabled()) return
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
        if (!enabled()) return
        const updates = batch.flatMap(({ path, version }, id) => {
          const item = result.items.find(entry => entry.id === id)
          const text = Array.from(item?.summary?.trim() ?? '').slice(0, locale === 'zh-CN' ? 50 : 180).join('')
          return text && allowed(path) ? [{ path, version, text }] : []
        })
        if (updates.length) {
          const requested = updates.map(row => row.path)
          const rows = await knowledge.previews(requested, locale, updates)
          if (signal.aborted) return
          accept(requested, rows)
        }
        if (updates.length < batch.length) {
          pending.push(...batch.filter(row => allowed(row.path) && !updates.some(update => update.path === row.path)))
          delay = retry
        }
      }
      pending.splice(0, count)
      schedule(delay)
    } catch (error) {
      if (!signal.aborted) options.session?.report(error)
      // Stay on the local excerpt while signed out, offline or rate limited.
      schedule(retry)
    } finally {
      finish()
    }
  }
  const load = async (requestedPaths: string[]) => {
    const rules = privacyRules()
    const notes = requestedPaths.filter(path => allowed(path, rules))
    for (let i = 0; i < notes.length; i += 64) {
      const requested = notes.slice(i, i + 64)
      const rows = await knowledge.previews(requested, locale)
      if (signal.aborted) return
      accept(requested, rows)
    }
  }
  void load(paths).then(() => schedule(Math.max(0, idle - (Date.now() - lastInput)))).catch(console.warn)
  return () => {
    controller.abort()
    finish()
    clearTimeout(timer)
    for (const event of events) window.removeEventListener(event, activity, true)
  }
}
