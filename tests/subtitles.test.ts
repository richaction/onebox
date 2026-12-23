import { afterEach, expect, it, vi } from 'vitest'
import { activeCue, parseSubtitle, segmentWords, subtitleVtt } from '../src/core/subtitleTimeline'
import { translateTrack } from '../src/io/subtitleTranslation'
import { ai, type AiEvent } from '../src/io/ai'
import { attachCaptions } from '../src/core/videoCaptions'
import { save } from '@tauri-apps/plugin-dialog'
import { invoke } from '@tauri-apps/api/core'
import { exportCues } from '../src/io/videoSubtitles'

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
  Channel: class { constructor(public onmessage: (value: number) => void) {} },
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(async () => '/exports/copy.mp4') }))
vi.mock('@tauri-apps/api/path', () => ({ downloadDir: async () => '/exports', join: async (...parts: string[]) => parts.join('/') }))
afterEach(() => { vi.restoreAllMocks() })

const source = '1\r\n00:00:04,880 --> 00:00:05,800\r\nOkay.\r\n\r\n2\r\n00:00:06,800 --> 00:00:07,720\r\nCalendar.'
it('preserves times through VTT and SRT, including gaps and backward seeks', () => {
  const { cues } = parseSubtitle(source)
  expect(activeCue(cues, 6.8)?.en).toBe('Calendar.')
  expect(activeCue(cues, 5.8)).toBeUndefined()
  expect(activeCue(cues, 4.88)?.en).toBe('Okay.')
  expect(activeCue(cues, 3)).toBeUndefined()
  expect(parseSubtitle(subtitleVtt(cues)).cues).toEqual(cues)
  expect(() => parseSubtitle('WEBVTT\n\n')).toThrow()
})
it('keeps an isolated leading word with its sentence after a long pause', () => {
  const { cues } = segmentWords([
    { start: 73, end: 73.6, text: ' map?' },
    { start: 73.6, end: 73.68, text: ' Can' },
    { start: 75.6, end: 75.68, text: ' you' },
    { start: 75.68, end: 76.8, text: ' help?' },
  ])
  expect(cues.map(c => c.en)).toEqual(['map?', 'Can you help?'])
  expect(activeCue(cues, 74.5)).toBeUndefined()
  expect(activeCue(cues, 75.6)).toBe(cues[1])
})
it('uses the original language for Chinese and leaves no overlaps', () => {
  const t = segmentWords([{ text: '这是中文。', start: 2, end: 3 }, { text: '第二句。', start: 3, end: 5 }])
  expect(t.language).toBe('zh')
  expect(t.cues[0].end).toBe(3)
  expect(activeCue(t.cues, 3)?.zh).toBe('第二句。')
})

function stubTranslation(lines: {id: number; text: string}[]) {
  let receive: (event: AiEvent) => void
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock', isDefault: true }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
  vi.spyOn(ai, 'events').mockImplementation(async listener => { receive = listener; return () => {} })
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  vi.spyOn(ai, 'start').mockImplementation(async () => {
    receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
      item: { id: 'test', type: 'agentMessage', text: JSON.stringify({ lines }) } } })
    receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
    return 'turn'
  })
}

it('uses a dedicated GPT thread and binds translations by id without sending timestamps', async () => {
  stubTranslation([{ id: 1, text: '日历' }, { id: 0, text: '好。' }])
  const input = parseSubtitle(source)
  const output = await translateTrack(input, new AbortController().signal, () => {})
  expect(ai.newThread).toHaveBeenCalledWith('subtitles')
  expect(vi.mocked(ai.start).mock.calls[0][1]).not.toContain('4.88')
  expect(output.cues[0]).toEqual({ ...input.cues[0], zh: '好。' })
  expect(output.cues[1].zh).toBe('日历')
  expect(input.cues[0].zh).toBe('')
  expect(ai.closeThread).toHaveBeenCalledWith('thread')
})
it('rejects repeated ids instead of misaligning subtitles', async () => {
  stubTranslation([{ id: 0, text: '好' }, { id: 0, text: '重复' }])
  await expect(translateTrack(parseSubtitle(source), new AbortController().signal, () => {})).rejects.toThrow(/编号/)
  expect(ai.closeThread).toHaveBeenCalled()
})

