import { t } from '../i18n'
import { invoke } from './invoke'
import { Channel } from '@tauri-apps/api/core'
import { downloadDir, join } from '@tauri-apps/api/path'
import { save } from '@tauri-apps/plugin-dialog'
import type { JSONContent } from '@tiptap/core'
import { rememberMedia } from '../core/mediaClipboard'
import { parseSubtitle, segmentWords, subtitleVtt, type Cue, type Track } from '../core/subtitleTimeline'
import { NoAiModel, preferredModel } from './structuredTurn'
import { translateTrack } from './subtitleTranslation'

type Source = { document: string; href: string }
type VideoExport = { kind: 'export'; mode: 'en' | 'zh' | 'both'; shift: number }
type VideoCopy = Omit<VideoExport, 'kind'> & { kind: 'copy'; node?: JSONContent }
type Action = 'whisper' | 'qwen' | 'bilingual' | 'translate' | File | VideoExport | VideoCopy
type State = { track?: Track; progress?: string; fraction?: number; error?: string; edited?: boolean; videoExport?: 'active' | 'done' | 'copied' | 'failed' | 'cancelled' }

// Jobs outlive their video node when the editor unmounts it during scrolling.
const sessions = new Map<string, ReturnType<typeof session>>()

export function subtitleOperationInProgress() {
  return Array.from(sessions.values()).some(session => session.busy())
}

export function watchSubtitles(source: Source, listener: (state: State) => void) {
  const key = JSON.stringify(source)
  const current = sessions.get(key) ?? session(source, () => sessions.delete(key))
  sessions.set(key, current)
  return current.watch(listener)
}

