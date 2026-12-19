import { t } from '../i18n'
import { translateTrack } from '../io/subtitleTranslation'
import type { Cue, Language } from './subtitleTimeline'
import { withEditorScrollPreserved } from './editorScroll'

export function editCaption(
  panel: HTMLElement, cue: Cue, language: Language, focus: Language,
  save: (value: Pick<Cue, 'zh' | 'en'>) => Promise<void>, close: () => void,
  offset = cue[focus].length,
) {
  const doc = panel.ownerDocument
  const form = doc.createElement('form')
  form.className = 'video-caption-edit'
  form.setAttribute('aria-label', t('Edit current caption'))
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
    field.title = key === language ? t('Original') : t('Translation')
    field.setAttribute('aria-label', t('{0} {1}', key === 'zh' ? t('Chinese') : t('English'), field.title))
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
  const translate = button(t('Retranslate line'), 'M2 5h13M8.5 2v3M12 5c-1 5-4 9-9 12M5 9c1 2 3 4 6 6M12 22l5-12 5 12M14 18h6')
  translate.hidden = !bilingual
  translate.title = language === 'en' ? t('Send only this English line to GPT to update the Chinese draft') : t('Send only this Chinese line to GPT to update the English draft')
  const cancel = button(t('Cancel'), 'M6 6l12 12M18 6 6 18')
  const submit = button(t('Save'), 'M4 12l5 5L20 6')
  submit.type = 'submit'
  form.append(tools, message)
  // WebKit reveals a selection made after focus even with preventScroll.
  fields[focus].setSelectionRange(offset, offset)
  withEditorScrollPreserved(panel, () => {
    panel.append(form)
    fields[focus].focus({ preventScroll: true })
  }, fields[focus])

  let translation: AbortController | undefined
  const lock = (busy: boolean) => {
    fields.zh.readOnly = fields.en.readOnly = translate.disabled = submit.disabled = busy
    cancel.disabled = busy && !translation
    cancel.title = translation ? t('Stop retranslating') : t('Cancel')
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
      message.textContent = t('Enter the original text first')
      return
    }
    const task = translation = new AbortController()
    lock(true)
    message.textContent = t('Translating with GPT…')
    try {
      const target = language === 'zh' ? 'en' : 'zh'
      const result = await translateTrack({ language, cues: [{ ...cue, [language]: text(language) }] }, task.signal, () => {})
      task.signal.throwIfAborted()
      fields[target].value = result.cues[0][target]
      fields[target].scrollTop = 0
      message.textContent = t('Translation ready. Save to apply.')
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
      message.textContent = t('Captions cannot be empty')
      return
    }
    lock(true)
    message.textContent = t('Saving…')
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
