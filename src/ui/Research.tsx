import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { ai } from '../io/ai'
import { research } from '../io/research'
import type { Passage, Project } from '../core/research'
import { createSiteLogin } from './SiteLogin'
import SourceSearch from './SourceSearch'
import ResearchReport from './ResearchReport'
import './research.css'

const historyKey = (email: string) => 'onebox.research.v1.' + email
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export default function Research(props: Parameters<typeof SourceSearch>[0] & { siteSearch: boolean }) {
  const { connect, Login } = createSiteLogin()
  const [question, setQuestion] = createSignal('')
  const [picker, setPicker] = createSignal(false)
  const [attachments, setAttachments] = createSignal<Passage[]>([])
  const [web, setWeb] = createSignal(true)
  const [history, setHistory] = createSignal<Project[]>([])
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

  const saveHistory = (entries: Project[]) => {
    setHistory(entries)
    try { localStorage.setItem(historyKey(owner!), JSON.stringify(entries)) }
    catch { setError(t('This report could not be saved locally. Copy it before closing.')) }
  }
  const open = (item?: Project) => {
    setProject(item)
    setVersion(item ? item.versions.length - 1 : 0)
    setAttachments([])
    setWeb(item?.versions.at(-1)?.web ?? true)
    setQuestion('')
    setError('')
    scroll.scrollTop = 0
    input.focus()
  }
  const account = async () => {
    const current = ++accountRequest
    const email = (await ai.account())?.email
    if (disposed || current !== accountRequest) return
    if (email !== owner) {
      if (owner) {
        controller?.abort()
        open()
      }
      owner = email
      setHistory([])
      if (email) {
        try {
          const entries = JSON.parse(localStorage.getItem(historyKey(email)) || '[]')
          if (Array.isArray(entries)) setHistory(entries)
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
    input.focus()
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

  const run = async () => {
    const text = question().trim()
    if (!text || controller || dialog.open) return
    const task = controller = new AbortController()
    setError('')
    setStatus(t('Preparing research…'))
    const deadline = setTimeout(() => task.abort('timeout'), 900000)
    try {
      const email = await account()
      task.signal.throwIfAborted()
      if (!email) { dialog.showModal(); return }
      const current = project()
      const earlier = current?.versions ?? []
      const result = await research({ question: text, earlier, attachments: attachments(), web: web(), account: email,
        connect: props.siteSearch ? connect : undefined },
        task.signal, setStatus)
      task.signal.throwIfAborted()
      if (!result.paragraphs.length) {
        const gap = result.gaps.join(' ') || t('No usable evidence was found. Try a more specific question or add an excerpt.')
        setError([gap, ...result.missed.map(url => t('Not read') + ' · ' + url)].join('\n'))
        return
      }
      const updated = { id: current?.id ?? crypto.randomUUID(), versions: [...earlier, result] }
      open(updated)
      saveHistory([updated, ...history().filter(row => row.id !== updated.id)])
    } catch (reason) {
      if (!disposed && !task.signal.aborted) setError(message(reason))
      if (!disposed && task.signal.reason === 'timeout') setError(t('Research timed out. Try again.'))
    } finally {
      clearTimeout(deadline)
      controller = undefined
      setStatus('')
    }
  }
  const attach = (items: Passage[]) => {
    setAttachments(current => [...current, ...items])
    setPicker(false)
    queueMicrotask(() => { if (!disposed) input.focus() })
  }
  const ready = () => !!question().trim() && !status() &&
    (web() || !!project() || attachments().some(item => item.text.trim()))
  return <Show when={picker()} fallback={
    <section class="source-panel research" aria-label="Research" data-activate-on-release>
      <header class="sources-heading">
        <button onClick={props.onClose} aria-label={t('Back')}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <strong>Research</strong>
        <Show when={project()}>
          <button class="research-new" disabled={!!status()} onClick={() => open()}>＋ {t('New research')}</button>
        </Show>
      </header>
      <div class="research-scroll" ref={scroll}>
        <div class="research-body">
          <Show when={report()} keyed fallback={
            <div class="research-intro">
              <h1>{t('What would you like to understand?')}</h1>
              <p>{props.siteSearch ? t('Official website and announcements → X → Zhihu · Up to 50 results per community')
                : t('Check the official website and publication channels.')}</p>
            </div>
          }>{item => <>
            <Show when={project()!.versions.length > 1}>
              <select aria-label={t('Report versions')} disabled={!!status()} value={version()} onChange={e => setVersion(Number(e.currentTarget.value))}>
                <For each={project()!.versions}>{(v, i) => <option value={i()}>v{i() + 1} · {v.question}</option>}</For>
              </select>
            </Show>
            <ResearchReport report={item} question={project()!.versions[0].question} onExternal={url => props.onExternal?.(url)} />
          </>}</Show>
          <form class="research-box" onSubmit={event => { event.preventDefault(); if (ready()) void run() }}>
            <textarea ref={input} rows={2} maxlength={1400} aria-label={t('Research question')} value={question()}
              disabled={!!status()} placeholder={project() ? t('Ask a follow-up or add a constraint…') : t('Enter keywords or ask a question…')}
              onInput={e => setQuestion(e.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                  event.preventDefault()
                  if (ready()) void run()
                }
              }} />
            <For each={attachments()}>{(item, index) =>
              <details class="research-excerpt" open={!item.text}>
                <summary>{item.title}</summary>
                <textarea rows={4} value={item.text} aria-label={t('Excerpt')} disabled={!!status()}
                  onInput={e => { item.text = e.currentTarget.value; setAttachments([...attachments()]) }} />
                <button type="button" disabled={!!status()} onClick={() => setAttachments(rows => rows.filter((_, i) => i !== index()))}>{t('Delete')}</button>
              </details>
            }</For>
            <div class="research-options">
              <label><input type="checkbox" checked={web()} disabled={!!status()} onChange={e => setWeb(e.currentTarget.checked)} />{t('Search online')}</label>
              <Show when={props.siteSearch}>
                <button type="button" disabled={!!status()} onClick={() => setPicker(true)}>{t('Search sources')}</button>
              </Show>
              <button type="button" disabled={!!status()} onClick={() => attach([{ title: t('Excerpt'), text: '', supplied: true }])}>＋ {t('Excerpt')}</button>
              <Show when={!status()} fallback={<button type="button" class="research-submit" onClick={() => controller?.abort()}>{t('Cancel')}</button>}>
                <button type="submit" class="research-submit" disabled={!ready()}>{project() ? t('Continue research') : t('Start research')} ↑</button>
              </Show>
            </div>
          </form>
          <Show when={status()}><div class="research-running" role="status">{status()}</div></Show>
          <Show when={error()}><p role="alert">{error()}</p></Show>
          <small>{project() ? t('Follow-ups revise the latest report. ') : ''}{web() && props.siteSearch ? t('ChatGPT analyzes public posts, answers and added excerpts. Reports are saved locally.') : t('ChatGPT analyzes your question and included excerpts. Reports are saved locally.')}</small>
          <Show when={history().length && !project()}>
            <section class="research-history">
              <h2>{t('Recent research')}</h2>
              <For each={history()}>{row => <div>
                <button disabled={!!status()} onClick={() => open(row)}>{row.versions[0].question}</button>
                <span>v{row.versions.length}</span>
                <button disabled={!!status()} aria-label={t('Delete')} onClick={() => saveHistory(history().filter(item => item.id !== row.id))}>×</button>
              </div>}</For>
            </section>
          </Show>
        </div>
      </div>
      <Login />
      <dialog class="research-login" ref={dialog} onCancel={e => { e.preventDefault(); cancelLogin() }}>
        <strong>{t('Sign in with ChatGPT')}</strong>
        <p>{t('Sign in to analyze sources. Your question will resume after sign-in.')}</p>
        <div class="research-options">
          <button onClick={cancelLogin}>{t('Cancel')}</button>
          <button disabled={signing()} class="research-submit" onClick={signIn}>{signing() ? t('Waiting for sign-in…') : t('Sign in')}</button>
        </div>
      </dialog>
    </section>
  }>
    <SourceSearch onClose={() => setPicker(false)} onInsert={props.onInsert} onExternal={props.onExternal}
      onResearch={items => attach(items.map(item => ({ title: item.title, text: item.excerpt, url: item.href, supplied: true })))} />
  </Show>
}
