import type { AiDocument, AiReference } from '../core/aiDocument'

/** An answer that is being written, kept outside of the window, which may be reloaded or closed at any time. */
export type AiUnfinished = {
  text: string
  references: readonly AiReference[]
  insertion: number
  document?: AiDocument
  /** The document when it was asked, and where in it everything was. */
  doc: unknown
  ranges: { id: number; from: number; to: number; written?: boolean }[]
  started: number
  /** How often it went on by itself. */
  tries: number
}
/** What changes while it is written. `state`: the reader has seen that it failed, or it is complete but not in the document yet. */
export type AiProgress = { at: number; raw: string; thread?: string; turn?: string; state?: 'failed' | 'done' }

const prefix = 'onebox.ai.unfinished:'
const textPrefix = 'onebox.ai.unfinished-text:'
const longest = 7 * 86400000

/** Together these can be large. Without room for them, the answer is still written as before. */
function put(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* It cannot go on after a reload. */ }
}
function read<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') as T ?? undefined } catch { return undefined }
}

export const aiUnfinished = {
  begin(path: string, job: AiUnfinished) {
    aiUnfinished.forget(path)
    put(prefix + path, job)
  },
  note(path: string, progress: AiProgress) {
    try { if (localStorage.getItem(prefix + path) === null) return } catch { return }
    put(textPrefix + path, progress)
  },
  load(path: string): { job: AiUnfinished; progress: AiProgress } | undefined {
    const job = read<AiUnfinished>(prefix + path)
    if (!job) return
    const progress = read<AiProgress>(textPrefix + path) ?? { at: job.started, raw: '' }
    if (typeof job.text === 'string' && Array.isArray(job.references) && Array.isArray(job.ranges) && job.doc && typeof progress.raw === 'string'
      && Date.now() - progress.at < longest) return { job, progress }
    aiUnfinished.forget(path)
  },
  forget(path: string) {
    try { localStorage.removeItem(prefix + path); localStorage.removeItem(textPrefix + path) } catch { /* Nothing was kept. */ }
  },
}
