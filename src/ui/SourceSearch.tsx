import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { postLink, recentSearches, saveSearches, siteSearch, sources, type RecentSearch, type Site, type Source } from '../io/siteSearch'
import './sourceSearch.css'

const PAGE_SIZE = 20

type State = 'idle' | 'busy' | 'login' | 'ready' | 'empty' | 'timeout' | 'error'

export default function SourceSearch(props: {
  onClose: () => void
  onInsert: (items: Source[]) => boolean
}) {
  const [site, setSite] = createSignal<Site>('x')
  const [query, setQuery] = createSignal('')
  const [recent, setRecent] = createSignal(recentSearches())
  const [state, setState] = createSignal<State>('idle')
  const [items, setItems] = createSignal<Source[]>([])
  const [active, setActive] = createSignal<Source>()
  const [selected, setSelected] = createSignal<Source[]>([])
  const [copyStatus, setCopyStatus] = createSignal('')
  const [insertFailed, setInsertFailed] = createSignal(false)
  const label = (target = site()) => target === 'x' ? 'X' : t('Zhihu')
  let input!: HTMLInputElement
  let dialog!: HTMLDialogElement
  let loginPage!: HTMLDivElement
  let generation = 0
  let timer: ReturnType<typeof setTimeout>
  let deadline: ReturnType<typeof setTimeout>
  const bounds = () => {
    const { x, y, width, height } = loginPage.getBoundingClientRect()
    return { x, y, width, height }
  }
  const stop = (release = true) => {
    generation++
    clearTimeout(timer)
    clearTimeout(deadline)
    if (dialog?.open) dialog.close()
    if (release) return siteSearch.frame().catch(() => {})
  }
  onCleanup(() => { void stop() })
  onSettled(() => {
    input.focus()
    const place = () => {
      if (dialog.open) void siteSearch.frame(bounds()).catch(() => {})
    }
    const resize = new ResizeObserver(place)
    resize.observe(loginPage)
    window.addEventListener('resize', place)
    return () => { resize.disconnect(); window.removeEventListener('resize', place) }
  })

  // Keep only this search's rows. X removes old cards while scrolling, so
  // cache by post ID and keep any overflow for the next page.
  const rows: Source[] = []
  const seen = new Set<string>()
  const [page, setPage] = createSignal(0)
  const [ended, setEnded] = createSignal(false)
  const [paged, setPaged] = createSignal(false)
  const [loadingPage, setLoadingPage] = createSignal(0)
  let list: HTMLDivElement | undefined
  const display = (index: number) => {
    const batch = rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)
    if (!batch.length) return
    if (index !== page() || !active()) {
      setActive(batch[0])
      if (list) list.scrollTop = 0
    }
    setPage(index)
    setItems(batch)
  }
  const run = async (target: Site, options: { login?: boolean; next?: number; keyword?: string } = {}) => {
    const { login = false, next, keyword = query() } = options
    const continuing = next !== undefined
    const index = next ?? 0
    const text = keyword.trim()
    const link = !continuing && !login && postLink(text)
    const cleared = stop(!continuing)
    const id = generation
    setLoadingPage(index)
    setCopyStatus('')
    if (!continuing) {
      rows.length = 0
      seen.clear()
      setPage(0)
      setPaged(false)
      setEnded(false)
      setSite(link ? 'x' : target)
      setItems([])
      setActive(undefined)
      setState('idle')
      if (!text && !login) { input.focus(); return }
      if (!login) {
        // Store only the query and platform. Drop tracking parameters on X links.
        const entry: RecentSearch = { site: link ? 'x' : target, query: link || text }
        setRecent(saveSearches([entry, ...recent().filter(item =>
          item.site !== entry.site || item.query !== entry.query)]))
      }
    }
    if (login) dialog.showModal()
    setState('busy')
    const finish = (status: State, release = true) => {
      if (id !== generation) return
      void stop(release)
      setState(status)
    }
    const fail = (status: 'timeout' | 'error' = 'error') => finish(status, !rows.length)
    // Cover stalled commands as well as empty polls. Signing in is user-paced.
    if (!login) deadline = setTimeout(() => fail('timeout'), 18000)
    await cleared
    if (generation !== id) return
    if (link) {
      try {
        const post = await siteSearch.post(link)
        if (generation !== id) return
        rows.push(...sources('x', [post]))
        display(0)
        finish(rows.length ? 'ready' : 'error')
      } catch { fail() }
      return
    }
    let stalled = 0
    const poll = async () => {
      if (generation !== id) return
      try {
        const raw = await siteSearch.poll()
        if (generation !== id) return
        const result = raw && JSON.parse(raw)
        if (login) {
          if (result?.status === 'connected') return void run(target)
        } else if (result?.status === 'ready') {
          const before = rows.length
          for (const row of sources(target, result.items)) {
            const key = postLink(row.href) || row.href
            if (seen.has(key)) continue
            seen.add(key)
            rows.push(row)
          }
          if (rows.length !== before) display(index)
          if (!rows.length) return fail()
          setPaged(!!result.paged)
          if (!result.paged) return finish('ready')
          if (rows.length >= (index + 1) * PAGE_SIZE) return finish('ready', false)
          const moved = await siteSearch.advance()
          if (generation !== id) return
          stalled = moved || rows.length > before ? 0 : stalled + 1
          if (stalled >= 8) {
            setEnded(true)
            return finish('ready')
          }
        } else if (result?.status === 'empty' && rows.length) {
          setEnded(true)
          return finish('ready')
        } else if (result?.status === 'login' || result?.status === 'empty') {
          return finish(result.status)
        } else if (result?.status === 'error') return fail()
        timer = setTimeout(poll, login ? 250 : 450)
      } catch { fail() }
    }
    try {
      if (!continuing) await siteSearch.start(target, text, login ? bounds() : undefined)
      await poll()
    } catch { fail() }
  }
  const turnPage = (index: number) => {
    if (index < 0 || state() === 'busy') return
    if (ended() || rows.length >= (index + 1) * PAGE_SIZE) {
      display(index)
      setState('ready')
    } else {
      display(index)
      void run(site(), { next: index })
    }
  }
  const cancel = () => {
    setState(dialog.open ? 'login' : rows.length ? 'ready' : 'idle')
    void stop(!rows.length)
  }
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
          onInput={event => {
            setQuery(event.currentTarget.value)
            if (!event.currentTarget.value && state() !== 'idle') void run(site(), { keyword: '' })
          }} />
        <button type="submit" disabled={!query().trim()}>{t('Search')}</button>
      </form>
      <div class="source-tabs">
        <button aria-pressed={site() === 'x' ? 'true' : 'false'} onClick={() => run('x')}>X</button>
        <button aria-pressed={site() === 'zhihu' ? 'true' : 'false'} onClick={() => run('zhihu')}>{t('Zhihu')}</button>
      </div>
      <Show when={state() === 'idle' && recent().length}>
        <section class="source-recent" aria-label={t('Recent searches')}>
          <header>
            <span>{t('Recent searches')}</span>
            <button onClick={() => setRecent(saveSearches([]))}>{t('Clear')}</button>
          </header>
          <div class="source-recent-list">
            <For each={recent()}>{entry =>
              <div class="source-recent-row">
                <button class="source-repeat" title={entry.query} onClick={() => {
                  setQuery(entry.query)
                  void run(entry.site, { keyword: entry.query })
                }}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                    <circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" />
                  </svg>
                  <span>{entry.query}</span>
                  <small>{label(entry.site)}</small>
                </button>
                <button aria-label={t('Remove {0} from {1} search history', entry.query, label(entry.site))}
                  onClick={() => setRecent(saveSearches(recent().filter(item => item !== entry)))}>×</button>
              </div>
            }</For>
          </div>
        </section>
      </Show>
    </div>
    <Show when={state() !== 'idle' && !items().length}>
      <div class="source-notice" role="status">
        <strong>{state() === 'busy' ? t('Searching…') : state() === 'login' ? t('Sign in to view results.')
          : state() === 'timeout' ? t('Search timed out. Check your network or system proxy and try again.')
          : state() === 'empty' ? t('No matches found.') : t('Could not read results.')}</strong>
        <Show when={state() === 'login'}>
          <Show when={site() === 'x'}>
            <small>{t('X may restrict accounts for automated access. You can paste a public post link without signing in.')}</small>
          </Show>
          <button onClick={() => run(site(), { login: true })}>{t('Sign in on {0}', label())}</button>
        </Show>
        <Show when={state() === 'busy'}><button onClick={cancel}>{t('Cancel')}</button></Show>
        <Show when={state() === 'error' || state() === 'timeout'}><button onClick={() => run(site())}>{t('Retry')}</button></Show>
      </div>
    </Show>
    <Show when={items().length}>
      <div class="source-results">
        <div class="source-list" ref={list}>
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
    <Show when={paged() && items().length}>
      <nav class="source-pages" aria-label={t('Result pages')}>
        <button disabled={page() === 0 || state() === 'busy' || state() === 'login'}
          onClick={() => turnPage(page() - 1)}>{t('Previous page')}</button>
        <span aria-live="polite">{t('Page {0}', page() + 1)} · {page() * PAGE_SIZE + 1}–{page() * PAGE_SIZE + items().length}</span>
        <Show when={state() === 'busy'}>
          <span>{t('Searching…')}</span>
          <button onClick={cancel}>{t('Cancel')}</button>
        </Show>
        <Show when={state() === 'ready'}>
          <button disabled={ended() && (page() + 1) * PAGE_SIZE >= rows.length}
            onClick={() => turnPage(page() + (items().length === PAGE_SIZE ? 1 : 0))}>
            {items().length < PAGE_SIZE && !ended() ? t('Load more') : t('Next page')}
          </button>
        </Show>
        <Show when={state() === 'timeout' || state() === 'error'}>
          <span>{state() === 'timeout' ? t('Search timed out.') : t('Could not read results.')}</span>
          <button onClick={() => turnPage(loadingPage())}>{t('Retry')}</button>
        </Show>
        <Show when={state() === 'login'}>
          <button onClick={() => run(site(), { login: true })}>{t('Sign in on {0}', label())}</button>
        </Show>
      </nav>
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
      <div class="source-login-page" ref={loginPage} />
    </dialog>
  </section>
}
