import { t } from '../i18n'
import { createSignal, onSettled, Show, untrack } from 'solid-js'
import { localPage } from '../io/browser'
import { followPage, pageBounds } from './nativePage'
import PreviewLoading from './PreviewLoading'
import './browserPanel.css'

/** One after the other: the end of a page must not take away the one that follows it. */
let work: Promise<unknown> = Promise.resolve()

/** A local HTML file that runs with its scripts, in a native web view laid over this area. */
export default function LocalPage(props: { path: string }) {
  const path = untrack(() => props.path)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal('')
  let page!: HTMLDivElement
  onSettled(() => {
    let disposed = false
    let opened = false
    const leave = followPage(page, localPage, () => opened && !disposed)
    const listening = localPage.events(event => { if (!disposed && event.kind === 'loaded') setLoading(false) })
    work = work.then(async () => {
      if (disposed) return
      await localPage.open(path, pageBounds(page))
      opened = true
    }).catch(reason => {
      if (disposed) return
      setLoading(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => {
      disposed = true
      leave()
      void listening.then(stop => stop(), () => {})
      work = work.then(() => opened ? localPage.close() : undefined).catch(() => {})
    }
  })
  return <div class="browser-page local-page" ref={page}>
    <Show when={error()} fallback={<Show when={loading()}><PreviewLoading label={t('Loading page')} /></Show>}>{text => <p class="browser-error" role="alert">{text()}</p>}</Show>
  </div>
}
