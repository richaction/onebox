import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { postLink, siteSearch, sources, type Site, type Source } from '../io/siteSearch'
import './sourceSearch.css'

type State = 'idle' | 'busy' | 'login' | 'ready' | 'empty' | 'error'

export default function SourceSearch(props: {
  onClose: () => void
  onInsert: (items: Source[]) => boolean
}) {
  const [site, setSite] = createSignal<Site>('x')
  const [query, setQuery] = createSignal('')
  const [state, setState] = createSignal<State>('idle')
  const [items, setItems] = createSignal<Source[]>([])
  const [active, setActive] = createSignal<Source>()
  const [selected, setSelected] = createSignal<Source[]>([])
  const [copyStatus, setCopyStatus] = createSignal('')
  const [insertFailed, setInsertFailed] = createSignal(false)
  const label = () => site() === 'x' ? 'X' : t('Zhihu')
  let input!: HTMLInputElement
  let dialog!: HTMLDialogElement
  let page!: HTMLDivElement
  let generation = 0
  let timer: ReturnType<typeof setTimeout>
  const bounds = () => {
    const { x, y, width, height } = page.getBoundingClientRect()
    return { x, y, width, height }
  }
  const stop = () => {
    generation++
    clearTimeout(timer)
    if (dialog?.open) dialog.close()
    void siteSearch.frame().catch(() => {})
  }
  onCleanup(stop)
  onSettled(() => {
    input.focus()
    const place = () => {
      if (dialog.open) void siteSearch.frame(bounds()).catch(() => {})
    }
    const resize = new ResizeObserver(place)
    resize.observe(page)
    window.addEventListener('resize', place)
    return () => { resize.disconnect(); window.removeEventListener('resize', place) }
  })

  const run = async (target: Site, login = false) => {
    const text = query().trim()
    stop()
    const id = generation
    const link = !login && postLink(text)
    setSite(link ? 'x' : target)
    setCopyStatus('')
    setItems([])
    setActive(undefined)
    setState('idle')
    if (!text && !login) { input.focus(); return }
    if (login) dialog.showModal()
    setState('busy')
    const fail = () => {
      if (generation !== id) return
      stop()
      setState('error')
    }
    const show = (rows: Source[]) => {
      setItems(rows)
      setActive(rows[0])
      setState(rows.length ? 'ready' : 'error')
      stop()
    }
    if (link) {
      try {
        const post = await siteSearch.post(link)
        if (generation === id) show(sources('x', [post]))
      } catch { fail() }
      return
    }
    const started = Date.now()
    const poll = async () => {
      if (generation !== id) return
      try {
        const raw = await siteSearch.poll()
        if (generation !== id) return
        const result = raw && JSON.parse(raw)
        if (login) {
          if (result?.status === 'connected') return void run(target)
        } else if (result?.status === 'ready') {
          show(sources(target, result.items))
          return
        } else if (result?.status === 'login' || result?.status === 'empty') {
          setState(result.status)
          stop()
          return
        } else if (Date.now() - started > 18000) return fail()
        timer = setTimeout(poll, login ? 1000 : 550)
      } catch { fail() }
    }
    try {
      await siteSearch.start(target, text, login ? bounds() : undefined)
      await poll()
    } catch { fail() }
  }
  const cancel = () => { stop(); setState('login') }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(selected().map(row => [row.title, row.excerpt, row.href].join('\n')).join('\n\n'))
      setCopyStatus(t('Copied.'))
    } catch { setCopyStatus(t('Copy failed.')) }
  }
  const insert = () => {
    const success = props.onInsert(selected())
    setInsertFailed(!success)
    if (success) props.onClose()
  }

  return <section class="source-panel" aria-label={t('Search sources')} data-activate-on-release>
    <header class="sources-heading">
      <button type="button" onClick={props.onClose} aria-label={t('Back')} title={t('Back')}>‹</button>
      <strong>{t('Search sources')}</strong>
    </header>
    <div class="source-controls">
      <form class="source-field" onSubmit={event => { event.preventDefault(); void run(site()) }}>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
        </svg>
        <input type="search" ref={input} value={query()} aria-label={t('Keywords')} placeholder={t('Search X or Zhihu, or paste an X post link')}
          onInput={event => setQuery(event.currentTarget.value)} />
        <button type="submit" disabled={!query().trim()}>{t('Search')}</button>
      </form>
      <div class="source-tabs">
        <button aria-pressed={site() === 'x' ? 'true' : 'false'} onClick={() => run('x')}>X</button>
        <button aria-pressed={site() === 'zhihu' ? 'true' : 'false'} onClick={() => run('zhihu')}>{t('Zhihu')}</button>
      </div>
    </div>
    <Show when={state() !== 'idle' && !items().length}>
      <div class="source-notice" role="status">
        <strong>{state() === 'busy' ? t('Searching…') : state() === 'login' ? t('Sign in to view results.')
          : state() === 'empty' ? t('No matches found.') : t('Could not read results.')}</strong>
        <Show when={state() === 'login'}>
          <Show when={site() === 'x'}>
            <small>{t('X may restrict accounts for automated access. You can paste a public post link without signing in.')}</small>
          </Show>
          <button onClick={() => run(site(), true)}>{t('Sign in on {0}', label())}</button>
        </Show>
        <Show when={state() === 'error'}><button onClick={() => run(site())}>{t('Retry')}</button></Show>
      </div>
    </Show>
    <Show when={items().length}>
      <div class="source-results">
        <div class="source-list">
          <For each={items()}>{item =>
            <div class="source-row" data-active={active()?.href === item.href ? 'true' : 'false'}>
              <input type="checkbox" aria-label={item.title} checked={selected().some(row => row.href === item.href)}
                onChange={event => {
                  setCopyStatus('')
                  setSelected(rows => event.currentTarget.checked
                    ? [...rows, item] : rows.filter(row => row.href !== item.href))
                }} />
              <button onClick={() => setActive(item)}>
                <strong>{item.title}</strong><span>{item.excerpt}</span>
              </button>
            </div>
          }</For>
        </div>
        <Show when={active()} keyed>{item =>
          <article class="source-detail">
            <small>{label()}</small>
            <h2>{item.title}</h2>
            <p>{item.excerpt}</p>
            <small>{item.href}</small>
          </article>
        }</Show>
      </div>
    </Show>
    <Show when={selected().length}>
      <footer class="source-actions">
        <button onClick={() => { setSelected([]); setInsertFailed(false) }}>{t('Cancel')}</button>
        <button onClick={copy}>{t('Copy selected sources')}</button>
        <span role="status">{copyStatus()}</span>
        <button class="source-connect" onClick={insert}>{t('Insert selected ({0})', selected().length)}</button>
      </footer>
      <Show when={insertFailed()}><p role="alert">{t('Switch to an editable document to insert sources.')}</p></Show>
    </Show>
    <dialog class="source-login" ref={dialog} onCancel={event => { event.preventDefault(); cancel() }}>
      <div class="source-actions">
        <button onClick={cancel}>{t('Cancel')}</button>
        <strong>{site() === 'x' ? 'x.com' : t('Scan with Zhihu') + ' · www.zhihu.com'}</strong>
        <button onClick={() => run(site())}>{t('Done')}</button>
      </div>
      <Show when={site() === 'x'}>
        <p class="source-login-help">{t('Use your X email, username or phone. If you signed up with Google or Apple and need an X password, choose “Forgot password?” on X.')}</p>
      </Show>
      <div class="source-login-page" ref={page} />
    </dialog>
  </section>
}