function session(source: Source, release: () => void) {
  const listeners = new Set<(state: State) => void>()
  let state: State = { progress: t('Reading captions…') }
  let job: AbortController | undefined
  let lastSaved: string | undefined
  let readError: string | undefined
  let saving = false
  function update(next: State) {
    state = next
    for (const fn of listeners) fn(state)
    if (!listeners.size && !job && !saving) release()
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
            typeof c.zh === 'string' && typeof c.en === 'string')) throw new Error(t('Invalid caption format'))
      lastSaved = content
      update({ track })
    } catch (e) {
      readError = message(e)
      update({ error: readError })
    }
  }
  void load()

  async function persist(next: Track) {
    const content = JSON.stringify({ oneboxSubtitles: 1, ...next })
    await invoke('video_subtitles', { ...source, content, expected: lastSaved })
    lastSaved = content
  }

  async function edit(cue: Cue, text: Pick<Cue, 'zh' | 'en'>) {
    if (state.progress || saving) throw new Error(t('Wait for the caption task to finish'))
    const track = state.track
    if (!track || !track.cues.includes(cue)) throw new Error(t('Captions changed. Edit again.'))
    if (cue.zh === text.zh && cue.en === text.en) return
    const next = { ...track, cues: track.cues.map(item => item === cue ? { ...item, zh: text.zh, en: text.en } : item) }
    saving = true
    try {
      await persist(next)
      update({ track: next, edited: true })
    } finally {
      saving = false
      if (!listeners.size) release()
    }
  }

  async function start(action: Action) {
    if (state.progress || saving) return
    job = new AbortController()
    const { signal } = job
    let track = state.track
    let error: string | undefined
    // Probe in parallel with transcription. Keep a usable original even without a model.
    const model = action === 'bilingual' ? preferredModel().catch(reason => reason instanceof NoAiModel ? 'signedOut' as const : 'failed' as const) : undefined
    const exporting = typeof action !== 'string' && 'kind' in action
    let videoExport: State['videoExport']
    const progress = (progress: string, fraction?: number) => update({ track, progress, fraction, videoExport })
    const saveTrack = async (next: Track) => {
      signal.throwIfAborted()
      await persist(next)
      track = next
    }
    try {
      if (exporting) {
        videoExport = 'active'
        if (!track && readError) throw new Error(readError)
        progress(track ? t('Preparing captions…') : t('Exporting…'))
        const cues = track ? exportCues(track, action.mode, action.shift) : null
        if (cues && !cues.length) throw new Error(t('No usable captions found'))
        const original = decodeURIComponent(source.href.split(/[?#]/, 1)[0]).split(/[/\\]/).at(-1)!
        const filename = cues ? original.replace(/\.[^.]*$/, '') + '-subtitled.mp4' : original
        const extension = filename.split('.').at(-1)!.toLowerCase()
        const path = action.kind === 'copy' ? null : await save({
          defaultPath: await join(await downloadDir(), filename),
          filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        })
        if ((!path && action.kind === 'export') || signal.aborted) { videoExport = undefined; return }
        const id = 'export:' + crypto.randomUUID()
        const cancel = () => void invoke('cancel_media_import', { id }).catch(() => {})
        signal.addEventListener('abort', cancel, { once: true })
        try {
          const updates = new Channel<number>(fraction => {
            if (job?.signal !== signal || signal.aborted) return
            if (fraction >= 1) progress(t('Saving video…'), 1)
            else progress(t(cues ? 'Merging captions · {0}%' : 'Exporting video · {0}%', Math.floor(fraction * 100)), fraction)
          })
          const copied = await invoke<{ path: string; stamp: number } | null>('export_video', { ...source, id, path, cues, updates })
          if (action.kind === 'copy' && copied) rememberMedia(action.node && {
            kind: 'video', document: source.document, href: source.href, file: copied.path, node: action.node, stamp: copied.stamp,
          })
          videoExport = action.kind === 'copy' ? 'copied' : 'done'
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      } else if (typeof action !== 'string') {
        progress(t('Importing captions…'))
        if (action.size > 4 * 1024 * 1024) throw new Error(t('Caption file exceeds 4 MB'))
        await saveTrack(parseSubtitle(await action.text()))
      } else if (action !== 'translate') {
        const id = 'subtitle:' + crypto.randomUUID()
        progress(t('Checking caption plugins…'))
        const { ensurePlugin, bilingualEngine } = await import('../ui/subtitlePlugins')
        const engine = action === 'bilingual' ? await bilingualEngine() : action
        if (!await ensurePlugin(engine, signal)) return
        signal.throwIfAborted()
        progress(engine === 'whisper' ? t('Transcribing with Whisper…') : t('Transcribing and aligning with Qwen…'))
        const cancel = () => void invoke('cancel_media_import', { id }).catch(() => {})
        signal.addEventListener('abort', cancel, { once: true })
        const data = await invoke<string>('transcribe_video', { ...source, id, engine })
        signal.removeEventListener('abort', cancel)
        signal.throwIfAborted()
        // Save the original first so a failed or cancelled translation is resumable.
        await saveTrack(engine === 'whisper' ? parseSubtitle(data) : segmentWords(JSON.parse(data).words))
      }
      if (track && (action === 'translate' || action === 'bilingual')) {
        signal.throwIfAborted()
        const selected = await model
        signal.throwIfAborted()
        if (typeof selected === 'string') {
          error = selected === 'failed' ? t('Original captions saved. Try translating again later.')
            : t('Original captions saved. Sign in to ChatGPT in Settings to translate them.')
          return
        }
        const total = track.cues.length
        progress(t('Translating with GPT…'))
        await saveTrack(await translateTrack(track, signal, n => progress(t('GPT translation {0}/{1}', n, total), n / total), selected))
      }
    } catch (e) {
      if (!signal.aborted) error = message(e)
      if (exporting) videoExport = signal.aborted ? 'cancelled' : 'failed'
    } finally {
      job = undefined
      update({ track, error, videoExport })
    }
  }
  return {
    busy: () => !!job || saving,
    watch(fn: (state: State) => void) {
      listeners.add(fn)
      fn(state)
      return {
        start, edit, cancel: () => job?.abort(),
        destroy() {
          listeners.delete(fn)
          if (!listeners.size && !job && !saving && !state.progress) release()
        },
      }
    },
  }
}

export function exportCues(track: Track, mode: VideoExport['mode'], shift: number): Cue[] {
  const delta = shift / 1000
  return track.cues.map(cue => ({
    start: Math.max(0, cue.start + delta), end: cue.end + delta,
    zh: mode === 'en' ? '' : cue.zh, en: mode === 'zh' ? '' : cue.en,
  })).filter(cue => cue.end > cue.start && (cue.zh || cue.en))
}

export async function exportSubtitles(track: Track, href: string) {
  const filename = decodeURIComponent(href.split('/').at(-1)!).replace(/\.[^.]*$/, '') + '.vtt'
  const path = await save({ defaultPath: await join(await downloadDir(), filename), filters: [{ name: 'WebVTT', extensions: ['vtt'] }] })
  if (path) await invoke('export_markdown', new TextEncoder().encode(subtitleVtt(track.cues)),
    { headers: { 'x-onebox-export-path': encodeURIComponent(path) } })
}
