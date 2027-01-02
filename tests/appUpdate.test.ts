import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAppUpdate, updateSource } from '../src/io/appUpdate'
import { updateRow } from '../src/ui/updateRow'

const found = { version: '0.1.8', notes: '新功能', notes_en: 'News' }
let end: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(updateSource, 'enabled').mockReturnValue(true)
  vi.spyOn(updateSource, 'status').mockResolvedValue({ version: '0.1.7', supported: true })
})
afterEach(() => { end?.(); end = undefined; vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); document.body.replaceChildren() })

const begin = async () => {
  const update = createAppUpdate()
  end = update.start()
  await vi.advanceTimersByTimeAsync(0)
  return update
}

it('looks once a day by itself, keeps quiet when that fails, and not at all when it is switched off', async () => {
  const find = vi.spyOn(updateSource, 'find').mockRejectedValueOnce('offline').mockResolvedValue(null)
  const update = await begin()
  expect(find).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(21000)
  expect(find).toHaveBeenCalledTimes(1)
  expect([update.state().step, update.state().problem]).toEqual(['idle', undefined])
  // What failed is tried again within the hour, what was answered a day later.
  await vi.advanceTimersByTimeAsync(3600000)
  expect(find).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(20 * 3600000)
  expect(find).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(5 * 3600000)
  expect(find).toHaveBeenCalledTimes(3)
  update.setAutomatic(false)
  await vi.advanceTimersByTimeAsync(50 * 3600000)
  expect(find).toHaveBeenCalledTimes(3)
})

it('loads only when asked, saves before it starts anew, and waits while something is going on', async () => {
  vi.spyOn(updateSource, 'find').mockResolvedValue(found)
  const load = vi.spyOn(updateSource, 'load').mockImplementation(async progress => { progress({ received: 5, total: 10 }); return '0.1.8' })
  const order: string[] = []
  const install = vi.spyOn(updateSource, 'install').mockImplementation(async () => { order.push('install') })
  const update = await begin()
  const leave = vi.fn(async () => { order.push('save') }).mockRejectedValueOnce(new Error('AI 正在写'))
  const { row } = updateRow(update, leave)
  const [page, action] = row.querySelectorAll('button')
  const detail = row.querySelector('p')!
  expect(action.textContent).toBe('检查更新')
  action.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(detail.textContent).toBe('有新版本 0.1.8。')
  expect(row.querySelector('.settings-update-notes')!.textContent).toBe('新功能')
  expect(load).not.toHaveBeenCalled()
  expect(action.textContent).toBe('更新并重启')
  action.click()
  await vi.advanceTimersByTimeAsync(0)
  // The loaded version waits, and is not loaded again.
  expect(detail.textContent).toContain('AI 正在写')
  expect(install).not.toHaveBeenCalled()
  expect(action.textContent).toBe('重启完成更新')
  action.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(load).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['save', 'install'])
  expect(page.hidden).toBe(true)
})

it('says what went wrong, and leads to the download when the update cannot be put in place', async () => {
  vi.spyOn(updateSource, 'find').mockResolvedValue(found)
  vi.spyOn(updateSource, 'load').mockRejectedValueOnce('signature').mockResolvedValue('0.1.8')
  vi.spyOn(updateSource, 'install').mockRejectedValue('install: no')
  const update = await begin()
  const { row } = updateRow(update, async () => {})
  const [page, action] = row.querySelectorAll('button')
  const detail = row.querySelector('p')!
  await update.check()
  action.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(detail.textContent).toContain('没有通过签名校验')
  action.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(detail.textContent).toContain('没能装上更新')
  expect(page.hidden).toBe(false)
  expect(update.state().step).toBe('ready')
})

it('leaves a copy alone that cannot replace itself', async () => {
  vi.mocked(updateSource.status).mockResolvedValue({ version: '0.1.7', supported: false })
  const find = vi.spyOn(updateSource, 'find').mockResolvedValue(found)
  const update = await begin()
  await vi.advanceTimersByTimeAsync(48 * 3600000)
  const { row } = updateRow(update)
  const [page, action] = row.querySelectorAll('button')
  expect(find).not.toHaveBeenCalled()
  expect([page.hidden, action.hidden]).toEqual([false, true])
  expect(row.textContent).toContain('不会自动更新')
})
