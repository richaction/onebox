import { afterEach, expect, it, vi } from 'vitest'
import { onRestore } from '../src/io/newsBackup'
import { openSettings } from '../src/ui/settings'

const invoke = vi.hoisted(() => vi.fn())
const dialogs = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ Channel: class {}, isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => dialogs)
afterEach(() => { document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click(); vi.clearAllMocks() })

it('backs up to a chosen file, and tells the panels once a restore changed the database', async () => {
  invoke.mockImplementation(async (command: string) => command === 'news_backup' ? { zhihu: 6, x: 3, accounts: 2 }
    : command === 'news_restore' ? { zhihu: 1, x: 0, accounts: 0 } : { supported: false })
  const reload = vi.fn()
  const off = onRestore(reload)
  void openSettings()
  document.querySelector<HTMLButtonElement>('#settings-data')!.click()
  const rows = [...document.querySelectorAll<HTMLElement>('#settings-data-panel .settings-row')]
  const run = (row: number) => rows[row].querySelector('button')!.click()
  const status = (row: number) => rows[row].querySelector('[role=status]')!.textContent

  dialogs.save.mockResolvedValueOnce(null)
  run(0)
  await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('.settings-window')!.inert).toBe(false))
  expect(invoke).not.toHaveBeenCalledWith('news_backup', expect.anything())

  dialogs.save.mockResolvedValueOnce('/tmp/a.onebox-backup')
  run(0)
  await vi.waitFor(() => expect(status(0)).toContain('6 期知乎、3 期 X、2 条账号记录'))
  expect(invoke).toHaveBeenCalledWith('news_backup', { path: '/tmp/a.onebox-backup' })
  expect(dialogs.save.mock.calls[1][0].defaultPath).toMatch(/^Onebox-\d{4}-\d\d-\d\d\.onebox-backup$/)
  expect(reload).not.toHaveBeenCalled()

  dialogs.open.mockResolvedValue('/tmp/a.onebox-backup')
  run(1)
  await vi.waitFor(() => expect(status(1)).toContain('已恢复：1 期知乎'))
  expect(reload).toHaveBeenCalledTimes(1)

  invoke.mockRejectedValue('备份内容不完整，没有改动任何数据。')
  run(1)
  await vi.waitFor(() => expect(status(1)).toBe('备份内容不完整，没有改动任何数据。'))
  expect(reload).toHaveBeenCalledTimes(1)
  off()
})
