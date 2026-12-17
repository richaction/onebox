import { translateTrack } from '../io/subtitleTranslation'
import type { Cue, Language } from './subtitleTimeline'

export function editCaption(
  panel: HTMLElement, cue: Cue, language: Language, focus: Language,
  save: (value: Pick<Cue, 'zh' | 'en'>) => Promise<void>, close: () => void,
) {
  const doc = panel.ownerDocument
  const form = doc.createElement('form')
  form.className = 'video-caption-edit'
  form.setAttribute('aria-label', '修改当前字幕')
  const fields = { zh: doc.createElement('textarea'), en: doc.createElement('textarea') }
  const fit = (input: HTMLTextAreaElement) => {
    input.style.height = 'auto'
    input.style.height = input.scrollHeight + 2 + 'px'
  }
  for (const key of ['zh', 'en'] as const) {
    if (!cue[key]) continue
    const field = fields[key]
    field.rows = 1
    field.lang = key === 'zh' ? 'zh-CN' : 'en'
    field.setAttribute('aria-label', key === 'zh' ? '中文字幕' : '英文字幕')
    field.value = cue[key]
    field.oninput = () => fit(field)
    form.append(field)
  }
  const tools = doc.createElement('div')
  const message = doc.createElement('span')
  message.setAttribute('role', 'status')
  tools.append(message)
  const button = (label: string) => {
    const el = doc.createElement('button')
    el.type = 'button'
    el.textContent = label
    tools.append(el)
    return el
  }
  const translate = button('重译这一句')
  translate.hidden = !cue.en || !cue.zh
  translate.title = language === 'en' ? '仅将这句英文发给 GPT，更新中文草稿' : '仅将这句中文发给 GPT，更新英文草稿'
  const cancel = button('取消')
  const submit = button('保存')
  submit.type = 'submit'
  form.append(tools)
  panel.replaceChildren(form)
  fields[focus].focus({ preventScroll: true })
  fields[focus].select()
  for (const field of Object.values(fields)) if (field.parentElement) fit(field)

  let translation: AbortController | undefined
  const lock = (busy: boolean) => {
    fields.zh.readOnly = fields.en.readOnly = translate.disabled = submit.disabled = busy
    cancel.disabled = busy && !translation
    cancel.textContent = translation ? '停止重译' : '取消'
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
      fit(fields[target])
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
  return () => translation?.abort()
}