it('shows an indeterminate recognition bar, then advances with complete translated lines', async () => {
  const recognition = Promise.withResolvers<string>()
  vi.mocked(invoke).mockImplementation(async name => {
    if (name === 'subtitle_plugins') return { supported: true, qwen: { ready: true } }
    if (name === 'transcribe_video') return recognition.promise
    return null
  })
  let receive!: (event: AiEvent) => void
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'mock' }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('cc')
  vi.spyOn(ai, 'events').mockImplementation(async listener => { receive = listener; return () => {} })
  vi.spyOn(ai, 'start').mockResolvedValue('turn')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  const card = document.createElement('div')
  const destroy = attachCaptions(card, card.appendChild(document.createElement('video')), 'progress.md', 'clip.mp4')
  const bar = () => card.querySelector('progress')
  const delta = (text: string) => receive({ method: 'item/agentMessage/delta', params: {
    threadId: 'cc', turnId: 'turn', itemId: 'result', delta: text,
  } })
  try {
    await vi.waitFor(() => expect(bar()).toBeNull())
    expect(card.querySelector('.video-cc')).toBeNull()
    card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }))
    card.querySelector<HTMLButtonElement>('.video-preview-menu button')!.click()
    card.querySelector<HTMLButtonElement>('.video-cc-menu button')!.click()
    await vi.waitFor(() => expect(bar()?.getAttribute('aria-label')).toContain('Qwen'))
    expect(bar()?.hasAttribute('value')).toBe(false)
    recognition.resolve(JSON.stringify({ words: [
      { start: 1, end: 2, text: 'Okay.' }, { start: 3, end: 4, text: 'Calendar.' },
    ] }))
    await vi.waitFor(() => expect(ai.start).toHaveBeenCalled())
    const cancel = card.querySelector('.video-cc-job button')
    expect(bar()?.getAttribute('aria-label')).toContain('GPT')
    delta('{"lines":[{"id":1,"text":"日}')
    expect(bar()?.hasAttribute('value')).toBe(false)
    delta('历"},{"id":0,')
    expect(bar()?.value).toBe(.5)
    expect(card.querySelector('.video-cc-job button')).toBe(cancel)
    expect(bar()?.getAttribute('aria-label')).toContain('1/2')
    receive({ method: 'item/completed', params: { threadId: 'cc', turnId: 'turn', item: {
      type: 'agentMessage', id: 'result', text: '{"lines":[{"id":1,"text":"日}历"},{"id":0,"text":"好"}]}',
    } } })
    receive({ method: 'turn/completed', params: { threadId: 'cc', turn: { id: 'turn', status: 'completed' } } })
    await vi.waitFor(() => expect(bar()).toBeNull())
    expect(card.querySelector('.video-captions')?.getAttribute('data-mode')).toBe('both')
  } finally { destroy() }
})

it('exports the selected lines and shifts the timeline without changing the editable track', () => {
  const track = { language: 'en' as const, cues: [
    { start: 0, end: .25, en: 'One', zh: '一' },
    { start: .25, end: 1, en: 'Two', zh: '二' },
  ] }
  expect(exportCues(track, 'zh', -500)).toEqual([{ start: 0, end: .5, en: '', zh: '二' }])
  expect(exportCues(track, 'en', 250)[0]).toEqual({ start: .25, end: .5, en: 'One', zh: '' })
  expect(exportCues(track, 'both', 0)).toEqual(track.cues)
  expect(track.cues[0].zh).toBe('一')
})

