import { t } from '../i18n'
import { createGalleryComposer } from '../export/wechatGalleryCache'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { Node as DocNode } from '@tiptap/pm/model'
import { save } from '@tauri-apps/plugin-dialog'
import { downloadDir, join } from '@tauri-apps/api/path'
import { invoke } from '../io/invoke'
import { desktopAttachments } from '../io/tauri'
import { prepareWechat, renderWechat, wechatImagePng, wechatThemes, type WechatTheme } from '../export/wechat'
import { skillFile, themeLibrary } from '../export/gzh'
import WechatPaper from './WechatPaper'
import WechatThemePicker from './WechatThemePicker'
import PanelDivider from './PanelDivider'
import './wechatPreview.css'

const themeKey = 'onebox.wechat.theme'
function lastTheme() {
  try { return wechatThemes.find(theme => theme.id === localStorage.getItem(themeKey)) ?? wechatThemes[0] }
  catch { return wechatThemes[0] }
}

export default function WechatPreview(props: {
  doc: DocNode
  path: string
  close: () => void
  onResizing?: (resizing: boolean) => void
  onResizeBy?: (delta: number) => void
}) {
  const [theme, setTheme] = createSignal<WechatTheme>(lastTheme())
  const [prepared, setPrepared] = createSignal<{ doc: DocNode; path: string; body: HTMLElement }>()
  const [error, setError] = createSignal('')
  const [status, setStatus] = createSignal('')
  const [retry, setRetry] = createSignal(0)
  const [copying, setCopying] = createSignal(false)
  const [rules, setRules] = createSignal<{ id: string; library: string; index: string }>()
  const [ruleError, setRuleError] = createSignal('')
  createEffect(() => [theme(), retry()] as const, ([choice]) => {
    setRuleError('')
    let active = true
    void Promise.all([themeLibrary(choice.id), skillFile('references/theme-index.md')]).then(([library, index]) => {
      if (active) setRules({ id: choice.id, library, index })
    }).catch(e => { if (active) setRuleError(String(e)) })
    return () => { active = false }
  })
  createEffect(() => status(), value => {
    if (!value) return
    const timer = window.setTimeout(() => setStatus(''), 4500)
    return () => window.clearTimeout(timer)
  })
  let pictureMenu: HTMLDetailsElement | undefined
  const composeGallery = createGalleryComposer()
  let preview!: HTMLElement
  let closeButton!: HTMLButtonElement
  onSettled(() => { closeButton.focus({ preventScroll: true }) })
  createEffect(() => [props.doc, props.path, retry()] as const, ([doc, path]) => {
    let active = true
    const controller = new AbortController()
    setError('')
    setStatus('')
    const timer = window.setTimeout(async () => {
      try {
        const body = await prepareWechat(doc, path, href => desktopAttachments.readImage(path, href), composeGallery, controller.signal)
        if (active) setPrepared({ doc, path, body })
      } catch (e) { if (active) setError(e instanceof Error ? e.message : String(e)) }
    }, 220)
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  })
  const html = createMemo(() => {
    const current = prepared()
    const choice = theme()
    const loaded = rules()
    if (!current || loaded?.id !== choice.id) return ''
    return renderWechat(current.body, choice, loaded)
  })
  const ready = () => prepared()?.doc === props.doc && prepared()?.path === props.path && !!html() && !error() && !ruleError()
  const images = createMemo(() => [...(prepared()?.body.querySelectorAll('img') ?? [])].filter(img => img.src.startsWith('data:')))
  async function savePicture(img: HTMLImageElement, index: number) {
    if (!ready() || copying()) return
    setCopying(true)
    setStatus('')
    try {
      const blob = await (await fetch(img.src)).blob()
      const format = blob.type.split('/')[1]?.split(';')[0]
      const ext = format === 'jpeg' ? 'jpg' : format
      if (!ext || !/^[a-z0-9]+$/.test(ext)) throw new Error(t('Unrecognized image format'))
      const label = (img.alt || t('Illustration')).replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').trim().slice(0, 64)
      const filename = String(index + 1).padStart(2, '0') + '-' + label + '.' + ext
      const downloads = await downloadDir().catch(() => undefined)
      const path = await save({ defaultPath: downloads ? await join(downloads, filename) : filename,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }] })
      if (!path) return
      await invoke('plugin:fs|write_file', await blob.arrayBuffer(), { headers: { path: encodeURIComponent(path) } })
      setStatus(t('Image saved. You can insert it in your WeChat draft.'))
    } catch (e) { setStatus(t('Save failed · ') + (e instanceof Error ? e.message : String(e))) }
    finally { setCopying(false) }
  }
  function choose(value: WechatTheme) {
    setTheme(value)
    setStatus('')
    try { localStorage.setItem(themeKey, value.id) } catch { /* The theme still applies for this session. */ }
  }
  async function copy(image?: HTMLImageElement) {
    if (!ready() || copying()) return
    setCopying(true)
    setStatus('')
    try {
      if (image) await desktopAttachments.copyImage(await wechatImagePng(image.src))
      else await invoke('copy_wechat_article', { html: preview.innerHTML, text: preview.innerText })
      setStatus(image ? t('Image copied') : t('Article copied. Paste it into a WeChat draft.'))
    } catch (e) { setStatus(t('Copy failed · ') + (e instanceof Error ? e.message : String(e))) }
    finally { setCopying(false) }
  }
  return <aside class="wechat-panel" aria-label={t('WeChat preview')} data-activate-on-release
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); props.close() } }}>
    <Show when={props.onResizing && props.onResizeBy}>
      <PanelDivider label={t('Resize WeChat preview')} onResizing={(resizing) => props.onResizing?.(resizing)}
        onResizeBy={(delta) => props.onResizeBy?.(delta)} />
    </Show>
    <header>
      <h2>{t('WeChat preview')}</h2>
      <WechatThemePicker theme={theme()} choose={choose} />
      <div class="wechat-copy-group">
        <button class="wechat-copy" type="button" disabled={!ready() || copying()} onClick={() => {
          if (pictureMenu) pictureMenu.open = false
          void copy()
        }}>{t('Copy article')}</button>
      <Show when={ready() && images().length > 0}><details class="wechat-images" ref={el => { pictureMenu = el }}
        onFocusOut={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false }}
        onKeyDown={e => { if (e.key === 'Escape' && e.currentTarget.open) {
          e.stopPropagation()
          e.currentTarget.open = false
          e.currentTarget.querySelector('summary')?.focus()
        } }}>
        <summary aria-label={t('Local images')} title={t('Copy or save images separately')}>▾</summary>
        <div><p>{t('If images are missing after pasting, paste each image in place or save it and use WeChat’s image tool. Save animated images first.')}</p>
          <For each={images()}>{(img, i) => <div class="wechat-picture">
            <img src={img.src} alt="" loading="lazy" />
            <span title={img.alt}>{t('Fig. ')} {i() + 1}{img.alt && ' · ' + img.alt}</span>
            <button type="button" disabled={copying()} onClick={() => void copy(img)}>{t('Copy')}</button>
            <button type="button" disabled={copying()} onClick={() => void savePicture(img, i())}>{t('Save')}</button>
          </div>}</For>
        </div>
      </details></Show>
      </div>
      <button class="wechat-close" ref={closeButton} type="button" aria-label={t('Close WeChat preview')} onClick={props.close}>×</button>
    </header>
    <div class="wechat-scroll">
      <Show when={ready() && prepared()?.body.querySelector('[data-onebox-unmerged]')}>
        <p role="status">{t('Some groups kept their individual images because they were animated, unreadable or too large to combine.')}</p>
      </Show>
      <Show when={status()}>{message => <p class="wechat-feedback" role="status">{message()}</p>}</Show>
      <Show when={error() || ruleError()}>{message => <p role="alert">{message()} <button type="button" onClick={() => setRetry(n => n + 1)}>{t('Retry')}</button></p>}</Show>
      <Show when={!error() && !ruleError() && html()} fallback={!error() && !ruleError() && <p role="status">{t('Formatting…')}</p>}>
        <WechatPaper html={html()} busy={!ready()} content={body => { preview = body }} />
      </Show>
    </div>

  </aside>
}
