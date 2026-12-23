import { invoke } from '@tauri-apps/api/core'
import { afterEach, expect, it, vi } from 'vitest'
import type { VideoActions } from '../src/core/attachmentLinks'
import { copiedMedia, mayBeCopied } from '../src/core/mediaClipboard'
import { attachCaptions } from '../src/core/videoCaptions'

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
  Channel: class { constructor(public onmessage: (value: number) => void) {} },
}))
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

const captions = JSON.stringify({ oneboxSubtitles: 1, language: 'en', cues: [{ start: 1, end: 2, en: 'Hello', zh: '你好' }] })

/** Answers native commands by name; anything else is empty. */
function native(answers: Record<string, unknown>) {
  return vi.mocked(invoke).mockReset().mockImplementation(async command => await answers[command] ?? null)
}
function attach(path: string, href: string, actions?: VideoActions) {
  const card = document.createElement('div')
  return { card, destroy: attachCaptions(card, card.appendChild(document.createElement('video')), path, href, actions) }
}
const buttonIn = (host: ParentNode, label: string) => [...host.querySelectorAll('button')].find(el => el.textContent === label)

it('merges and copies with the shown languages and leaves the document alone', async () => {
  const copied = { path: '/cache/k/a-subtitled.mp4', stamp: 9 }
  const calls = native({ video_subtitles: captions, export_video: copied })
  const node = { type: 'paragraph' }
  const actions: VideoActions = { block: () => node }
  const { card, destroy } = attach('copy.md', 'assets/a.mp4', actions)
  try {
    await vi.waitFor(() => expect(actions.copyMerged).toBeTruthy())
    actions.copyMerged!()
    expect(actions.copyMerged).toBeUndefined()
    await vi.waitFor(() => expect(card.querySelector('.video-export-status')?.textContent).toContain('已复制'))
    expect(calls).toHaveBeenCalledWith('export_video', expect.objectContaining({
      document: 'copy.md', href: 'assets/a.mp4', path: null, cues: [{ start: 1, end: 2, en: 'Hello', zh: '你好' }],
    }))
    expect(copiedMedia()).toEqual({ kind: 'video', document: 'copy.md', href: 'assets/a.mp4', file: copied.path, node, stamp: 9 })
    expect(mayBeCopied(new File([], 'a-subtitled.mp4'))).toBe(true)
    expect(mayBeCopied(new File([], 'a.mp4'))).toBe(false)
    expect(actions.copyMerged).toBeTruthy()
  } finally { destroy() }
  expect(actions.copyMerged).toBeUndefined()
})

it('offers no merging without captions', async () => {
  native({})
  const actions: VideoActions = {}
  const { card, destroy } = attach('plain.md', 'assets/a.mp4', actions)
  try {
    await vi.waitFor(() => expect(actions.exportVideo).toBeTruthy())
    expect(actions.copyMerged).toBeUndefined()
    expect(card.textContent).not.toContain('合并')
  } finally { destroy() }
})

it('offers both in the enlarged preview and shows why copying failed', async () => {
  native({ video_subtitles: captions })
  const read = vi.mocked(invoke).getMockImplementation()!
  vi.mocked(invoke).mockImplementation(async (command, ...rest) => {
    if (command === 'export_video') throw '无法绘制字幕'
    return read(command, ...rest)
  })
  const { card, destroy } = attach('preview.md', 'assets/a.mp4')
  try {
    await vi.waitFor(() => expect(buttonIn(card, 'English')).toBeTruthy())
    card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }))
    expect(buttonIn(card, '合并并导出')).toBeTruthy()
    buttonIn(card, '合并并复制')!.click()
    await vi.waitFor(() => expect(card.querySelector('.video-export-status')?.textContent).toContain('无法绘制字幕'))
  } finally { destroy() }
})
