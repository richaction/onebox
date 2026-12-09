import { createEffect, createSignal, onSettled, Show } from 'solid-js'
import { browserAddress, sideBrowser, type BrowserBounds } from '../io/browser'
import PanelDivider from './PanelDivider'
import './browserPanel.css'

export type BrowserRequest = { url: string; id: number }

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
      setError('请输入 http 或 https 网址。')
      return
    }
    open(url)
    field.blur()
  }

  return <aside class="browser-panel" aria-label="侧栏浏览器" data-activate-on-release>
    <Show when={props.onResizing && props.onResizeBy}>
      <PanelDivider label="调整正文与侧栏浏览器的分界" onResizing={(resizing) => props.onResizing?.(resizing)}
        onResizeBy={(delta) => props.onResizeBy?.(delta)} />
    </Show>
    <header class="browser-toolbar">
      <button type="button" aria-label="后退" title="后退" onClick={() => void sideBrowser.history(-1).catch(fail)}>‹</button>
      <button type="button" aria-label="前进" title="前进" onClick={() => void sideBrowser.history(1).catch(fail)}>›</button>
      <button type="button" aria-label="刷新" title="刷新" onClick={() => void sideBrowser.reload().catch(fail)}>⟳</button>
      <form class="browser-address" onSubmit={(event) => { event.preventDefault(); go() }}>
        <input ref={field} type="text" inputmode="url" spellcheck={false} aria-label="网址" value={address()}
          onInput={(event) => setAddress(event.currentTarget.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            setAddress(current())
            field.blur()
          }} />
        <Show when={loading()}><span class="browser-loading" role="status" aria-label="正在加载" /></Show>
      </form>
      <button type="button" aria-label="在默认浏览器打开" title="在默认浏览器打开" onClick={() => props.onExternal(current())}>↗</button>
      <button type="button" class="browser-close" aria-label="关闭侧栏浏览器" title="关闭" onClick={() => props.onClose()}>×</button>
    </header>
    <Show when={props.source}>{(source) =>
      <button type="button" class="browser-source" title={title() ? `${title()} · 回到文档中的链接` : '回到文档中的链接'}
        onClick={() => props.onSource()}>
        <span>来自：</span><b>{source()}</b><i aria-hidden="true">⤺</i>
      </button>
    }</Show>
    <Show when={error()}><p class="browser-error" role="alert">{error()}</p></Show>
    <div class="browser-page" ref={page} />
  </aside>
}
