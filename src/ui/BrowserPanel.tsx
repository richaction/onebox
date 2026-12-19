import { t } from '../i18n'
import { createEffect, createSignal, onSettled, Show } from 'solid-js'
import { browserAddress, sideBrowser, type BrowserBounds } from '../io/browser'
import PanelDivider from './PanelDivider'
import './browserPanel.css'

export type BrowserRequest = { url: string; id: number }

/** Toolbar icons on one 16px grid and stroke, so they line up (font glyphs each sit differently). */
const icons = {
  back: 'M10 3.5 5.5 8l4.5 4.5',
  forward: 'M6 3.5 10.5 8 6 12.5',
  reload: 'M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3v2.6H9.9',
  external: 'M9.5 3.5h3v3M12.5 3.5 7.5 8.5M11 9.5v2.5a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V5.5A.5.5 0 0 1 4 5h2.5',
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  source: 'M6 4.5 3 7.5l3 3M3 7.5h6.5a3 3 0 0 1 0 6H8',
}
function Icon(props: { name: keyof typeof icons }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"
    stroke-linecap="round" stroke-linejoin="round"><path d={icons[props.name]} /></svg>
}

/** App popups that may reach over the panel: menus, listboxes and popover cards. */
const POPUPS = '.onebox-popup, [role="menu"], [role="listbox"]'

/**
 * The side browser's chrome. The page itself is a native system web view that Rust lays over
 * `.browser-page`; this component keeps that view on the area's bounds and hides it while a
 * modal dialog is open, since a native view always draws above the app's own UI.
 */
export default function BrowserPanel(props: {
  request: BrowserRequest
  /** Text of the document link the page was opened from, when it still exists. */
  source?: string
  onSource: () => void
  onExternal: (url: string) => void
  onClose: () => void
  onResizing?: (resizing: boolean) => void
  onResizeBy?: (delta: number) => void
}) {
  // Filled by the request effect below, which also opens the first page.
  const [address, setAddress] = createSignal('')
  const [current, setCurrent] = createSignal('')
  const [title, setTitle] = createSignal('')
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal('')
  let page!: HTMLDivElement
  let field!: HTMLInputElement
  let disposed = false
  let opened = false

  const bounds = (): BrowserBounds => {
    const rect = page.getBoundingClientRect()
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
  }
  const fail = (reason: unknown) => { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)) }
  const open = (url: string) => {
    setError('')
    setLoading(true)
    setCurrent(url)
    setAddress(url)
    void sideBrowser.open(url, bounds()).then(() => { opened = true }, fail)
  }

  createEffect(() => props.request, (request) => { if (!disposed) open(request.url) })

  onSettled(() => {
    let frame = 0
    const place = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { if (opened && !disposed) void sideBrowser.bounds(bounds()).catch(() => {}) })
    }
    const resize = new ResizeObserver(place)
    resize.observe(page)
    window.addEventListener('resize', place)
    // A native view covers anything drawn over it, so step aside while a modal dialog is up or a
    // menu or popup reaches into the page. (Link cards keep clear of it on their own.)
    let covered = false
    const check = () => {
      const area = page.getBoundingClientRect()
      const overlaps = (element: Element) => {
        const rect = element.getBoundingClientRect()
        return rect.width > 0 && rect.right > area.left && rect.left < area.right && rect.bottom > area.top && rect.top < area.bottom
      }
      const hide = !!document.querySelector('dialog[open]') ||
        [...document.querySelectorAll(POPUPS)].some((element) => !page.contains(element) && overlaps(element))
      if (hide === covered) return
      covered = hide
      void sideBrowser.visible(!hide).catch(() => {})
    }
    let pending = 0
    const dialogs = new MutationObserver(() => {
      cancelAnimationFrame(pending)
      pending = requestAnimationFrame(check)
    })
    dialogs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'style', 'hidden'] })
    const listening = sideBrowser.events((event) => {
      if (disposed) return
      if (event.kind === 'title') {
        setTitle(event.title)
        return
      }
      setLoading(event.kind === 'loading')
      setCurrent(event.url)
      if (document.activeElement !== field) setAddress(event.url)
    })
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      cancelAnimationFrame(pending)
      resize.disconnect()
      window.removeEventListener('resize', place)
      dialogs.disconnect()
      void listening.then((stop) => stop())
      // Hidden, not destroyed: reopening keeps the page and its history.
      void sideBrowser.visible(false).catch(() => {})
    }
  })

  const go = () => {
    const url = browserAddress(address())
    if (!url) {
      setError(t('Enter an HTTP or HTTPS URL.'))
      return
    }
    open(url)
    field.blur()
  }

  return <aside class="browser-panel" aria-label={t('Browser sidebar')} data-activate-on-release>
    <Show when={props.onResizing && props.onResizeBy}>
      <PanelDivider label={t('Resize browser sidebar')} onResizing={(resizing) => props.onResizing?.(resizing)}
        onResizeBy={(delta) => props.onResizeBy?.(delta)} />
    </Show>
    <header class="browser-toolbar">
      <button type="button" aria-label={t('Back')} title={t('Back')} onClick={() => void sideBrowser.history(-1).catch(fail)}><Icon name="back" /></button>
      <button type="button" aria-label={t('Forward')} title={t('Forward')} onClick={() => void sideBrowser.history(1).catch(fail)}><Icon name="forward" /></button>
      <button type="button" aria-label={t('Reload')} title={t('Reload')} onClick={() => void sideBrowser.reload().catch(fail)}><Icon name="reload" /></button>
      <form class="browser-address" onSubmit={(event) => { event.preventDefault(); go() }}>
        <input ref={field} type="text" inputmode="url" spellcheck={false} aria-label={t('URL')} value={address()}
          onInput={(event) => setAddress(event.currentTarget.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            setAddress(current())
            field.blur()
          }} />
        <Show when={loading()}><span class="browser-loading" role="status" aria-label={t('Loading page')} /></Show>
      </form>
      <button type="button" aria-label={t('Open in default browser')} title={t('Open in default browser')} onClick={() => props.onExternal(current())}><Icon name="external" /></button>
      <button type="button" aria-label={t('Close browser sidebar')} title={t('Close')} onClick={() => props.onClose()}><Icon name="close" /></button>
    </header>
    <Show when={props.source}>{(source) =>
      <button type="button" class="browser-source" title={title() ? t('{0} · Return to link in document', title()) : t('Return to link in document')}
        onClick={() => props.onSource()}>
        <span>{t('From: ')}</span><b>{source()}</b><Icon name="source" />
      </button>
    }</Show>
    <Show when={error()}><p class="browser-error" role="alert">{error()}</p></Show>
    <div class="browser-page" ref={page} />
  </aside>
}
