import { invoke } from './invoke'
import type { NoteQuery } from '../core/noteSearch'

export interface NoteHit {
  id: number
  heading: string
  /** Which of the headings with this same title it is, counted from zero. */
  nth: number
  trail: string
  text: string
}

export interface FoundNote {
  path: string
  root: string
  name: string
  modified: number
  matches: number
  hits: NoteHit[]
}

export interface FoundPassage { path: string; root: string; name: string; modified: number; hit: NoteHit }

export const knowledge = {
  previews: (paths: string[], locale: string, updates: Pick<NotePreview, 'path' | 'version' | 'text'>[] = []) =>
    invoke<NotePreview[]>('knowledge_previews', { paths, locale, updates }),
  /** Reads what changed on disk since the last time; resolves to whether the index changed. */
  scan: () => invoke<boolean>('knowledge_scan'),
  search: (query: NoteQuery & { folder?: string }) => invoke<FoundNote[]>('knowledge_search', { query }),
  /** The passages closest to any of the terms, for a question instead of a lookup. */
  passages: (query: NoteQuery & { folder?: string }) => invoke<FoundPassage[]>('knowledge_passages', { query }),
}

export interface NotePreview {
  path: string
  version: string
  text: string
  summary: string | null
  refresh?: 'due' | 'tomorrow'
}
