import { afterEach, expect, it, vi } from 'vitest'
import { ai } from '../src/io/ai'
import { knowledge } from '../src/io/knowledge'
import { watchNoteSummaries, type NoteDescription } from '../src/io/noteSummaries'
import * as turns from '../src/io/structuredTurn'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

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
  const stop = watchNoteSummaries(['/n/a.md'], () => '/n', () => true, show)
  try {
    await vi.advanceTimersByTimeAsync(16_000)
    expect(generate).toHaveBeenCalledTimes(1)
    stop()
    expect(generate.mock.calls[0][3].aborted).toBe(true)
    result.resolve({ items: [{ id: 0, summary: 'Too late' }] })
    await vi.advanceTimersByTimeAsync(1)
    expect(previews).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledTimes(1)
  } finally { stop() }
})
