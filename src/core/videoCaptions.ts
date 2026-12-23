import type { VideoActions } from './attachmentLinks'
import { t } from '../i18n'
import { activeCue, type Language, type Track } from './subtitleTimeline'
import { editCaption } from './captionEdit'
import { exportSubtitles, watchSubtitles } from '../io/videoSubtitles'
import './videoCaptions.css'

type Mode = 'off' | 'zh' | 'en' | 'both'

export function attachCaptions(card: HTMLElement, media: HTMLVideoElement, path: string, href: string,
  mediaActions?: VideoActions) {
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
  const menu = doc.createElement('div')
  menu.className = 'video-cc-menu'
  menu.setAttribute('aria-label', t('Captions'))
  menu.hidden = panel.hidden = top.hidden = true
  card.append(panel, menu)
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
    paint(media.currentTime, true)
    sync()
  }
  let closeEditorMenu: (() => void) | undefined
  let disposed = false
  let exporting = false
  const preview = doc.createElement('div')
  preview.className = 'video-preview-menu block-menu'
  const captions = doc.createElement('button')
  captions.type = 'button'
  captions.className = 'block-menu-item'
  captions.textContent = t('Captions')
  captions.setAttribute('aria-haspopup', 'menu')
  const exportItem = doc.createElement('button')
  exportItem.type = 'button'
  exportItem.className = 'block-menu-item'
  exportItem.textContent = t('Export')
  const copyItem = doc.createElement('button')
  copyItem.type = 'button'
  copyItem.className = 'block-menu-item'
  copyItem.textContent = t('Merge and copy')
  const close = () => {
    menu.hidden = true
    preview.remove()
    closeEditorMenu?.()
  }
  const canExport = () => !disposed && !busy && !editing
  function exportVideo() {
    if (!canExport()) return
    close()
    media.pause()
    void job.start({ kind: 'export', mode: mode === 'off' ? 'both' : mode, shift })
  }
  function copyMerged() {
    if (!canExport() || !track) return
    close()
    media.pause()
    void job.start({ kind: 'copy', mode: mode === 'off' ? 'both' : mode, shift, node: mediaActions?.block?.() })
  }
  function updateExportAction() {
    if (mediaActions) {
      mediaActions.exportVideo = canExport() ? exportVideo : undefined
      mediaActions.copyMerged = canExport() && track ? copyMerged : undefined
      mediaActions.captions = editing || exporting ? undefined : (host, dismiss) => {
        if (disposed) return () => {}
        closeEditorMenu = dismiss
        host.append(menu)
        menu.hidden = false
        return () => {
          closeEditorMenu = undefined
          menu.hidden = true
          menu.querySelector('.highlighted')?.classList.remove('highlighted')
          if (!disposed) card.append(menu)
        }
      }
    }
    exportItem.disabled = !canExport()
  }
  // Expanded previews live inside a modal, outside the editor's block menu.
  function openPreviewMenu(event: MouseEvent) {
    if (disposed || editing || exporting || !(event.target instanceof Element) ||
        event.target.closest('button, textarea, .video-cc-menu')) return
    event.preventDefault()
    event.stopPropagation()
    close()
    preview.replaceChildren(captions)
    if (canExport()) {
      exportItem.textContent = track ? t('Merge and export') : t('Export')
      preview.append(exportItem)
      if (track) preview.append(copyItem)
    }
    card.append(preview)
    captions.setAttribute('aria-expanded', 'false')
    const rect = card.getBoundingClientRect()
    const x = Math.max(0, Math.min(event.clientX - rect.left, rect.width - preview.offsetWidth))
    const y = Math.max(0, Math.min(event.clientY - rect.top, rect.height - preview.offsetHeight))
    preview.style.left = x + 'px'
    preview.style.top = y + 'px'
    captions.onclick = captions.onpointerenter = () => {
      menu.hidden = false
      captions.setAttribute('aria-expanded', 'true')
      const room = doc.documentElement.clientWidth - rect.left
      const right = x + preview.offsetWidth
      const left = right + menu.offsetWidth <= room ? right : x - menu.offsetWidth
      menu.style.left = Math.max(4 - rect.left, Math.min(left, room - menu.offsetWidth - 4)) + 'px'
      menu.style.top = Math.max(4 - rect.top, Math.min(y, doc.documentElement.clientHeight - rect.top - menu.offsetHeight - 4)) + 'px'
    }
    captions.focus({ preventScroll: true })
  }
  exportItem.onpointerenter = copyItem.onpointerenter = () => {
    menu.hidden = true
    captions.setAttribute('aria-expanded', 'false')
  }
  exportItem.onclick = exportVideo
  copyItem.onclick = copyMerged
  const outside = (e: Event) => {
    if (preview.parentNode && !e.composedPath().includes(preview) && !e.composedPath().includes(menu)) close()
  }
  if (!mediaActions) {
    card.addEventListener('contextmenu', openPreviewMenu, true)
    doc.addEventListener('pointerdown', outside, true)
  }
  function edit(language: Language, offset?: number) {
    const cue = previous
    if (!track || !cue?.[language] || editing || busy) return
    media.pause()
    close()
    editing = editCaption(panel, cue, track.language, language, text => job.edit(cue, text), () => {
      if (!editing) return
      editing()
      editing = undefined
      updateExportAction()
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
    if (!preview.parentNode) return
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      close()
    } else if (e.key === 'ArrowRight' && e.target === captions) {
      e.preventDefault()
      captions.click()
      menu.querySelector('button')?.focus()
    }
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
    item.dataset.activateOnRelease = ''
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
    exporting = state.videoExport === 'active'
    updateExportAction()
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
      updateExportAction()
      zh.title = next?.language === 'zh' ? t('Double-click to edit original') : t('Double-click to edit translation')
      en.title = next?.language === 'en' ? t('Double-click to edit original') : t('Double-click to edit translation')
      select(keepMode ? mode : dual ? 'both' : next?.language ?? 'off')
    }
    dismiss()
    menu.replaceChildren()
    if (state.videoExport) {
      close()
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
      status.textContent = state.error ?? ({ done: t('Video exported'), copied: t('Copied. Paste it into a document or gallery.'),
        cancelled: t('Cancelled'), failed: '', active: '' })[state.videoExport]
      if (!state.error) dismissTimer = setTimeout(dismiss, 3200)
    } else if (state.error) note(state.error)
    if (next) {
      const options = { off: t('Captions off'), zh: t('Chinese'), en: 'English', both: t('Chinese and English') }
      for (const key of Object.keys(options) as Mode[]) {
        if (!dual && key !== 'off' && key !== next.language) continue
        button(options[key], () => {
          select(key)
          for (const el of menu.querySelectorAll('[aria-pressed]')) el.setAttribute('aria-pressed', String(el.textContent === options[key]))
          close()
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
    if (mediaActions) {
      mediaActions.exportVideo = mediaActions.copyMerged = undefined
      mediaActions.captions = undefined
    }
    close()
    card.removeEventListener('contextmenu', openPreviewMenu, true)
    doc.removeEventListener('pointerdown', outside, true)
    card.removeEventListener('keydown', escape)
    for (const name of events) media.removeEventListener(name, sync)
    if (frame !== undefined) media.cancelVideoFrameCallback(frame)
    top.remove()
    panel.remove()
    menu.remove()
  }
}
