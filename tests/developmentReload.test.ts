import { afterEach, expect, it, vi } from 'vitest'
import { guardDevelopmentReload } from '../src/core/developmentReload'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.replaceChildren()
})

it('waits for session persistence before allowing Vite to replace the page', async () => {
  let finish!: () => void
  const saved = new Promise<void>(resolve => { finish = resolve })
  const reload = vi.fn()
  const pending = guardDevelopmentReload(() => saved, false).then(reload)
  await Promise.resolve()
  expect(reload).not.toHaveBeenCalled()
  finish()
  await pending
  expect(reload).toHaveBeenCalledOnce()
  expect(document.body.childElementCount).toBe(0)
})

it('keeps the document in place on a save error and retries on demand', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const editor = document.body.appendChild(document.createElement('textarea'))
  editor.value = 'draft'
  const save = vi.fn().mockRejectedValueOnce(new Error('conflict')).mockResolvedValueOnce(undefined)
  const reload = vi.fn()
  const pending = guardDevelopmentReload(save, false).then(reload)
  await Promise.resolve()
  expect(reload).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('暂停刷新')
  expect(editor.value).toBe('draft')
  document.querySelector('button')!.click()
  await pending
  expect(save).toHaveBeenCalledTimes(2)
  expect(reload).toHaveBeenCalledOnce()
  expect(document.body.children).toHaveLength(1)
})

it('waits for the local entry module to recover before saving changes made offline', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('fallback HTML', { headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValueOnce(new Response('', { headers: { 'Content-Type': 'text/javascript' } })))
  const save = vi.fn().mockResolvedValue(undefined)
  const pending = guardDevelopmentReload(save, true)
  await vi.advanceTimersByTimeAsync(3000)
  expect(document.body.textContent).toContain('等待重连')
  expect(save).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(4000)
  await pending
  expect(save).toHaveBeenCalledOnce()
  expect(document.body.childElementCount).toBe(0)
})
