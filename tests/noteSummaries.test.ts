import { afterEach, expect, it, vi } from 'vitest'
import { ai } from '../src/io/ai'
import { automaticAi, setAutomaticAi } from '../src/io/aiSession'
import { openSettings } from '../src/ui/settings'
import { afterUiEvent } from './uiEvents'
import { knowledge, type NotePreview } from '../src/io/knowledge'
import { watchNoteSummaries, type NoteDescription } from '../src/io/noteSummaries'
import * as turns from '../src/io/structuredTurn'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('prefers a lightweight model for summaries without changing the normal model selection', async () => {
  const normal = { model: 'usual', isDefault: true }
  const mini = { model: 'example-mini' }
  const nano = { model: 'other', displayName: 'Example Nano' }
  const models = vi.spyOn(ai, 'models').mockResolvedValue([normal, mini])
  expect(await turns.preferredModel('notesummaries')).toEqual(mini)
  expect(await turns.preferredModel()).toEqual(normal)
  models.mockResolvedValue([normal, nano])
  expect(await turns.preferredModel('notesummaries')).toEqual(nano)
  models.mockResolvedValue([normal])
  expect(await turns.preferredModel('notesummaries')).toEqual(normal)
})

it('rechecks deferred edits locally without calling AI until due and idle', async () => {
  vi.useFakeTimers()
  const path = '/n/edited.md'
  const other = '/n/same.md'
  const row = { path, version: '2', text: '', summary: 'Previous' }
  const previews = vi.spyOn(knowledge, 'previews')
    .mockResolvedValueOnce([{ ...row, refresh: 'deferred' }, { ...row, path: other }])
    .mockResolvedValueOnce([{ ...row, refresh: 'deferred' }])
    .mockResolvedValueOnce([{ ...row, refresh: 'due', text: 'Updated text' }])
    .mockResolvedValueOnce([{ ...row, summary: 'Fresh' }])
  const account = vi.spyOn(ai, 'account').mockResolvedValue({ email: 'test', plan: 'test' })
  const select = vi.spyOn(turns, 'preferredModel').mockResolvedValue({ model: 'test' })
  const generate = vi.spyOn(turns, 'structuredTurn').mockResolvedValue({ items: [{ id: 0, summary: 'Fresh' }] })
  const updating = vi.fn()
  let rows = new Map<string, NoteDescription>()
  const tomorrow = new Date(Date.now()).setHours(24, 0, 0, 0)
  const stop = watchNoteSummaries([path, other], () => '/n', () => true, value => { rows = value }, { updating })
  try {
    await vi.advanceTimersByTimeAsync(tomorrow - Date.now() - 1)
    expect(rows.get(path)).toEqual({ text: 'Previous', generated: true, stale: true })
    expect(updating).not.toHaveBeenCalled()
    expect(previews).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(previews.mock.calls[1][0]).toEqual([path])
    expect(account).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    const following = new Date(Date.now()).setHours(24, 0, 0, 0)
    await vi.advanceTimersByTimeAsync(following - Date.now() - 1)
    window.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(14_999)
    expect(generate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(previews.mock.calls[2][0]).toEqual([path])
    expect(select).toHaveBeenCalledWith('notesummaries')
    expect(JSON.parse(generate.mock.calls[0][1]).notes).toEqual([{ id: 0, text: 'Updated text' }])
    expect(rows.get(path)).toEqual({ text: 'Fresh', generated: true })
    expect(rows.get(other)?.text).toBe('Previous')
    await vi.advanceTimersByTimeAsync(86_400_000)
    expect(previews).toHaveBeenCalledTimes(4)
  } finally { stop() }
})

it('retains the last summary and later rows during paged refreshes', async () => {
  const paths = Array.from({ length: 65 }, (_, index) => '/notes/' + index + '.md')
  const last = Promise.withResolvers<NotePreview[]>()
  vi.spyOn(knowledge, 'previews')
    .mockResolvedValueOnce([{ path: paths[0], version: '2', text: 'New body', summary: null }])
    .mockReturnValueOnce(last.promise)
  const previous = new Map(paths.map(path => [path, { text: 'Saved ' + path, generated: true }]))
  const show = vi.fn()
  const stop = watchNoteSummaries(paths, () => '/notes', () => true, show, { previous })
  try {
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1))
    const first = show.mock.calls[0][0]
    expect(first.get(paths[0])).toEqual({ ...previous.get(paths[0]), stale: true })
    expect(first.has(paths[1])).toBe(false)
    expect(first.get(paths[64])).toEqual(previous.get(paths[64]))
    last.resolve([{ path: paths[64], version: '2', text: '', summary: 'Fresh' }])
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2))
    expect(show.mock.calls[1][0].get(paths[64]).text).toBe('Fresh')
  } finally { stop() }
})

it('requeues an edit made during generation and clears the busy state between turns', async () => {
  vi.useFakeTimers()
  const path = '/n/a.md'
  const updating = vi.fn()
  vi.spyOn(knowledge, 'previews')
    .mockResolvedValueOnce([{ path, version: '1', text: 'Before', summary: null }])
    .mockResolvedValueOnce([{ path, version: '2', text: 'After', summary: null }])
    .mockResolvedValueOnce([{ path, version: '2', text: '', summary: 'New description' }])
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'test', plan: 'test' })
  vi.spyOn(turns, 'preferredModel').mockResolvedValue({ model: 'test' })
  const generate = vi.spyOn(turns, 'structuredTurn').mockResolvedValue({ items: [{ id: 0, summary: 'New description' }] })
  const show = vi.fn()
  const stop = watchNoteSummaries([path], () => '/n', () => true, show, { updating })
  try {
    await vi.advanceTimersByTimeAsync(14_999)
    expect(updating).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(updating.mock.calls).toEqual([[new Set([path])], [new Set()]])
    expect(show.mock.calls[1][0].get(path).text).toBe('After')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(JSON.parse(generate.mock.calls[1][1]).notes).toEqual([{ id: 0, text: 'After' }])
    expect(show.mock.calls[2][0].get(path).text).toBe('New description')
  } finally { stop() }
})

