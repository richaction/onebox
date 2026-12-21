import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { locale, t } from '../i18n'
import { ai } from '../io/ai'
import { research } from '../io/research'
import type { Connect } from '../io/researchSites'
import { researchKey, type Project } from '../core/research'
import { createSiteLogin } from './SiteLogin'
import ResearchReport, { ResearchEvidence } from './ResearchReport'
import './sourceSearch.css'
import './research.css'

const historyKey = (email: string) => 'onebox.research.v1.' + email
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export type ResearchActivity = 'running' | 'login' | 'ready' | 'summary' | 'failed'

export default function Research(props: {
  archiveOnly?: boolean
  visible?: boolean
  onActivity?: (activity?: ResearchActivity) => void
  siteSearch: boolean
  onClose: () => void
  onExternal: (url: string) => void
}) {
  const { connect, Login } = createSiteLogin()
  const [question, setQuestion] = createSignal('')
  const [history, setHistory] = createSignal<Project[]>([])
  const [showHistory, setShowHistory] = createSignal(false)
  const previousProject = () => history().find(row => researchKey(row.versions[0].question) === researchKey(question()))
  const [project, setProject] = createSignal<Project>()
  const [version, setVersion] = createSignal(0)
  const report = () => project()?.versions[version()]
  const [status, setStatus] = createSignal('')
  const [error, setError] = createSignal('')
  const [signing, setSigning] = createSignal(false)
  let input!: HTMLTextAreaElement
  let scroll!: HTMLDivElement
  let dialog!: HTMLDialogElement
  let controller: AbortController | undefined
  let owner: string | undefined
  let disposed = false
  let loginId: string | undefined
  let unsubscribe: (() => void) | undefined
  let accountRequest = 0
  const visible = () => props.visible !== false
  let resume: (() => void) | undefined
  createEffect(visible, shown => {
    if (shown) {
      resume?.()
      if (!controller) input?.focus()
    } else input.blur()
  })
  // Never put a native login window over an unrelated document.
  const waitForPanel = async (signal: AbortSignal) => {
    props.onActivity?.('login')
    if (!visible()) {
      const pending = Promise.withResolvers<void>()
      resume = pending.resolve
      signal.addEventListener('abort', resume, { once: true })
      try { await pending.promise }
      finally {
        signal.removeEventListener('abort', resume)
        resume = undefined
      }
    }
    signal.throwIfAborted()
  }

  const saveHistory = (entries: Project[]) => {
    setHistory(entries)
    try { localStorage.setItem(historyKey(owner!), JSON.stringify(entries)) }
    catch { setError(t('This report could not be saved locally. Copy it before closing.')) }
  }
  const open = (item?: Project) => {
    if (!controller) props.onActivity?.()
    setShowHistory(false)
    setProject(item)
    setVersion(item ? item.versions.length - 1 : 0)
    setQuestion('')
    setError('')
    scroll.scrollTop = 0
    if (visible()) input?.focus()
  }
  const account = async () => {
    const current = ++accountRequest
    const email = (await ai.account())?.email
    if (disposed || current !== accountRequest) return
    if (email !== owner) {
      if (owner) {
        controller?.abort()
        props.onActivity?.()
        open()
      }
      owner = email
      setHistory([])
      if (email) {
        try {
          const entries = JSON.parse(localStorage.getItem(historyKey(email)) || '[]')
          if (Array.isArray(entries)) setHistory(entries.filter(row => typeof row?.versions?.[0]?.question === 'string'))
        } catch { /* A damaged cache must not prevent a new question. */ }
      }
    }
    return email
  }
  const cancelLogin = () => {
    if (loginId) void ai.cancelLogin(loginId).catch(() => {})
    loginId = undefined
    setSigning(false)
    dialog.close()
  }
  const signIn = async () => {
    setSigning(true)
    try {
      const id = await ai.login()
      if (disposed || !signing()) void ai.cancelLogin(id).catch(() => {})
      else loginId = id
    } catch (reason) {
      cancelLogin()
      setError(message(reason))
    }
  }
  onSettled(() => {
    void account().catch(() => {})
    void ai.events(event => {
      if (event.method === 'account/login/completed' && signing() &&
        (!loginId || event.params.loginId === loginId)) {
        loginId = undefined
        setSigning(false)
        dialog.close()
        if (event.params.success) void run()
        else setError(event.params.error || t('Sign in to ChatGPT first.'))
      } else if (event.method === 'account/updated' && !signing() && owner) {
        void account().catch(() => {})
      }
    }).then(off => { if (disposed) off(); else unsubscribe = off }).catch(() => {})
  })
  onCleanup(() => {
    disposed = true
    controller?.abort()
    unsubscribe?.()
    if (loginId) void ai.cancelLogin(loginId).catch(() => {})
  })

  const run = async (refresh = false) => {
    const text = refresh ? project()?.versions.at(-1)?.question : question().trim()
    if (!text || controller || dialog.open) return
    const task = controller = new AbortController()
    setShowHistory(false)
    props.onActivity?.('running')
    let outcome: ResearchActivity | undefined
    setError('')
    setStatus(t('Preparing research…'))
    // Waiting for a platform sign-in is user time. Preserve the remaining
    // research budget across both signing in and skipping the site.
    let remaining = 15 * 60000
    let started = performance.now()
    const expire = () => task.abort('timeout')
    let deadline = setTimeout(expire, remaining)
    const signInToSite: Connect = async (site, query, signal) => {
      clearTimeout(deadline)
      remaining -= performance.now() - started
      try {
        await waitForPanel(signal)
        return await connect(site, query, signal)
      } finally {
        if (!signal.aborted) props.onActivity?.('running')
        started = performance.now()
        if (!signal.aborted) deadline = setTimeout(expire, Math.max(0, remaining))
      }
    }
    try {
      const email = await account()
      task.signal.throwIfAborted()
      if (!email) {
        clearTimeout(deadline)
        await waitForPanel(task.signal)
        dialog.showModal()
        return
      }
      const current = project()
      const saved = !current && !refresh && previousProject()
      if (saved) {
        open(saved)
        return
      }
      const earlier = current?.versions ?? []
      const result = await research({ question: text, earlier, account: email,
        refresh: refresh || (!!current && researchKey(text) === researchKey(earlier.at(-1)!.question)),
        connect: props.siteSearch ? signInToSite : undefined },
        task.signal, setStatus)
      if (task.signal.reason !== 'timeout' || !result.summary) task.signal.throwIfAborted()
      if (disposed || owner !== email) return
      const versions = result.update?.changed === 0 ? [...earlier.slice(0, -1), result] : [...earlier, result]
      const updated = { id: current?.id ?? crypto.randomUUID(), versions }
      outcome = result.update?.read === 0 ? 'failed' : result.paragraphs.length ? 'ready' : 'summary'
      open(updated)
      saveHistory([updated, ...history().filter(row => row.id !== updated.id)])
    } catch (reason) {
      if (!task.signal.aborted || task.signal.reason === 'timeout') outcome = 'failed'
      if (!disposed && !task.signal.aborted) setError(message(reason))
      if (!disposed && task.signal.reason === 'timeout') setError(t('Research timed out after 15 minutes during “{0}”.', status()))
    } finally {
      clearTimeout(deadline)
      controller = undefined
      setStatus('')
      if (!disposed) props.onActivity?.(visible() && outcome === 'failed' ? undefined : outcome)
    }
  }
  const ready = () => !!question().trim() && !status()
  const History = () => (
    <section class="research-history">
      <h2>{t('Recent research')}</h2>
      <For each={history()}>{row => {
        const latest = row.versions.at(-1)!
        return <div>
          <button disabled={!!status()} onClick={() => open(row)}>
            <strong>{row.versions[0].question}</strong>
            <span>{latest.paragraphs[0]?.text || latest.summary}</span>
          </button>
          <time>{new Date(latest.created).toLocaleDateString(locale)}</time>
          <span>v{row.versions.length}</span>
          <button disabled={!!status()} aria-label={t('Delete')} onClick={() => {
            if (project()?.id === row.id) open()
            saveHistory(history().filter(item => item.id !== row.id))
          }}>×</button>
        </div>
      }}</For>
    </section>
  )
  return (
    <section class="source-panel research" hidden={!visible()} aria-label="Research" data-activate-on-release>
      <header class="sources-heading">
        <button onClick={props.onClose} aria-label={t('Back')}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <strong>Research</strong>
        <Show when={project() && !status()}>
          <div class="research-actions">
            <button aria-expanded={showHistory() ? 'true' : 'false'} onClick={() => {
              setShowHistory(!showHistory())
              scroll.scrollTop = 0
            }}>{t('Recent research')}</button>
            <Show when={!props.archiveOnly}><button disabled={!!question().trim()} onClick={() => void run(true)}>{t('Check for updates')}</button>
            <button onClick={() => open()}>＋ {t('New research')}</button></Show>
          </div>
        </Show>
      </header>
      <div class="research-scroll" ref={scroll}>
        <div class="research-body">
          <Show when={project() && showHistory()}><History /></Show>
          <Show when={report()} keyed fallback={
            <div class="research-intro">
              <h1>{props.archiveOnly ? t('Previous reports') : t('What would you like to understand?')}</h1>
            </div>
          }>{item => <>
            <Show when={project()!.versions.length > 1}>
              <select aria-label={t('Report versions')} disabled={!!status()} value={version()} onChange={e => setVersion(Number(e.currentTarget.value))}>
                <For each={project()!.versions}>{(v, i) => <option value={i()}>v{i() + 1} · {v.question}</option>}</For>
              </select>
            </Show>
            <ResearchReport report={item} question={project()!.versions[0].question} onExternal={props.onExternal} />
          </>}</Show>
          <Show when={!props.archiveOnly}><form class="research-box" onSubmit={event => { event.preventDefault(); if (ready()) void run() }}>
            <textarea ref={input} rows={2} maxlength={1400} aria-label={t('Research question')} value={question()}
              disabled={!!status()} placeholder={project() ? t('Ask a follow-up or add a constraint…') : t('Enter keywords or ask a question…')}
              onInput={e => setQuestion(e.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                  event.preventDefault()
                  if (ready()) void run()
                }
              }} />
            <div class="research-options">
              <Show when={!status()} fallback={<button type="button" class="research-submit" onClick={() => controller?.abort()}>{t('Cancel')}</button>}>
                <button type="submit" class="research-submit" disabled={!ready()}>{project() ? t('Continue research') : previousProject() ? t('View saved report') : t('Start research')} ↑</button>
              </Show>
            </div>
          </form>
          <Show when={status()}><div class="research-running" role="status">{status()}</div></Show>
          <Show when={error()}><p role="alert">{error()}</p></Show>
          <small>{project() ? t('Follow-ups revise the latest report. ') : ''}
            {t('ChatGPT analyzes your question and sources. Reports are saved locally.')}
          </small></Show>
          <Show when={report()} keyed>{item =>
            <ResearchEvidence report={item} onExternal={props.onExternal} />
          }</Show>
          <Show when={history().length && !project()}><History /></Show>
        </div>
      </div>
      <Login cancelLabel={t('Skip this site')} />
      <dialog class="research-login" ref={dialog} onCancel={e => { e.preventDefault(); cancelLogin() }}>
        <strong>{t('Sign in with ChatGPT')}</strong>
        <p>{t('Sign in to analyze sources. Your question will resume after sign-in.')}</p>
        <div class="research-options">
          <button onClick={cancelLogin}>{t('Cancel')}</button>
          <button disabled={signing()} class="research-submit" onClick={signIn}>{signing() ? t('Waiting for sign-in…') : t('Sign in')}</button>
        </div>
      </dialog>
    </section>
  )
}
