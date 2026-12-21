import { createSignal, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { siteSearch, type Site } from '../io/siteSearch'

type Attempt = { site: Site; query: string; finish: (ok: boolean) => void }

// The native sign-in view shares the website store with both search entry points.
// Resolve only once the native overlay has been removed, before restarting a query.
export function createSiteLogin() {
  const [attempt, setAttempt] = createSignal<Attempt>()
  let current: Attempt | undefined
  const connect = (site: Site, query: string, signal?: AbortSignal) => new Promise<boolean>(resolve => {
    if (current || signal?.aborted) return resolve(false)
    const abort = () => request.finish(false)
    const request: Attempt = { site, query, finish(ok) {
      if (request !== current) return
      current = undefined
      signal?.removeEventListener('abort', abort)
      setAttempt(undefined)
      void siteSearch.frame(undefined, 'login').catch(() => {}).then(() => resolve(ok))
    } }
    current = request
    signal?.addEventListener('abort', abort, { once: true })
    setAttempt(request)
  })
  onCleanup(() => current?.finish(false))
  const Login = (props: { cancelLabel?: string }) => <Show when={attempt()} keyed>
    {request => <SiteLogin {...request} cancelLabel={props.cancelLabel} />}
  </Show>
  return { connect, Login }
}

function SiteLogin(props: Attempt & { cancelLabel?: string }) {
  let dialog!: HTMLDialogElement
  let page!: HTMLDivElement
  onSettled(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const bounds = () => {
      const { x, y, width, height } = page.getBoundingClientRect()
      return { x, y, width, height }
    }
    const place = () => { if (!stopped) void siteSearch.frame(bounds()).catch(() => {}) }
    const resize = new ResizeObserver(place)
    const poll = async () => {
      if (stopped) return
      try {
        const raw = await siteSearch.poll('login')
        if (stopped) return
        if (raw && JSON.parse(raw).status === 'connected') return props.finish(true)
        timer = setTimeout(poll, 300)
      } catch { props.finish(false) }
    }
    dialog.showModal()
    resize.observe(page)
    window.addEventListener('resize', place)
    void siteSearch.start(props.site, props.query, bounds()).then(poll, () => props.finish(false))
    return () => {
      stopped = true
      clearTimeout(timer)
      resize.disconnect()
      window.removeEventListener('resize', place)
      dialog.close()
    }
  })
  return <dialog class="source-login" ref={dialog} onCancel={event => { event.preventDefault(); props.finish(false) }}>
    <div class="source-actions">
      <button onClick={() => props.finish(false)}>{props.cancelLabel ?? t('Cancel')}</button>
      <strong>{props.site === 'x' ? 'x.com' : t('Scan with Zhihu') + ' · www.zhihu.com'}</strong>
      <button onClick={() => props.finish(true)}>{t('Done')}</button>
    </div>
    <Show when={props.site === 'x'}>
      <p class="source-login-help">{t('Use your X email, username or phone. If you signed up with Google or Apple and need an X password, choose “Forgot password?” on X.')}</p>
    </Show>
    <div class="source-login-page" ref={page} />
  </dialog>
}
