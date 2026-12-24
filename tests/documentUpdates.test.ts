import { afterEach, expect, it, vi } from 'vitest'
import { documentUpdates, noteParts, verifiedSection } from '../src/io/documentUpdates'
import { researchPages } from '../src/io/research'
import { ai } from '../src/io/ai'
import { locale } from '../src/i18n'

const date = '2026-06-01'
const url = 'https://example.org/releases'
const first = { text: '支持离线使用。', url, quote: 'Offline access is now available.' }
const second = { text: '新增深色模式。', url, quote: 'Added dark mode support.' }
const signal = new AbortController().signal

afterEach(() => vi.restoreAllMocks())

it('keeps distinct changes on the same page, verifies quotes and deduplicates after reopening', async () => {
  const read = vi.spyOn(researchPages, 'read').mockResolvedValue({
    title: 'Release [notes]', text: first.quote + '\n' + second.quote, url: url + '?utm_source=search',
  })
  const section = await verifiedSection('原文', [first, second, { ...first, text: '离线功能上线' }, { ...second, url: 'https://mirror.test' }], date, signal)
  expect(read).toHaveBeenCalledTimes(1)
  expect(section.count).toBe(2)
  expect(section.section).toStartWith('## 2026-06-01')
  expect(section.section).toContain('https://example.org/releases "Offline access is now available."')
  expect(section.section).not.toContain('utm_source')
  const retry = await verifiedSection(section.section + '\n\n---\n\n原文', [{ ...first, text: '更新了离线支持' }, second], date, signal)
  expect(retry.section).toBe('')
  expect(read).toHaveBeenCalledTimes(1)
})

it('never writes unverified updates, existing content or non-public source schemes', async () => {
  vi.spyOn(researchPages, 'read').mockResolvedValue({ title: 'Notes', text: 'some other page', url })
  const result = await verifiedSection('已经支持离线使用！', [first, second, { ...second, url: 'file:///secret' }], date, signal)
  expect(result).toEqual({ missed: true, section: '', count: 0 })
})

it('checks the whole note within turn byte limits including multilingual text', () => {
  const note = '非常长的笔记。🌍\n'.repeat(9500) + 'end'
  const parts = noteParts(note)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.join('')).toBe(note)
  for (const part of parts) {
    expect(new TextEncoder().encode(JSON.stringify(part)).length).toBeLessThan(106000)
    expect(part).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
  }
})

it('does not start a model turn without a signed-in account', async () => {
  vi.spyOn(ai, 'account').mockResolvedValue(null)
  const thread = vi.spyOn(ai, 'newThread')
  await expect(documentUpdates.check('Test.md', '原文', signal)).rejects.toThrow('ChatGPT')
  expect(thread).not.toHaveBeenCalled()
})

it('uses a dedicated structured turn with the preferred account and source text', async () => {
  vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'mock' })
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock' }])
  const open = vi.spyOn(ai, 'newThread').mockResolvedValue('a')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  let send!: Parameters<typeof ai.events>[0]
  vi.spyOn(ai, 'events').mockImplementation(async callback => { send = callback; return () => {} })
  vi.spyOn(ai, 'start').mockImplementation(async (threadId, payload, _model, _effort, options) => {
    expect(options?.purpose).toBe('updates')
    expect(JSON.parse(payload)).toMatchObject({ language: locale, title: 'Note.md', document: '原文' })
    send({ method: 'item/completed', params: { threadId, turnId: 'a1', item: { id: 'm', type: 'agentMessage', text: JSON.stringify({ checked: true, items: [first] }) } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: 'a1', status: 'completed' } } })
    return 'a1'
  })
  vi.spyOn(researchPages, 'read').mockResolvedValue({ title: 'Notes', text: first.quote, url })
  const result = await documentUpdates.check('Note.md', '原文', signal)
  expect(open).toHaveBeenCalledWith('updates')
  expect(result.section).toContain(first.text)
})
