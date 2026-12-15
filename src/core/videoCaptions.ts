import { activeCue, type Track } from './subtitleTimeline'
import { exportSubtitles, watchSubtitles } from '../io/videoSubtitles'
import './videoCaptions.css'

type Mode = 'off' | 'zh' | 'en' | 'both'

export function attachCaptions(card: HTMLElement, media: HTMLVideoElement, path: string, href: string) {
  const doc = card.ownerDocument
  const panel = doc.createElement('div')
  panel.className = 'video-captions'
  const zh = doc.createElement('div')
  const en = doc.createElement('div')
  zh.lang = 'zh-CN'
  en.lang = 'en'
  panel.append(zh, en)
  const cc = doc.createElement('button')
  cc.type = 'button'
  cc.className = 'video-cc'
  cc.textContent = 'CC'
  cc.setAttribute('aria-label', '字幕')
  cc.setAttribute('aria-expanded', 'false')
  const menu = doc.createElement('div')
  menu.className = 'video-cc-menu'
  menu.hidden = panel.hidden = true
  card.append(panel, cc, menu)
  let track: Track | undefined
  let mode: Mode = 'off'
  let shift = 0
  let frame: number | undefined
  let previous: ReturnType<typeof activeCue>
  const paint = (seconds = media.currentTime, force = false) => {
    const cue = track && mode !== 'off' ? activeCue(track.cues, seconds - shift / 1000) : undefined
    if (!force && previous === cue) return
    previous = cue
    zh.textContent = mode === 'en' ? '' : cue?.zh ?? ''
    en.textContent = mode === 'zh' ? '' : cue?.en ?? ''
  }
  function sync() {
    paint()
    if (frame !== undefined) media.cancelVideoFrameCallback(frame)
    frame = undefined
    if (mode !== 'off' && !media.paused && !media.ended && media.requestVideoFrameCallback) {
      const tick: VideoFrameRequestCallback = (_, info) => {
        paint(info.mediaTime)
        frame = media.requestVideoFrameCallback(tick)
      }
      frame = media.requestVideoFrameCallback(tick)
    }
  }
  const events = ['play', 'pause', 'seeking', 'seeked', 'ended', 'loadedmetadata']
  if (!media.requestVideoFrameCallback) events.push('timeupdate')
  for (const name of events) media.addEventListener(name, sync)
  function select(value: Mode) {
    mode = value
    panel.hidden = mode === 'off'
    panel.dataset.mode = value
    cc.dataset.active = String(!panel.hidden)
    paint(media.currentTime, true)
    sync()
  }
  const toggle = (open: boolean) => {
    menu.hidden = !open
    cc.setAttribute('aria-expanded', String(open))
  }
  const outside = (e: Event) => {
    if (!menu.hidden && !e.composedPath().includes(menu) && !e.composedPath().includes(cc)) toggle(false)
  }
  doc.addEventListener('pointerdown', outside, true)
  cc.onclick = () => toggle(menu.hidden)
  const escape = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); toggle(false); cc.focus() }
  }
  card.addEventListener('keydown', escape)
  const picker = doc.createElement('input')
  picker.type = 'file'
  picker.accept = '.srt,.vtt'
  picker.onchange = () => {
    const file = picker.files?.[0]
    if (file) void job.start(file)
    picker.value = ''
  }
  function button(label: string, action: () => void, selected?: boolean) {
    const item = doc.createElement('button')
    item.type = 'button'
    item.textContent = label
    if (selected !== undefined) item.setAttribute('aria-pressed', String(selected))
    item.onclick = action
    menu.append(item)
    return item
  }
  function note(text: string) {
    const div = doc.createElement('div')
    div.textContent = text
    div.setAttribute('role', 'status')
    menu.append(div)
  }
  const job = watchSubtitles({ document: path, href }, state => {
    const next = state.track
    const dual = next?.cues.every(c => c.en && c.zh)
    if (next !== track) {
      track = next
      select(dual ? 'both' : next?.language ?? 'off')
    }
    cc.textContent = state.progress ? '…' : 'CC'
    cc.title = state.progress ?? '字幕'
    menu.replaceChildren()
    if (state.error) note(state.error)
    if (next) {
      const options = { off: '关闭字幕', zh: '中文', en: 'English', both: '中英双语' }
      for (const key of Object.keys(options) as Mode[]) {
        if (!dual && key !== 'off' && key !== next.language) continue
        button(options[key], () => {
          select(key)
          for (const el of menu.querySelectorAll('[aria-pressed]')) el.setAttribute('aria-pressed', String(el.textContent === options[key]))
          toggle(false)
        }, key === mode)
      }
      const offset = doc.createElement('div')
      const adjust = (delta: number) => {
        shift = Math.min(5000, Math.max(-5000, shift + delta))
        offset.textContent = (shift > 0 ? '+' : '') + shift + ' ms'
        paint()
      }
      const row = doc.createElement('div')
      row.className = 'video-cc-offset'
      row.append(button('−', () => adjust(-100)), offset, button('+', () => adjust(100)))
      adjust(0)
      menu.append(row)
    }
    if (state.progress) {
      note(state.progress)
      button('取消', () => job.cancel())
      return
    }
    if (!next) {
      button('生成双语字幕 · GPT', () => void job.start('bilingual')).title = '使用本地 Qwen 识别，只向 GPT 发送字幕文本'
    } else {
      button(dual ? '用 GPT 重新翻译' : '用 GPT 翻译为双语', () => void job.start('translate')).title = '只向 GPT 发送字幕文本'
      button('导出字幕…', () => void exportSubtitles(next, href).catch(e => note(String(e))))
    }
    button('导入 SRT / VTT…', () => picker.click())
    button('本地识别 · Qwen', () => void job.start('qwen'))
    button('本地识别 · Whisper', () => void job.start('whisper'))
  })
  return () => {
    job.destroy()
    doc.removeEventListener('pointerdown', outside, true)
    card.removeEventListener('keydown', escape)
    for (const name of events) media.removeEventListener(name, sync)
    if (frame !== undefined) media.cancelVideoFrameCallback(frame)
    panel.remove()
    cc.remove()
    menu.remove()
  }
}