it('offers export in the editor video context menu and surfaces failures on the video', async () => {
  const { render } = await import('@solidjs/web')
  const { createComponent } = await import('solid-js')
  const { afterUiEvent } = await import('./uiEvents')
  const { default: EditorShell } = await import('../src/ui/EditorShell')
  const calls = vi.mocked(invoke).mockClear().mockImplementation(async command => {
    if (command === 'video_subtitles') return JSON.stringify(parseSubtitle(source))
    if (command === 'export_video') throw new Error('无法写入')
  })
  const host = document.body.appendChild(document.createElement('div'))
  const onUpdate = vi.fn()
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '[视频](assets/video.mp4 "onebox-video")',
    onReady: vi.fn(), onUpdate, resolveVideo: async () => 'asset://localhost/video.mp4',
    imageContext: () => '/notes/test.md',
  }), host)
  try {
    await vi.waitFor(() => expect(host.querySelector('.video-captions[data-mode=en]')).toBeTruthy())
    const card = host.querySelector('.video-card')!
    afterUiEvent(() => card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 140, clientY: 90,
    })))
    expect(card.querySelector('.video-cc')).toBeNull()
    const captions = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]
      .find(button => button.textContent?.includes('字幕'))
    expect(captions).toBeTruthy()
    afterUiEvent(() => captions!.click())
    await vi.waitFor(() => expect(document.querySelector('.block-menu-submenu .video-cc-menu')?.textContent).toContain('关闭字幕'))
    const offset = document.querySelectorAll<HTMLButtonElement>('.block-menu-submenu .video-cc-offset button')
    afterUiEvent(() => offset[1].click())
    expect(document.querySelector('.block-menu-submenu .video-cc-offset')?.textContent).toContain('+100 ms')
    const item = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]
      .find(button => button.textContent?.trim() === '合并并导出')
    expect(item).toBeTruthy()
    afterUiEvent(() => item!.click())
    await vi.waitFor(() => expect(card.querySelector('.video-export-status')?.textContent).toContain('无法写入'))
    expect(calls).toHaveBeenCalledWith('export_video', expect.objectContaining({ href: 'assets/video.mp4' }))
    card.querySelector<HTMLButtonElement>('.video-export-status button')!.click()
    expect(card.querySelector('.video-export-status')).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
  } finally { dispose(); host.remove() }
})

it('exports from the preview context menu with the current CC selection, timing and visible progress', async () => {
  const track = { language: 'en', cues: [{ start: 1, end: 2, zh: '你好', en: 'Hello' }] }
  const pending = Promise.withResolvers<void>()
  let updates!: { onmessage: (fraction: number) => void }
  const calls = vi.mocked(invoke).mockClear().mockImplementation(async (command, args) => {
    if (command === 'video_subtitles') return JSON.stringify(track)
    if (command === 'export_video') {
      updates = (args as { updates: typeof updates }).updates
      return pending.promise
    }
  })
  const card = document.createElement('div')
  const destroy = attachCaptions(card, card.appendChild(document.createElement('video')), 'test.md', 'assets/clip.mp4')
  const button = (text: string) => Array.from(card.querySelectorAll('button')).find(b => b.textContent === text)!
  try {
    await vi.waitFor(() => expect(button('English')).toBeTruthy())
    card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }))
    button('字幕').click()
    button('English').click()
    card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }))
    button('字幕').click()
    button('+').click()
    expect(card.querySelector('.video-cc')).toBeNull()
    card.querySelector('video')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }))
    button('合并并导出').dispatchEvent(new FocusEvent('blur'))
    button('合并并导出').click()
    expect(card.querySelector<HTMLElement>('.video-cc-menu')!.hidden).toBe(true)
    const meter = card.querySelector<HTMLProgressElement>('.video-export-status progress')!
    expect(meter.hasAttribute('value')).toBe(false)
    await vi.waitFor(() => expect(calls).toHaveBeenCalledWith('export_video', expect.objectContaining({
      document: 'test.md', href: 'assets/clip.mp4', path: '/exports/copy.mp4',
      cues: [{ start: 1.1, end: 2.1, en: 'Hello', zh: '' }],
    })))
    updates.onmessage(.37)
    expect(meter.value).toBe(.37)
    expect(card.querySelector('.video-export-status')?.textContent).toContain('37%')
    updates.onmessage(1)
    expect(card.querySelector('.video-export-status')?.textContent).toContain('正在保存视频')
    pending.resolve()
    await vi.waitFor(() => expect(card.querySelector('.video-export-status')?.textContent).toContain('视频已导出'))
    expect(calls.mock.calls.map(([command]) => command)).toEqual(['video_subtitles', 'export_video'])
  } finally { destroy() }
})