it('uses cached descriptions, waits for idle time and sends only uncached eligible excerpts', async () => {
  vi.useFakeTimers()
  const previews = vi.spyOn(knowledge, 'previews').mockImplementation(async (paths, _locale, updates) => paths.map(path => ({
    path, version: '1', text: 'Local text',
    summary: path.endsWith('/cached.md') ? 'Saved description' : updates?.find(row => row.path === path)?.text ?? null,
  })))
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'test', plan: 'test' })
  vi.spyOn(turns, 'preferredModel').mockResolvedValue({ model: 'test' })
  const generate = vi.spyOn(turns, 'structuredTurn').mockResolvedValue({ items: [{ id: 0, summary: 'New description' }] })
  let rows = new Map<string, NoteDescription>()
  const stop = watchNoteSummaries(['cached.md', 'note.md', 'secret.md', 'file.md.age', 'movie.mp4'].map(name => '/notes/' + name),
    () => '/notes', () => true, value => { rows = value })
  try {
    await vi.advanceTimersByTimeAsync(14_000)
    expect(previews.mock.calls[0][0]).toEqual(['/notes/cached.md', '/notes/note.md'])
    expect(rows.get('/notes/cached.md')?.text).toBe('Saved description')
    expect(rows.get('/notes/note.md')).toEqual({ text: 'Local text', generated: false })
    window.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(14_000)
    expect(generate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1100)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(generate.mock.calls[0][0]).toBe('notesummaries')
    expect(JSON.parse(generate.mock.calls[0][1]).notes).toEqual([{ id: 0, text: 'Local text' }])
    expect(rows.get('/notes/note.md')).toEqual({ text: 'New description', generated: true })
    expect(previews.mock.calls[1][2]).toEqual([{ path: '/notes/note.md', version: '1', text: 'New description' }])
  } finally { stop() }
})

it('keeps local excerpts while signed out and cancels queued work on exit', async () => {
  vi.useFakeTimers()
  const check = vi.spyOn(ai, 'account').mockResolvedValue(null)
  vi.spyOn(knowledge, 'previews').mockResolvedValue([{ path: '/n/a.md', version: '1', text: 'My excerpt', summary: null }])
  const show = vi.fn()
  const stop = watchNoteSummaries(['/n/a.md'], () => '/n', () => true, show)
  try {
    await vi.advanceTimersByTimeAsync(16_000)
    expect(show).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenCalledTimes(1)
    stop()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(check).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

it('aborts a running turn and ignores its late response when leaving summary mode', async () => {
  vi.useFakeTimers()
  const previews = vi.spyOn(knowledge, 'previews').mockResolvedValue([{ path: '/n/a.md', version: '1', text: 'Example', summary: null }])
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'test', plan: 'test' })
  vi.spyOn(turns, 'preferredModel').mockResolvedValue({ model: 'test' })
  const result = Promise.withResolvers<{ items: { id: number; summary: string }[] }>()
  const generate = vi.spyOn(turns, 'structuredTurn').mockReturnValue(result.promise)
  const show = vi.fn()
  const updating = vi.fn()
  const stop = watchNoteSummaries(['/n/a.md'], () => '/n', () => true, show, { updating })
  try {
    await vi.advanceTimersByTimeAsync(16_000)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(updating.mock.calls).toEqual([[new Set(['/n/a.md'])]])
    stop()
    expect(updating.mock.calls[1][0]).toEqual(new Set())
    expect(generate.mock.calls[0][3].aborted).toBe(true)
    result.resolve({ items: [{ id: 0, summary: 'Too late' }] })
    await vi.advanceTimersByTimeAsync(1)
    expect(previews).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

it('remembers the account setting and continues to show excerpts without touching AI', async () => {
  vi.useFakeTimers()
  const account = vi.spyOn(ai, 'account').mockResolvedValue(null)
  const select = () => document.querySelector<HTMLSelectElement>('#settings-account-panel select')!
  const close = () => document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click()
  const show = vi.fn()
  let stop: (() => void) | undefined
  try {
    void openSettings()
    document.querySelector<HTMLButtonElement>('#settings-account')!.click()
    expect(select().value).toBe('on')
    select().value = 'off'
    afterUiEvent(() => select().dispatchEvent(new Event('change')))
    expect(automaticAi()).toBe(false)
    expect(localStorage.getItem('onebox.ai.automatic')).toBe('false')
    close()
    account.mockClear()
    vi.spyOn(knowledge, 'previews').mockResolvedValue([{ path: '/n/a.md', version: '1', text: 'My excerpt', summary: null }])
    stop = watchNoteSummaries(['/n/a.md'], () => '/n', () => true, show)
    await vi.advanceTimersByTimeAsync(3600000)
    expect(show.mock.calls[0][0].get('/n/a.md')).toEqual({ text: 'My excerpt', generated: false })
    expect(account).not.toHaveBeenCalled()
  } finally {
    stop?.()
    close()
    afterUiEvent(() => setAutomaticAi(true))
    localStorage.removeItem('onebox.ai.automatic')
  }
})
