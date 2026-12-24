import type { Project } from '../core/research'
import { recentSearches, saveSearches, type RecentSearch } from './siteSearch'

// What this window keeps outside the databases. Left out on purpose: folders, file positions and the
// state of update checks, which belong to one computer. Sign-in information is never in here.
const settings = ['onebox.language', 'onebox.theme', 'onebox.wechat.theme', 'onebox.search.translation', 'onebox.sourceSearch.sites',
  'onebox.ai.model', 'onebox.ai.fast', 'onebox.daily-news.tab', 'onebox:gallery-size', 'onebox:context-menu-format', 'onebox:selection-toolbar-format',
  'onebox:document-width', 'onebox:ai-sidebar-width', 'onebox:browser-width', 'onebox:workspace-width', 'onebox:research-note-share']
const effort = 'onebox.ai.effort.'
const reports = 'onebox.research.v1.'
const recent = 'onebox.sourceSearch.recent'
const senses = 'onebox.source-senses'
const places = 'onebox.daily-news.places.'
const readUntil = ['onebox.daily-news.v3.read', 'onebox.x-brief.read']

const isSetting = (key: string) => settings.includes(key) || key.startsWith(effort)
const included = (key: string) => isSetting(key) || key.startsWith(reports) || key === recent || key === senses || key.startsWith(places) || readUntil.includes(key)

export type WindowBackup = Record<string, string>
export type WindowCount = { reports: number; settings: number }

export function collectWindow(): WindowBackup {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter(included).sort()
  return Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)!]))
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function parse(text: string | null | undefined): unknown {
  try { return JSON.parse(text ?? '') } catch { return undefined }
}

const lists = ['paragraphs', 'gaps', 'sources', 'groups', 'missed'] as const
function projects(text: string | null): Project[] {
  const rows = parse(text)
  return (Array.isArray(rows) ? rows : []).filter((row): row is Project => typeof row?.id === 'string' && Array.isArray(row.versions) && row.versions.length > 0
    && row.versions.every((report: unknown) => isObject(report) && typeof report.question === 'string' && Number.isFinite(report.created)
      && lists.every(name => Array.isArray(report[name]))))
}
const latest = (project: Project) => project.versions.at(-1)!.created

/** Adds what is missing here. What the reader has on this computer stays as it is. */
export function mergeWindow(backup: unknown): WindowCount {
  const count = { reports: 0, settings: 0 }
  if (!isObject(backup)) return count
  for (const [key, value] of Object.entries(backup)) {
    if (typeof value !== 'string' || !included(key)) continue
    const own = localStorage.getItem(key)
    if (isSetting(key)) {
      if (own !== null) continue
      localStorage.setItem(key, value)
      count.settings++
    } else if (key.startsWith(reports)) {
      const kept = new Map(projects(own).map(project => [project.id, project]))
      let added = 0
      for (const project of projects(value)) {
        const known = kept.get(project.id)
        if (known && latest(known) >= latest(project)) continue
        kept.set(project.id, project)
        added++
      }
      if (added) localStorage.setItem(key, JSON.stringify([...kept.values()].sort((a, b) => latest(b) - latest(a))))
      count.reports += added
    } else if (key === recent) {
      const id = ({ query, sites, official }: RecentSearch) => JSON.stringify([query, [...sites].sort(), !!official])
      const mine = recentSearches()
      const known = new Set(mine.map(id))
      saveSearches([...mine, ...recentSearches(value).filter(entry => !known.has(id(entry))).map(entry => ({ ...entry, resume: undefined }))])
    } else if (readUntil.includes(key)) {
      if (Number(value) > (Number(own) || 0)) localStorage.setItem(key, value)
    } else {
      const theirs = parse(value)
      if (!isObject(theirs)) continue
      const mine = parse(own)
      const merged = isObject(mine) ? { ...theirs, ...mine } : theirs
      if (key.startsWith(places)) {
        if (!isObject(theirs.briefs)) continue
        merged.briefs = { ...theirs.briefs, ...isObject(mine) && isObject(mine.briefs) && mine.briefs }
      }
      localStorage.setItem(key, JSON.stringify(merged))
    }
  }
  return count
}