it('exports an uncaptioned video in its original format with the decoded filename', async () => {
  const calls = vi.mocked(invoke).mockClear().mockResolvedValue(null)
  vi.mocked(save).mockResolvedValueOnce('/exports/片段 1.MOV')
  const card = document.createElement('div')
  const actions: { exportVideo?: () => void } = {}
  const href = 'assets/%E7%89%87%E6%AE%B5%201.MOV#t=3'
  const destroy = attachCaptions(card, card.appendChild(document.createElement('video')), 'raw.md', href, actions)
  try {
    await vi.waitFor(() => expect(actions.exportVideo).toBeTruthy())
    actions.exportVideo!()
    await vi.waitFor(() => expect(calls).toHaveBeenCalledWith('export_video', expect.objectContaining({
      href, path: '/exports/片段 1.MOV', cues: null,
    })))
    expect(save).toHaveBeenLastCalledWith({
      defaultPath: '/exports/片段 1.MOV', filters: [{ name: 'MOV', extensions: ['mov'] }],
    })
    expect(card.querySelector('.video-export-status')?.textContent).toContain('视频已导出')
  } finally { destroy() }
})

it('reports unreadable captions instead of silently exporting without them', async () => {
  const calls = vi.mocked(invoke).mockClear().mockRejectedValue(new Error('无法读取字幕'))
  const card = document.createElement('div')
  const actions: { exportVideo?: () => void } = {}
  const destroy = attachCaptions(card, card.appendChild(document.createElement('video')), 'invalid.md', 'clip.mp4', actions)
  try {
    await vi.waitFor(() => expect(actions.exportVideo).toBeTruthy())
    actions.exportVideo!()
    expect(card.querySelector('.video-export-status')?.textContent).toContain('无法读取字幕')
    expect(calls.mock.calls.map(([command]) => command)).toEqual(['video_subtitles'])
  } finally { destroy() }
})

it('cancels a video export outside CC and restores the context action', async () => {
  const pending = Promise.withResolvers<void>()
  const calls = vi.mocked(invoke).mockClear().mockImplementation(async command => {
    if (command === 'video_subtitles') return JSON.stringify(parseSubtitle(source))
    if (command === 'export_video') return pending.promise
    if (command === 'cancel_media_import') pending.reject('已取消')
  })
  const card = document.createElement('div')
  const actions: { exportVideo?: () => void } = {}
  const destroy = attachCaptions(card, card.appendChild(document.createElement('video')), 'cancel.md', 'clip.mp4', actions)
  try {
    await vi.waitFor(() => expect(actions.exportVideo).toBeTruthy())
    actions.exportVideo!()
    expect(actions.exportVideo).toBeUndefined()
    await vi.waitFor(() => expect(calls).toHaveBeenCalledWith('export_video', expect.anything()))
    card.querySelector<HTMLButtonElement>('.video-export-status button')!.click()
    await vi.waitFor(() => expect(card.querySelector('.video-export-status')?.textContent).toContain('已取消'))
    expect(calls).toHaveBeenCalledWith('cancel_media_import', { id: (calls.mock.calls[1][1] as { id: string }).id })
    expect(actions.exportVideo).toBeTruthy()
  } finally { destroy() }
  expect(actions.exportVideo).toBeUndefined()
  expect(card.querySelector('.video-export-status')).toBeNull()
})

