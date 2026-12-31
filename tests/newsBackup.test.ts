import { afterEach, expect, it, vi } from 'vitest'
import { onRestore } from '../src/io/newsBackup'
import { collectWindow, mergeWindow } from '../src/io/windowBackup'
import { openSettings } from '../src/ui/settings'

const invoke = vi.hoisted(() => vi.fn())
const dialogs = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ Channel: class {}, isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => dialogs)
afterEach(() => { document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click(); vi.clearAllMocks() })

it('backs up by itself, and restores one of the backups or a file', async () => {
  const at = new Date(2026, 11, 30, 9, 30).getTime()
  invoke.mockImplementation(async (command: string) => command === 'reader_sync' ? null
    : command === 'local_backups' ? [{ day: '2026-12-31', path: '/b/Onebox-2026-12-31.onebox-backup', at: at + 86400000 }, { day: '2026-12-30', path: '/b/Onebox-2026-12-30.onebox-backup', at }]
    : command === 'news_restore' ? { zhihu: 1, x: 0, accounts: 0, sources: 0, reading: 3, posts: 0, window: { 'onebox.theme': 'dark', 'onebox:workspace-order:/a': '[]' } } : { supported: false })
  const reload = vi.fn()
  const off = onRestore(reload)
  const apply = vi.fn(async () => {})
  localStorage.removeItem('onebox.theme')
  void openSettings(undefined, apply)
  document.querySelector<HTMLButtonElement>('#settings-data')!.click()
  const row = document.querySelector<HTMLElement>('#settings-data-panel .settings-row')!
  const select = row.querySelector('select')!
  await vi.waitFor(() => expect(row.textContent).toMatch(/本机：上次备份 12月31日/))
  // What the window keeps goes along. There is nothing to press for a backup.
  expect(invoke).toHaveBeenCalledWith('reader_sync', { window: expect.any(Object) })
  expect([...row.querySelectorAll('button')].filter(button => !button.hidden).map(button => button.textContent)).toEqual(['选择文件夹…'])
  expect([...select.options].map(option => option.textContent)).toEqual(['从备份恢复…', expect.stringContaining('12月31日'), expect.stringContaining('12月30日'), '从文件选择…'])
  const pick = (value: string) => { select.value = value; select.dispatchEvent(new Event('change')) }

  dialogs.open.mockResolvedValueOnce(null)
  pick('file')
  await vi.waitFor(() => expect(dialogs.open).toHaveBeenCalledOnce())
  expect(invoke).not.toHaveBeenCalledWith('news_restore', expect.anything())

  // It says what it does before it does it.
  const press = (label: string) => [...row.querySelectorAll('button')].find(button => button.textContent === label)!.click()
  pick('/b/Onebox-2026-12-30.onebox-backup')
  expect(row.textContent).toMatch(/要恢复 12月30日.* 的备份吗？只补回这里缺少的内容/)
  press('取消')
  expect(row.textContent).not.toContain('要恢复')
  pick('/b/Onebox-2026-12-30.onebox-backup')
  expect(invoke).not.toHaveBeenCalledWith('news_restore', expect.anything())
  press('恢复')
  await vi.waitFor(() => expect(row.textContent).toContain('已恢复：1 期知乎'))
  expect(invoke).toHaveBeenCalledWith('news_restore', { path: '/b/Onebox-2026-12-30.onebox-backup' })
  expect(select.value).toBe('')
  expect(reload).toHaveBeenCalledTimes(1)
  // Settings are read when the window loads.
  expect(row.textContent).toContain('设置：1 项')
  expect(row.textContent).toContain('订阅和已读：3 处更新')
  expect(localStorage.getItem('onebox.theme')).toBe('dark')
  expect(localStorage.getItem('onebox:workspace-order:/a')).toBeNull()
  ;[...row.querySelectorAll('button')].at(-1)!.click()
  await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('.settings-window')!.inert).toBe(false))
  localStorage.removeItem('onebox.theme')

  invoke.mockRejectedValue('备份内容不完整，没有改动任何数据。')
  pick('/b/Onebox-2026-12-31.onebox-backup')
  press('恢复')
  await vi.waitFor(() => expect(row.textContent).toContain('备份内容不完整，没有改动任何数据。'))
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
