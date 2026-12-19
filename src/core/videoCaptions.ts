import { t } from '../i18n'
import { activeCue, type Language, type Track } from './subtitleTimeline'
import { editCaption } from './captionEdit'
import { exportSubtitles, watchSubtitles } from '../io/videoSubtitles'
import './videoCaptions.css'

type Mode = 'off' | 'zh' | 'en' | 'both'

export function attachCaptions(card: HTMLElement, media: HTMLVideoElement, path: string, href: string,
  mediaActions?: { exportVideo?: () => void }) {
  const doc = card.ownerDocument
  const top = doc.createElement('div')
  top.className = 'video-letterbox'
  top.setAttribute('aria-hidden', 'true')
  card.prepend(top)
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
  cc.setAttribute('aria-label', t('Captions'))
  cc.setAttribute('aria-expanded', 'false')
  const menu = doc.createElement('div')
  menu.className = 'video-cc-menu'
  menu.hidden = panel.hidden = top.hidden = true
  card.append(panel, cc, menu)
  let track: Track | undefined
  let mode: Mode = 'off'
  let shift = 0
  let frame: number | undefined
  let previous: ReturnType<typeof activeCue>
  let editing: (() => void) | undefined
  let busy = false
  const paint = (seconds = media.currentTime, force = false) => {
    if (editing) return
    const cue = track && mode !== 'off' ? activeCue(track.cues, seconds - shift / 1000) : undefined
    if (!force && previous === cue) return
    previous = cue
    zh.textContent = mode === 'en' ? '' : cue?.zh ?? ''
    en.textContent = mode === 'zh' ? '' : cue?.en ?? ''
    for (const line of [zh, en]) line.tabIndex = line.textContent ? 0 : -1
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
    top.hidden = panel.hidden = mode === 'off'
    panel.dataset.mode = value
    cc.dataset.active = String(!panel.hidden)
    paint(media.currentTime, true)
    sync()
  }
  const toggle = (open: boolean) => {
    menu.hidden = !open
    cc.setAttribute('aria-expanded', String(open))
  }
  const exportItem = doc.createElement('button')
  exportItem.type = 'button'
  exportItem.className = 'video-export-item'
  exportItem.textContent = t('Export')
  let disposed = false
  const canExport = () => !disposed && !busy && !editing
  function exportVideo() {
    exportItem.remove()
    if (!canExport()) return
    toggle(false)
    media.pause()
    void job.start({ kind: 'export', mode: mode === 'off' ? 'both' : mode, shift })
  }
  function updateExportAction() {
    const available = canExport()
    if (mediaActions) mediaActions.exportVideo = available ? exportVideo : undefined
    if (!available) exportItem.remove()
  }
  // Expanded gallery previews live in a dialog outside the editor's block menu.
  function openExportMenu(event: MouseEvent) {
    if (!canExport() || !(event.target instanceof Element) || event.target.closest('button, textarea, .video-cc-menu')) return
    event.preventDefault()
    event.stopPropagation()
    toggle(false)
    card.append(exportItem)
    const rect = card.getBoundingClientRect()
    exportItem.style.left = Math.max(0, Math.min(event.clientX - rect.left, rect.width - exportItem.offsetWidth)) + 'px'
    exportItem.style.top = Math.max(0, Math.min(event.clientY - rect.top, rect.height - exportItem.offsetHeight)) + 'px'
    exportItem.focus({ preventScroll: true })
  }
  exportItem.onmousedown = event => event.preventDefault()
  exportItem.onclick = exportVideo
  // The player can regain focus as WebKit finishes the secondary click.
  exportItem.onkeydown = event => { if (event.key === 'Tab') exportItem.remove() }
  if (!mediaActions) card.addEventListener('contextmenu', openExportMenu, true)
  const outside = (e: Event) => {
    if (exportItem.parentNode && !e.composedPath().includes(exportItem)) exportItem.remove()
    if (!menu.hidden && !e.composedPath().includes(menu) && !e.composedPath().includes(cc)) toggle(false)
  }
  doc.addEventListener('pointerdown', outside, true)
  cc.onclick = () => toggle(!!menu.hidden)
  function edit(language: Language, offset?: number) {
    const cue = previous
    if (!track || !cue?.[language] || editing || busy) return
    media.pause()
    toggle(false)
    cc.disabled = true
    editing = editCaption(panel, cue, track.language, language, text => job.edit(cue, text), () => {
      if (!editing) return
      editing()
      editing = undefined
      updateExportAction()
      cc.disabled = false
      paint(media.currentTime, true)
    }, offset)
    updateExportAction()
  }
  for (const [line, language] of [[zh, 'zh'], [en, 'en']] as const) {
    // Keep the focusable preview from scrolling into view before the double-click.
    line.onmousedown = event => { if (event.button === 0) event.preventDefault() }
    line.ondblclick = event => {
      event.preventDefault()
      // Hit-test the displayed text before the inline controls change its wrapping.
      const { clientX: x, clientY: y } = event
      const caret = doc.caretPositionFromPoint?.(x, y)
      const range = caret ? undefined : doc.caretRangeFromPoint?.(x, y)
      const node = caret?.offsetNode ?? range?.startContainer
      edit(language, node === line.firstChild ? caret?.offset ?? range?.startOffset : undefined)
    }
    line.onkeydown = event => {
      if (event.key !== 'Enter' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      edit(language)
    }
  }
  const escape = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && exportItem.parentNode) {
      e.preventDefault()
      e.stopPropagation()
      exportItem.remove()
      return
    }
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
  const progressRow = doc.createElement('div')
  progressRow.className = 'video-cc-job'
  const status = doc.createElement('span')
  status.setAttribute('role', 'status')
  const meter = doc.createElement('progress')
  let dismissTimer: ReturnType<typeof setTimeout> | undefined
  const stop = doc.createElement('button')
  stop.type = 'button'
  const dismiss = () => {
    clearTimeout(dismissTimer)
    progressRow.remove()
    progressRow.classList.remove('video-export-status')
  }
  stop.onclick = () => {
    if (!busy) return dismiss()
    stop.disabled = true
    status.textContent = t('Cancelling export…')
    job.cancel()
  }
  const job = watchSubtitles({ document: path, href }, state => {
    const next = state.track
    const changed = next !== track
    busy = !!state.progress
    updateExportAction()
    cc.disabled = !!editing || state.videoExport === 'active'
    cc.textContent = state.progress && !state.videoExport ? '…' : 'CC'
    cc.title = state.progress ?? t('Captions')
    if (state.progress) {
      status.textContent = state.progress
      meter.setAttribute('aria-label', state.progress)
      if (state.fraction === undefined) meter.removeAttribute('value')
      else meter.value = state.fraction
      // Keep focus on Cancel and preserve the bar transition between streamed lines.
      if (!changed && progressRow.parentNode === (state.videoExport ? card : menu)) return
    }
    const dual = next?.cues.every(c => c.en && c.zh)
    if (changed) {
      const keepMode = state.edited && track !== undefined
      track = next
      zh.title = next?.language === 'zh' ? t('Double-click to edit original') : t('Double-click to edit translation')
      en.title = next?.language === 'en' ? t('Double-click to edit original') : t('Double-click to edit translation')
      select(keepMode ? mode : dual ? 'both' : next?.language ?? 'off')
    }
    dismiss()
    menu.replaceChildren()
    if (state.videoExport) {
      toggle(false)
      progressRow.classList.add('video-export-status')
      progressRow.dataset.state = state.videoExport
      stop.disabled = false
      stop.textContent = busy ? t('Cancel') : t('Close')
      progressRow.replaceChildren(status, stop)
      card.append(progressRow)
      if (busy) {
        progressRow.append(meter)
        return
      }
      status.textContent = state.error ?? (state.videoExport === 'done' ? t('Video exported') : t('Video export cancelled'))
      if (!state.error) dismissTimer = setTimeout(dismiss, 3200)
    } else if (state.error) note(state.error)
    if (next) {
      const options = { off: t('Captions off'), zh: t('Chinese'), en: 'English', both: t('Chinese and English') }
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
      progressRow.replaceChildren(status, button(t('Cancel'), () => job.cancel()), meter)
      menu.append(progressRow)
      return
    }
    if (!next) {
      button(t('Generate bilingual captions · GPT'), () => void job.start('bilingual')).title = t('Uses Whisper if installed, then Qwen. Only caption text goes to GPT.')
    } else {
      button(dual ? t('Retranslate with GPT') : t('Translate with GPT'), () => void job.start('translate')).title = t('Only caption text goes to GPT')
      button(t('Export captions…'), () => void exportSubtitles(next, href).catch(e => note(String(e))))
    }
    button(t('Import SRT / VTT…'), () => picker.click())
    button(t('Local transcription · Whisper'), () => void job.start('whisper')).title = t('Whisper Small · Multilingual · About 198 MB')
    button(t('Local transcription · Qwen'), () => void job.start('qwen'))
  })
  return () => {
    disposed = true
    editing?.()
    editing = undefined
    job.destroy()
    track = undefined
    dismiss()
    if (mediaActions) mediaActions.exportVideo = undefined
    exportItem.remove()
    card.removeEventListener('contextmenu', openExportMenu, true)
    doc.removeEventListener('pointerdown', outside, true)
    card.removeEventListener('keydown', escape)
    for (const name of events) media.removeEventListener(name, sync)
    if (frame !== undefined) media.cancelVideoFrameCallback(frame)
    top.remove()
    panel.remove()
    cc.remove()
    menu.remove()
  }
}
