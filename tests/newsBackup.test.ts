import { afterEach, expect, it, vi } from 'vitest'
import { onRestore } from '../src/io/newsBackup'
import { collectWindow, mergeWindow } from '../src/io/windowBackup'
import { openSettings } from '../src/ui/settings'

const invoke = vi.hoisted(() => vi.fn())
const dialogs = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ Channel: class {}, isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => dialogs)
afterEach(() => { document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click(); vi.clearAllMocks() })

it('backs up to a chosen file, and tells the panels once a restore changed the database', async () => {
  invoke.mockImplementation(async (command: string) => command === 'reader_sync' ? null : command === 'news_backup' ? { zhihu: 6, x: 3, accounts: 2, sources: 116, reading: 0, posts: 18 }
    : command === 'news_restore' ? { zhihu: 1, x: 0, accounts: 0, sources: 0, reading: 3, posts: 0, window: { 'onebox.theme': 'dark', 'onebox:workspace-order:/a': '[]' } } : { supported: false })
  const reload = vi.fn()
  const off = onRestore(reload)
  const apply = vi.fn(async () => {})
  localStorage.removeItem('onebox.theme')
  void openSettings(undefined, apply)
  document.querySelector<HTMLButtonElement>('#settings-data')!.click()
  const [, ...rows] = [...document.querySelectorAll<HTMLElement>('#settings-data-panel .settings-row')]
  const run = (row: number) => rows[row].querySelector('button')!.click()
  const status = (row: number) => rows[row].querySelector('[role=status]')!.textContent

  dialogs.save.mockResolvedValueOnce(null)
  run(0)
  await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('.settings-window')!.inert).toBe(false))
  expect(invoke).not.toHaveBeenCalledWith('news_backup', expect.anything())

  dialogs.save.mockResolvedValueOnce('/tmp/a.onebox-backup')
  run(0)
  await vi.waitFor(() => expect(status(0)).toContain('6 期知乎、3 期 X、2 条账号记录、116 条搜索资料、18 篇订阅文章'))
  expect(invoke).toHaveBeenCalledWith('news_backup', { path: '/tmp/a.onebox-backup', window: expect.any(Object) })
  expect(dialogs.save.mock.calls[1][0].defaultPath).toMatch(/^Onebox-\d{4}-\d\d-\d\d\.onebox-backup$/)
  expect(reload).not.toHaveBeenCalled()

  dialogs.open.mockResolvedValue('/tmp/a.onebox-backup')
  run(1)
  await vi.waitFor(() => expect(status(1)).toContain('已恢复：1 期知乎'))
  expect(reload).toHaveBeenCalledTimes(1)
  // Settings are read when the window loads.
  expect(status(1)).toContain('设置：1 项')
  expect(status(1)).toContain('订阅和已读：3 处更新')
  expect(localStorage.getItem('onebox.theme')).toBe('dark')
  expect(localStorage.getItem('onebox:workspace-order:/a')).toBeNull()
  ;[...rows[1].querySelectorAll('button')].at(-1)!.click()
  await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('.settings-window')!.inert).toBe(false))
  localStorage.removeItem('onebox.theme')

  invoke.mockRejectedValue('备份内容不完整，没有改动任何数据。')
  run(1)
  await vi.waitFor(() => expect(status(1)).toBe('备份内容不完整，没有改动任何数据。'))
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
