import { afterEach, expect, it, vi } from 'vitest'
import { onRestore } from '../src/io/newsBackup'
import { readerSync } from '../src/io/readerSync'
import { openSettings } from '../src/ui/settings'

const invoke = vi.hoisted(() => vi.fn())
const dialogs = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ Channel: class {}, isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => dialogs)
afterEach(async () => {
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click()
  invoke.mockReset().mockResolvedValue(null)
  await readerSync.choose(null)
  vi.clearAllMocks()
})

it('asks once at a time, and says when another computer changed something', async () => {
  const heard = vi.fn()
  const off = onRestore(heard)
  const answer = Promise.withResolvers<unknown>()
  invoke.mockReturnValueOnce(answer.promise)
  const both = [readerSync.now(), readerSync.now()]
  answer.resolve({ folder: '/drive/Onebox Sync', changed: true, others: [] })
  await Promise.all(both)
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(heard).toHaveBeenCalledTimes(1)
  // A failure is no change, and keeps what is known.
  invoke.mockRejectedValueOnce('找不到同步文件夹')
  await readerSync.now()
  expect(heard).toHaveBeenCalledTimes(1)
  expect(readerSync.state()).toMatchObject({ last: { folder: '/drive/Onebox Sync' }, error: '找不到同步文件夹' })
  off()
})

it('is set up in the settings with a folder, and stopped there', async () => {
  let folder: string | null = null
  let paused = false
  localStorage.removeItem('onebox.theme')
  invoke.mockImplementation(async (command: string, args?: { folder?: string | null }) => {
    if (command === 'local_backups') return []
    if (command === 'reader_sync_folder') { paused = !args!.folder; if (args!.folder) folder = args!.folder.replace(/\/Onebox Sync$/, '') + '/Onebox Sync' }
    return command.startsWith('reader_sync') && folder ? { folder, paused, changed: false, others: [{ name: '公司的电脑', at: new Date(2026, 11, 28, 9, 30).getTime() }],
      ...(command === 'reader_sync_folder' && { windows: [{ 'onebox.theme': 'dark' }] }) } : null
  })
  void openSettings()
  document.querySelector<HTMLButtonElement>('#settings-data')!.click()
  const row = document.querySelector<HTMLElement>('#settings-data-panel .settings-row')!
  const button = (label: string) => [...row.querySelectorAll('button')].find(button => button.textContent === label && !button.hidden)
  await vi.waitFor(() => expect(button('选择文件夹…')).toBeTruthy())
  expect(button('停止同步')).toBeUndefined()
  dialogs.open.mockResolvedValueOnce(null)
  button('选择文件夹…')!.click()
  dialogs.open.mockResolvedValueOnce('/drive')
  button('选择文件夹…')!.click()
  await vi.waitFor(() => expect(row.textContent).toContain('正在通过 /drive/Onebox Sync 同步。'))
  expect(row.textContent).toContain('公司的电脑')
  // New to the folder, this computer also takes the settings it has none of its own for.
  await vi.waitFor(() => expect(row.textContent).toContain('设置：1 项'))
  expect(localStorage.getItem('onebox.theme')).toBe('dark')
  localStorage.removeItem('onebox.theme')
  expect(button('停止同步')!.classList.contains('settings-danger')).toBe(true)
  const sure = () => document.querySelector<HTMLDialogElement>('dialog.settings-confirm')!
  const answer = (label: string) => [...sure().querySelectorAll('button')].find(button => button.textContent === label)!.click()
  button('停止同步')!.click()
  answer('取消')
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(paused).toBe(false)
  expect(sure()).toBeNull()
  button('停止同步')!.click()
  answer('停止同步')
  // The folder is remembered to go on with.
  await vi.waitFor(() => expect(button('恢复同步')).toBeTruthy())
  expect(row.textContent).toContain('已停止同步（/drive/Onebox Sync）')
  button('恢复同步')!.click()
  await vi.waitFor(() => expect(button('停止同步')).toBeTruthy())
  expect(invoke).toHaveBeenCalledWith('reader_sync_folder', { folder: '/drive/Onebox Sync', window: expect.any(Object) })
  expect(invoke).toHaveBeenCalledWith('reader_sync_folder', { folder: null, window: expect.any(Object) })
})
