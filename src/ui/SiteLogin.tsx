import { createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { render } from '@solidjs/web'
import { searchProviders, SITES } from '../core/providers'
import { t } from '../i18n'
import { siteName } from '../io/researchSites'
import { siteSearch, type Site } from '../io/siteSearch'
import './siteLogin.css'

// `verify` is a Zhihu question that a signed-in reader was refused.
type Options = { cancelLabel?: string; verify?: string; reason?: string }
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
      void siteSearch.frame(undefined, 'login').catch(() => {}).then(() => {
        resolve(ok)
        // Work that waits for this site goes on, wherever the reader signed in.
      })
    } }
    current = request
    signal?.addEventListener('abort', abort, { once: true })
    setAttempt(request)
  })
  onCleanup(() => current?.finish(false))
  const Login = (props: Options) => <Show when={attempt()} keyed>
    {request => <SiteLogin {...request} cancelLabel={props.cancelLabel} verify={props.verify} reason={props.reason} />}
  </Show>
  return { connect, Login }
}

let active: { site: Site; result: Promise<boolean> } | undefined

/**
 * Asks the reader to sign in to a site, from anywhere in the app. Resolves to true
 * once signed in, so that the caller can carry on with what it was doing.
 */
export function signIn(site: Site, options: Options = {}): Promise<boolean> {
  // One window at a time. A second request for the same site shares its answer.
  if (active) return active.site === site ? active.result : active.result.then(() => signIn(site, options))
  const host = document.body.appendChild(document.createElement('div'))
  const result = new Promise<boolean>(resolve => {
    const dispose = render(() => {
      const { connect, Login } = createSiteLogin()
      onSettled(() => {
        void connect(site, '').then(ok => {
          active = undefined
          dispose()
          host.remove()
          resolve(ok)
        })
      })
      return <Login {...options} />
    }, host)
  })
  active = { site, result }
  return result
}

/** The site that must be signed in to before an operation can succeed, if that is why it failed. */
export function signInSite(error: unknown): Site | undefined {
  const name = /^site-login:(\w+)$/.exec(error instanceof Error ? error.message : String(error))?.[1]
  return SITES.find(site => site === name)
}

export const signInLabel = (site: Site) => t('Sign in on {0}', siteName(site))
export const signInReason = (site: Site) => t('This content is only visible after signing in to {0}.', siteName(site))

/** An inline notice with the reason and a button. Runs `onDone` after a successful sign-in. */
export function SignInPrompt(props: { site: Site; reason?: string; action?: string; verify?: string; onDone: () => void }) {
  return <div class="sign-in-prompt" role="status">
    <span>{props.reason ?? signInReason(props.site)}</span>
    <button type="button" onClick={() => void signIn(props.site, { verify: props.verify }).then(ok => { if (ok) props.onDone() })}>
      {props.action ?? signInLabel(props.site)}
    </button>
  </div>
}

function SiteLogin(props: Attempt & Options) {
  const zhihu = props.site === 'zhihu'
  const [full, setFull] = createSignal(!!untrack(() => props.verify))
  let dialog!: HTMLDialogElement
  let page!: HTMLDivElement
  onSettled(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    // If Zhihu changes its markup or asks for extra verification, leave
    // the full sign-in page accessible instead of showing a cropped form.
    const fallback = zhihu ? setTimeout(() => setFull(true), 6000) : undefined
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
        const state = raw && JSON.parse(raw).status
        if (state === 'connected') return props.finish(true)
        if (state === 'qr') clearTimeout(fallback)
        timer = setTimeout(poll, 300)
      } catch { props.finish(false) }
    }
    dialog.showModal()
    resize.observe(page)
    window.addEventListener('resize', place)
    void (props.verify ? siteSearch.verify(props.verify, bounds()) : siteSearch.start(props.site, props.query, bounds())).then(poll, () => props.finish(false))
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(fallback)
      resize.disconnect()
      window.removeEventListener('resize', place)
      dialog.close()
    }
  })
  return <dialog class={['source-login', { 'zhihu-login': zhihu, 'zhihu-full': full() }]} ref={dialog} onCancel={event => { event.preventDefault(); props.finish(false) }}>
    <div class="source-actions">
      <button onClick={() => props.finish(false)}>{props.cancelLabel ?? t('Cancel')}</button>
      <strong>{searchProviders[props.site].loginHost}</strong>
      <button onClick={() => props.finish(true)}>{t('Done')}</button>
    </div>
    <Show when={props.site === 'x'}>
      <p class="source-login-help">{t('Use your X email, username or phone. If you signed up with Google or Apple and need an X password, choose “Forgot password?” on X.')}</p>
    </Show>
    <Show when={zhihu && !full()}>
      <div class="zhihu-instructions">
        <strong>{t('Scan with Zhihu')}</strong>
        <Show when={props.reason}><span>{props.reason}</span></Show>
        <span>{t('This window closes after sign-in.')}</span>
      </div>
    </Show>
    <div class="source-login-page" ref={page} />
    <Show when={zhihu && !props.verify}>
      <button class="zhihu-method" onClick={() => setFull(!full())}>
        {full() ? t('Scan with Zhihu') : t('Other sign-in options')}
      </button>
    </Show>
  </dialog>
}