it('renders both languages below the frame and clears the panel on seek and destroy', async () => {
  const track = parseSubtitle(source)
  track.cues.forEach(c => { c.zh = '中文' })
  vi.mocked(invoke).mockResolvedValue(JSON.stringify(track))
  const card = document.createElement('div')
  const video = card.appendChild(document.createElement('video'))
  const actions: { exportVideo?: () => void } = {}
  const destroy = attachCaptions(card, video, 'a.md', 'a.mp4', actions)
  try {
    await vi.waitFor(() => expect(card.querySelector('.video-captions')?.getAttribute('data-mode')).toBe('both'))
    expect(card.querySelector('.video-cc')).toBeNull()
    const panel = card.querySelector<HTMLElement>('.video-captions')!
    const top = card.querySelector<HTMLElement>('.video-letterbox')!
    expect(top.nextElementSibling).toBe(video)
    expect(top.hidden).toBe(false)
    expect(panel.previousElementSibling).toBe(video)
    video.currentTime = 5
    video.dispatchEvent(new Event('seeked'))
    expect(panel.textContent).toBe('中文Okay.')
    expect(typeof actions.exportVideo).toBe('function')
    card.querySelector<HTMLButtonElement>('button[aria-pressed=false]')!.click()
    expect(typeof actions.exportVideo).toBe('function')
    actions.exportVideo!()
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('export_video', expect.objectContaining({
      href: 'a.mp4', cues: track.cues,
    })))
    expect(panel.hidden).toBe(true)
    expect(top.hidden).toBe(true)
    video.currentTime = 6
    video.dispatchEvent(new Event('seeked'))
    expect(panel.textContent).toBe('')
  } finally { destroy() }
  expect(card.childElementCount).toBe(1)
})

it('round trips Chinese and English as two switchable tracks', () => {
  const cues = [{ start: 3, end: 5, zh: '你好，世界！', en: 'Hello, world!' }]
  expect(parseSubtitle(subtitleVtt(cues)).cues).toEqual(cues)
})

it('keeps local captions when GPT is unavailable, even across a video remount', async () => {
  const { watchSubtitles } = await import('../src/io/videoSubtitles')
  vi.spyOn(ai, 'models').mockResolvedValue([])
  const writes: string[] = []
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === 'subtitle_plugins') return { supported: true, qwen: { ready: true } }
    if (name === 'transcribe_video') return JSON.stringify({ words: [{ start: 1, end: 2, text: 'Hello' }] })
    if (name === 'video_subtitles' && args && 'content' in args) writes.push(String(args.content))
    return null
  })
  const source = { document: '/sample.md', href: 'clip.mp4' }
  const listen = vi.fn()
  const first = watchSubtitles(source, listen)
  await vi.waitFor(() => expect(listen).toHaveBeenLastCalledWith({}))
  const done = first.start('bilingual')
  first.destroy()
  const second = watchSubtitles(source, listen)
  await done
  expect(writes).toHaveLength(1)
  expect(JSON.parse(writes[0]).cues[0].en).toBe('Hello')
  expect(listen.mock.lastCall?.[0].error).toMatch(/登录/)
  second.destroy()
})

async function editableVideo() {
  const track = parseSubtitle(source)
  track.cues[0].zh = '好的。'
  track.cues[1].zh = '日历。'
  const original = JSON.stringify({ oneboxSubtitles: 1, ...track })
  let saved = original
  const writes: string[] = []
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== 'video_subtitles') throw new Error('unexpected command ' + command)
    if (args && 'content' in args) {
      expect(args.expected).toBe(saved)
      saved = String(args.content)
      writes.push(saved)
    }
    return saved
  })
  const card = document.body.appendChild(document.createElement('div'))
  const video = card.appendChild(document.createElement('video'))
  const pause = vi.spyOn(video, 'pause')
  const dispose = attachCaptions(card, video, 'edit.md', 'assets/edit.mp4')
  await vi.waitFor(() => expect(card.querySelector('.video-captions')?.getAttribute('data-mode')).toBe('both'))
  video.currentTime = 5
  video.dispatchEvent(new Event('seeked'))
  const edit = (lang: string) => {
    card.querySelector<HTMLElement>(`.video-captions > [lang="${lang}"]`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    return card.querySelector<HTMLTextAreaElement>(`textarea[lang="${lang}"]`)!
  }
  return { card, pause, edit, track, writes, destroy: () => { dispose(); card.remove() } }
}

