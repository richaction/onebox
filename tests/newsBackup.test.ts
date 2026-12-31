import { afterEach, expect, it, vi } from 'vitest'
import { newsBackup, onRestore } from '../src/io/newsBackup'
import { collectWindow, mergeWindow } from '../src/io/windowBackup'
import { openSettings } from '../src/ui/settings'

const invoke = vi.hoisted(() => vi.fn())
const dialogs = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ Channel: class {}, isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => dialogs)
afterEach(() => { document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click(); vi.clearAllMocks() })

it('backs up by itself, without anything to press for it', async () => {
  const at = new Date(2026, 11, 31, 9, 30).getTime()
  invoke.mockImplementation(async (command: string) => command === 'reader_sync' ? null
    : command === 'local_backups' ? [{ day: '2026-12-31', path: '/b/Onebox-2026-12-31.onebox-backup', at }] : { supported: false })
  void openSettings()
  document.querySelector<HTMLButtonElement>('#settings-data')!.click()
  const row = document.querySelector<HTMLElement>('#settings-data-panel .settings-row')!
  await vi.waitFor(() => expect(row.textContent).toMatch(/本机：上次备份 12月31日/))
  // What the window keeps goes along.
  expect(invoke).toHaveBeenCalledWith('reader_sync', { window: expect.any(Object) })
  expect([...row.querySelectorAll('button, select')].filter(control => !(control as HTMLElement).hidden).map(control => control.textContent)).toEqual(['选择文件夹…'])
})

it('tells the panels once a restore changed the database, and merges what the window keeps', async () => {
  const reload = vi.fn()
  const off = onRestore(reload)
  localStorage.removeItem('onebox.theme')
  invoke.mockResolvedValueOnce({ zhihu: 1, reading: 3, window: { 'onebox.theme': 'dark', 'onebox:workspace-order:/a': '[]' } })
  expect(await newsBackup.restore('/b/a.onebox-backup')).toMatchObject({ zhihu: 1, reading: 3, settings: 1 })
  expect([localStorage.getItem('onebox.theme'), localStorage.getItem('onebox:workspace-order:/a')]).toEqual(['dark', null])
  localStorage.removeItem('onebox.theme')
  invoke.mockRejectedValueOnce('备份内容不完整，没有改动任何数据。')
  await expect(newsBackup.restore('/b/a.onebox-backup')).rejects.toBe('备份内容不完整，没有改动任何数据。')
  expect(reload).toHaveBeenCalledTimes(1)
  off()
})

it('carries reports, reading marks and settings over, and keeps what this computer already has', () => {
  const before = { ...localStorage }
  const report = (question: string, created: number) => ({ question, created, paragraphs: [], gaps: [], sources: [], groups: [], missed: [], duplicates: 0, web: false })
  const fill = (values: Record<string, unknown>) => {
    localStorage.clear()
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const own = 'onebox.research.v1.reader@example.org'
  const places = 'onebox.daily-news.places.zhihu'
  try {
    fill({ 'onebox.theme': 'dark', 'onebox.ai.effort.m': 'high', 'onebox:document-width': '900', 'onebox.daily-news.v3.read': '50', 'onebox.x-brief.read': '10',
      [own]: [{ id: 'a', versions: [report('甲', 1), report('甲', 5)] }, { id: 'b', versions: [report('乙', 2)] }, { id: 'bad', versions: [{}] }],
      [places]: { last: 1, briefs: { 1: { story: 'x' }, 2: { story: 'y' } } }, 'onebox.source-senses': { nsh: { label: '终端', query: 'nsh' } },
      'onebox.sourceSearch.recent': [{ sites: ['x'], query: 'nsh', resume: true }, { sites: ['zhihu'], query: '编辑器' }],
      // These belong to one computer.
      'onebox:workspace-order:/Users/a': '[]', 'onebox.plugins.lastCheckDay': 'today', 'onebox:dev-position': '{}', 'something.else': '1' })
    const backup = collectWindow()
    const all = Object.keys(backup)
    expect(all).toHaveLength(9)
    expect(all.join()).not.toMatch(/workspace-order|lastCheckDay|dev-position|something/)
    // An empty computer.
    localStorage.clear()
    expect(mergeWindow(backup)).toEqual({ reports: 2, settings: 3 })
    expect(JSON.parse(localStorage.getItem(own)!).map((row: { id: string }) => row.id)).toEqual(['a', 'b'])
    expect(JSON.parse(localStorage.getItem('onebox.sourceSearch.recent')!)).toEqual([{ sites: ['x'], query: 'nsh' }, { sites: ['zhihu'], query: '编辑器' }])
    expect(mergeWindow(backup)).toEqual({ reports: 0, settings: 0 })
    // One in use.
    fill({ 'onebox.theme': 'light', 'onebox.daily-news.v3.read': '80', 'onebox.x-brief.read': '5', [own]: [{ id: 'a', versions: [report('甲', 9)] }],
      [places]: { last: 3, briefs: { 2: { story: 'mine' } } }, 'onebox.sourceSearch.recent': [{ sites: ['x'], query: 'nsh' }] })
    expect(mergeWindow(backup)).toEqual({ reports: 1, settings: 2 })
    expect(localStorage.getItem('onebox.theme')).toBe('light')
    expect([localStorage.getItem('onebox.daily-news.v3.read'), localStorage.getItem('onebox.x-brief.read')]).toEqual(['80', '10'])
    expect(JSON.parse(localStorage.getItem(own)!).map((row: { versions: { created: number }[] }) => row.versions.at(-1)!.created)).toEqual([9, 2])
    expect(JSON.parse(localStorage.getItem(places)!)).toEqual({ last: 3, briefs: { 1: { story: 'x' }, 2: { story: 'mine' } } })
    expect(JSON.parse(localStorage.getItem('onebox.sourceSearch.recent')!)).toHaveLength(2)
    // Older backups have no such part, and a damaged one changes nothing.
    for (const other of [undefined, null, [], { [own]: '{', [places]: '7', 'onebox.theme': 3 }]) expect(mergeWindow(other)).toEqual({ reports: 0, settings: 0 })
  } finally { fill(before) }
})
