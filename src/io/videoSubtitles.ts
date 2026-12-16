import { invoke } from '@tauri-apps/api/core'
import { downloadDir, join } from '@tauri-apps/api/path'
import { save } from '@tauri-apps/plugin-dialog'
import { parseSubtitle, segmentWords, subtitleVtt, type Track } from '../core/subtitleTimeline'
import { translateTrack } from './subtitleTranslation'

type Source = { document: string; href: string }
type Action = 'qwen' | 'bilingual' | 'translate' | File
type State = { track?: Track; progress?: string; error?: string }

// Jobs outlive their video node when the editor unmounts it during scrolling.
const sessions = new Map<string, ReturnType<typeof session>>()

export function watchSubtitles(source: Source, listener: (state: State) => void) {
  const key = JSON.stringify(source)
  const current = sessions.get(key) ?? session(source, () => sessions.delete(key))
  sessions.set(key, current)
  return current.watch(listener)
}

function session(source: Source, release: () => void) {
  const listeners = new Set<(state: State) => void>()
  let state: State = { progress: '读取字幕…' }
  let job: AbortController | undefined
  function update(next: State) {
    state = next
    for (const fn of listeners) fn(state)
    if (!listeners.size && !job) release()
  }
  const message = (error: unknown) => error instanceof Error ? error.message : String(error)
  async function load() {
    try {
      const content = await invoke<string | null>('video_subtitles', source)
      if (!content) return update({})
      const track: Track = JSON.parse(content)
      if (!['zh', 'en'].includes(track.language) || !Array.isArray(track.cues) || !track.cues.length ||
          !track.cues.every((c, i) => c.start >= 0 && Number.isFinite(c.start) && Number.isFinite(c.end) &&
            c.end > c.start && (!i || c.start >= track.cues[i - 1].end) &&
            typeof c.zh === 'string' && typeof c.en === 'string')) throw new Error('字幕文件格式不正确')
      update({ track })
    } catch (e) { update({ error: message(e) }) }
  }
  void load()

  async function start(action: Action) {
    if (state.progress) return
    job = new AbortController()
    const { signal } = job
    let track = state.track
    let error: string | undefined
    const progress = (progress: string) => update({ track, progress })
    const persist = async (next: Track) => {
      signal.throwIfAborted()
      const content = JSON.stringify({ oneboxSubtitles: 1, ...next })
      await invoke('video_subtitles', { ...source, content })
    }
    try {
      if (typeof action !== 'string') {
        progress('导入字幕…')
        if (action.size > 4 * 1024 * 1024) throw new Error('字幕文件超过 4 MB')
        track = parseSubtitle(await action.text())
        await persist(track)
      } else if (action !== 'translate') {
        const id = 'subtitle:' + crypto.randomUUID()
        const engine = 'qwen'
        progress('检查字幕插件…')
        const { ensurePlugin } = await import('../ui/subtitlePlugins')
        if (!await ensurePlugin(engine, signal)) return
        signal.throwIfAborted()
        progress('Qwen 识别与对齐中…')
        const cancel = () => void invoke('cancel_media_import', { id }).catch(() => {})
        signal.addEventListener('abort', cancel, { once: true })
        const data = await invoke<string>('transcribe_video', { ...source, id, engine })
        signal.removeEventListener('abort', cancel)
        signal.throwIfAborted()
        track = segmentWords(JSON.parse(data).words)
        // Save the original first so a failed or cancelled translation is resumable.
        await persist(track)
      }
      if (track && (action === 'translate' || action === 'bilingual')) {
        signal.throwIfAborted()
        const total = track.cues.length
        progress('GPT 翻译中…')
        track = await translateTrack(track, signal, n => progress('GPT 翻译 ' + n + '/' + total))
        await persist(track)
      }
    } catch (e) {
      if (!signal.aborted) error = message(e)
    } finally {
      job = undefined
      update({ track, error })
    }
  }
  return {
    watch(fn: (state: State) => void) {
      listeners.add(fn)
      fn(state)
      return {
        start, cancel: () => job?.abort(),
        destroy() {
          listeners.delete(fn)
          if (!listeners.size && !job && !state.progress) release()
        },
      }
    },
  }
}

export async function exportSubtitles(track: Track, href: string) {
  const filename = decodeURIComponent(href.split('/').at(-1)!).replace(/\.[^.]*$/, '') + '.vtt'
  const path = await save({ defaultPath: await join(await downloadDir(), filename), filters: [{ name: 'WebVTT', extensions: ['vtt'] }] })
  if (path) await invoke('export_markdown', new TextEncoder().encode(subtitleVtt(track.cues)),
    { headers: { 'x-onebox-export-path': encodeURIComponent(path) } })
}