it.each(['en', 'zh-CN'])('places a collapsed caret at the double-click in %s and leaves subsequent selection to the textarea', async lang => {
  const { card, edit, destroy } = await editableVideo()
  const previous = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint')
  try {
    const line = card.querySelector(`.video-captions > [lang="${lang}"]`)!
    const offset = lang === 'en' ? 2 : 0
    Object.defineProperty(document, 'caretPositionFromPoint', {
      configurable: true, value: () => ({ offsetNode: line.firstChild, offset }),
    })
    const focused: number[][] = []
    card.addEventListener('focus', event => {
      const field = event.target
      if (field instanceof HTMLTextAreaElement) focused.push([field.selectionStart, field.selectionEnd])
    }, true)
    for (const detail of [1, 2]) {
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail })
      line.dispatchEvent(press)
      expect(press.defaultPrevented).toBe(true)
    }
    const field = edit(lang)
    // Setting the caret after focus can make WebKit scroll the surrounding document.
    expect(focused).toEqual([[offset, offset]])
    expect([field.selectionStart, field.selectionEnd]).toEqual([offset, offset])
    field.setSelectionRange(1, 1)
    expect(field.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(true)
    field.click()
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 1])
    field.setRangeText('!', 1, 1, 'end')
    expect(field.value).toBe(lang === 'en' ? 'O!kay.' : '好!的。')
  } finally {
    if (previous) Object.defineProperty(document, 'caretPositionFromPoint', previous)
    else Reflect.deleteProperty(document, 'caretPositionFromPoint')
    destroy()
  }
})

it('keeps the original subtitle layout and document scroll position while editing inline', async () => {
  const { card, edit, destroy } = await editableVideo()
  const scroller = document.body.appendChild(document.createElement('div'))
  scroller.className = 'editor-scroll'
  scroller.append(card)
  scroller.scrollTop = 400
  const panel = card.querySelector('.video-captions')!
  const line = panel.firstElementChild
  try {
    card.addEventListener('focus', () => { scroller.scrollTop = 250 }, { capture: true, once: true })
    const field = edit('en')
    expect(scroller.scrollTop).toBe(400)
    scroller.scrollTop = 415
    await new Promise(requestAnimationFrame)
    expect(scroller.scrollTop).toBe(400)
    expect(panel.firstElementChild).toBe(line)
    const video = card.querySelector('video')!
    video.currentTime = 7
    video.dispatchEvent(new Event('seeked'))
    expect(line?.textContent).toBe('好的。')
    field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
    expect(panel.firstElementChild).toBe(line)
    expect(panel.textContent).toBe('日历。Calendar.')
    edit('en')
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 60 }))
    scroller.scrollTop = 460
    await new Promise(requestAnimationFrame)
    expect(scroller.scrollTop).toBe(460)
  } finally { destroy(); scroller.remove() }
})

it('pauses to correct one cue without changing its timing, translation or Markdown, and respects IME and Escape', async () => {
  const { card, pause, edit, track, writes, destroy } = await editableVideo()
  try {
    const input = edit('en')
    expect(pause).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(input.selectionEnd)
    input.value = 'All right.'
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', isComposing: true }))
    expect(writes).toHaveLength(0)
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
    await vi.waitFor(() => expect(card.querySelector('.video-captions')?.textContent).toBe('好的。All right.'))
    expect(JSON.parse(writes[0]).cues).toEqual([{ ...track.cues[0], en: 'All right.' }, track.cues[1]])
    const chinese = edit('zh-CN')
    chinese.value = '未保存'
    chinese.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
    expect(writes).toHaveLength(1)
    expect(card.querySelector('.video-captions')?.textContent).toBe('好的。All right.')
  } finally { destroy() }
})

