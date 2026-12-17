import { translateTrack } from '../io/subtitleTranslation'
import type { Cue, Language } from './subtitleTimeline'
import { withEditorScrollPreserved } from './editorScroll'

function placeCaretOnPress(field: HTMLTextAreaElement) {
  let composing = false
  field.addEventListener('compositionstart', () => { composing = true })
  field.addEventListener('compositionend', () => { composing = false })
  field.onpointerdown = event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !event.isPrimary || event.defaultPrevented ||
        event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || composing || field.readOnly) return
    if (!field.closest('[data-fullscreen]')) return
    // WKWebView can delay the compatibility mouse events in fullscreen. The
    // native hit test accounts for wrapping, scrolling and variable-width text.
    const doc = field.ownerDocument
    const hit = doc.caretPositionFromPoint?.(event.clientX, event.clientY)
    if (hit?.offsetNode !== field) return
    field.setSelectionRange(hit.offset, hit.offset)
    if (doc.activeElement !== field) field.focus({ preventScroll: true })
    // Leave the native press intact for dragging and multi-click selection.
  }
}

export function editCaption(
  panel: HTMLElement, cue: Cue, language: Language, focus: Language,
  save: (value: Pick<Cue, 'zh' | 'en'>) => Promise<void>, close: () => void,
  offset = cue[focus].length,
) {
  const doc = panel.ownerDocument
  const form = doc.createElement('form')
  form.className = 'video-caption-edit'
  form.setAttribute('aria-label', '修改当前字幕')
  const fields = { zh: doc.createElement('textarea'), en: doc.createElement('textarea') }
  const bilingual = panel.dataset.mode === 'both'
  for (const key of ['zh', 'en'] as const) {
    if (!cue[key]) continue
    const field = fields[key]
    field.value = cue[key]
    if (!bilingual && key !== focus) continue
    field.rows = 1
    field.spellcheck = false
    field.setAttribute('autocorrect', 'off')
    field.lang = key === 'zh' ? 'zh-CN' : 'en'
    field.title = key === language ? '原文' : '译文'
    field.setAttribute('aria-label', (key === 'zh' ? '中文' : '英文') + field.title)
    placeCaretOnPress(field)
    // Keep the original line wrapping in flow. Draft text scrolls inside that space.
    const row = doc.createElement('div')
    row.lang = field.lang
    const original = doc.createElement('span')
    original.textContent = cue[key]
    row.append(original, field)
    form.append(row)
  }
  const tools = doc.createElement('div')
  tools.className = 'video-caption-actions'
  const message = doc.createElement('span')
  message.setAttribute('role', 'status')
  const button = (label: string, d: string) => {
    const el = doc.createElement('button')
    el.type = 'button'
    el.title = label
    el.setAttribute('aria-label', label)
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const path = doc.createElementNS(svg.namespaceURI!, 'path')
    path.setAttribute('d', d)
    svg.append(path)
    el.append(svg)
    tools.append(el)
    return el
  }
  const translate = button('重译这一句', 'M2 5h13M8.5 2v3M12 5c-1 5-4 9-9 12M5 9c1 2 3 4 6 6M12 22l5-12 5 12M14 18h6')
  translate.hidden = !bilingual
  translate.title = language === 'en' ? '重译这一句 · 仅将这句英文发给 GPT，更新中文草稿' : '重译这一句 · 仅将这句中文发给 GPT，更新英文草稿'
  const cancel = button('取消', 'M6 6l12 12M18 6 6 18')
  const submit = button('保存', 'M4 12l5 5L20 6')
  submit.type = 'submit'
  form.append(tools, message)
  // WebKit reveals a selection made after focus even with preventScroll.
  fields[focus].setSelectionRange(offset, offset)
  const mount = () => {
    panel.append(form)
    fields[focus].focus({ preventScroll: true })
  }
  if (panel.parentElement?.hasAttribute('data-fullscreen')) mount()
  else withEditorScrollPreserved(panel, mount, fields[focus])

  let translation: AbortController | undefined
  const lock = (busy: boolean) => {
    fields.zh.readOnly = fields.en.readOnly = translate.disabled = submit.disabled = busy
    cancel.disabled = busy && !translation
    cancel.title = translation ? '停止重译' : '取消'
    cancel.setAttribute('aria-label', cancel.title)
  }
  const text = (key: Language) => fields[key].value.trim().replace(/[\r\n]+/g, ' ')
  const exit = () => {
    if (translation) translation.abort()
    else if (!submit.disabled) close()
  }
  cancel.onclick = exit
  translate.onclick = async () => {
    if (!text(language)) {
      message.textContent = '请先填写原文'
      return
    }
    const task = translation = new AbortController()
    lock(true)
    message.textContent = 'GPT 翻译中…'
    try {
      const target = language === 'zh' ? 'en' : 'zh'
      const result = await translateTrack({ language, cues: [{ ...cue, [language]: text(language) }] }, task.signal, () => {})
      task.signal.throwIfAborted()
      fields[target].value = result.cues[0][target]
      fields[target].scrollTop = 0
      message.textContent = '已重译，保存后生效'
    } catch (err) {
      message.textContent = task.signal.aborted ? '' : err instanceof Error ? err.message : String(err)
    } finally {
      translation = undefined
      lock(false)
    }
  }
  const commit = async () => {
    if (submit.disabled) return
    const value = { zh: text('zh'), en: text('en') }
    if ((cue.zh && !value.zh) || (cue.en && !value.en)) {
      message.textContent = '字幕不能为空'
      return
    }
    lock(true)
    message.textContent = '正在保存…'
    try {
      await save(value)
      close()
    } catch (err) {
      lock(false)
      message.textContent = err instanceof Error ? err.message : String(err)
    }
  }
  form.onsubmit = event => { event.preventDefault(); void commit() }
  form.onkeydown = event => {
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      exit()
    } else if (event.key === 'Enter' && event.target instanceof HTMLTextAreaElement) {
      event.preventDefault()
      void commit()
    }
  }
  return () => {
    translation?.abort()
    form.remove()
  }
}