it('edits a translation directly with inline icons and leaves the source untouched', async () => {
  const { card, edit, track, writes, destroy } = await editableVideo()
  try {
    expect(card.querySelector<HTMLElement>('[lang=en]')?.title).toBe('双击修改原文')
    expect(card.querySelector<HTMLElement>('[lang=zh-CN]')?.title).toBe('双击修改译文')
    const input = edit('zh-CN')
    expect(document.activeElement).toBe(input)
    const icons = [...card.querySelectorAll<HTMLButtonElement>('.video-caption-actions button')]
    expect(icons.map(el => el.getAttribute('aria-label'))).toEqual(['重译这一句', '取消', '保存'])
    expect(icons.every(el => el.querySelector('svg') && !el.textContent)).toBe(true)
    input.value = '可以。'
    input.dispatchEvent(new Event('input'))
    expect(card.querySelector('.video-caption-edit [lang=zh-CN] > span')?.textContent).toBe('好的。')
    icons[2].click()
    await vi.waitFor(() => expect(card.querySelector('.video-captions')?.textContent).toBe('可以。Okay.'))
    expect(JSON.parse(writes[0]).cues[0]).toEqual({ ...track.cues[0], zh: '可以。' })
  } finally { destroy() }
})

it('sends only the corrected sentence for retranslation and lets the user review before saving', async () => {
  stubTranslation([{ id: 0, text: '开始吧。' }])
  const { card, edit, writes, destroy } = await editableVideo()
  try {
    edit('en').value = 'Let’s start.'
    card.querySelector<HTMLButtonElement>('.video-caption-edit button')!.click()
    await vi.waitFor(() => expect(card.querySelector<HTMLTextAreaElement>('textarea[lang=zh-CN]')?.value).toBe('开始吧。'))
    expect(JSON.parse(vi.mocked(ai.start).mock.calls[0][1])).toEqual({
      target: 'zh', context: [], lines: [{ id: 0, text: 'Let’s start.' }],
    })
    expect(writes).toHaveLength(0)
    card.querySelector<HTMLButtonElement>('.video-caption-edit button[type=submit]')!.click()
    await vi.waitFor(() => expect(card.querySelector('.video-captions')?.textContent).toBe('开始吧。Let’s start.'))
    expect(writes).toHaveLength(1)
  } finally { destroy() }
})

it('preserves a failed edit for retry and keeps the previous display mode', async () => {
  const { card, edit, writes, destroy } = await editableVideo()
  try {
    const english = [...card.querySelectorAll<HTMLButtonElement>('.video-cc-menu button')].find(button => button.textContent === 'English')!
    english.click()
    const input = edit('en')
    expect(card.querySelectorAll('textarea')).toHaveLength(1)
    expect(card.querySelector<HTMLButtonElement>('button[aria-label="重译这一句"]')?.hidden).toBe(true)
    input.value = 'Another line.'
    vi.mocked(invoke).mockRejectedValueOnce(new Error('写入失败'))
    const submit = () => input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
    submit()
    await vi.waitFor(() => expect(card.querySelector('.video-caption-edit [role=status]')?.textContent).toBe('写入失败'))
    expect(input.value).toBe('Another line.')
    expect(writes).toHaveLength(0)
    submit()
    await vi.waitFor(() => expect(card.querySelector('.video-captions')?.textContent).toBe('Another line.'))
    expect(card.querySelector('.video-captions')?.getAttribute('data-mode')).toBe('en')
    const second = document.createElement('div')
    const media = second.appendChild(document.createElement('video'))
    media.currentTime = 5
    const dispose = attachCaptions(second, media, 'edit.md', 'assets/edit.mp4')
    try {
      expect(second.querySelector('.video-captions')?.textContent).toBe('好的。Another line.')
    } finally { dispose() }
  } finally { destroy() }
})
