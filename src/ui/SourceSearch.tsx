import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { postLink, preferredSites, recentSearches, rememberSites, saveSearches, siteSearch, SITES, type SearchItem, type Site } from '../io/siteSearch'
import { PAGE_SIZE, sourceSession, type SearchSnapshot } from '../io/sourceSession'
import BrowserPanel from './BrowserPanel'
import './sourceSearch.css'

const label = (site: Site) => site === 'x' ? 'X' : t('Zhihu')
const blank: SearchSnapshot = { rows: [], issues: [], busy: false, more: false }

function SourceMark(props: { site: Site }) {
  return <small class="source-mark" title={label(props.site)}>
    <Show when={props.site === 'x'} fallback={label(props.site)}>
      <svg viewBox="0 0 1200 1227" fill="currentColor" role="img" aria-label="X">
        <path d="M714.163 519.284L1160.89 0H1055.03L667.137 450.887L357.328 0H0L468.492 681.821L0 1226.37H105.866L515.491 750.218L842.672 1226.37H1200L714.137 519.284H714.163ZM569.165 687.828L521.697 619.934L144.011 79.6944H306.615L611.412 515.685L658.88 583.579L1055.08 1150.3H892.476L569.165 687.854V687.828Z" />
      </svg>
    </Show>
  </small>
}

export default function SourceSearch(props: {
  onClose: () => void
  onInsert: (items: SearchItem[]) => boolean | Promise<string[]>
  onExternal?: (url: string) => void
}) {
  const [sites, setSites] = createSignal(preferredSites())
  const [query, setQuery] = createSignal('')
  const [recent, setRecent] = createSignal(recentSearches())
  const [result, setResult] = createSignal(blank)
  const [page, setPage] = createSignal(0)
  const [items, setItems] = createSignal<SearchItem[]>([])
  const [active, setActive] = createSignal<SearchItem>()
  const [selected, setSelected] = createSignal<SearchItem[]>([])
  const [copyStatus, setCopyStatus] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [saving, setSaving] = createSignal(false)
  const [login, setLogin] = createSignal<Site>()
  const [original, setOriginal] = createSignal<string>()
  const [detail, setDetail] = createSignal<SearchItem>()
  const [reading, setReading] = createSignal(false)
  const expanded = new WeakMap<SearchItem, Promise<SearchItem>>()
  let input!: HTMLInputElement
  let dialog!: HTMLDialogElement
  let loginPage!: HTMLDivElement
  let list: HTMLDivElement | undefined
  let session: ReturnType<typeof sourceSession> | undefined
  let disposed = false
  let generation = 0
  let requested = 0
  let loginId = 0
  let loginTimer: ReturnType<typeof setTimeout>
  let submitted = ''
  const bounds = () => {
    const { x, y, width, height } = loginPage.getBoundingClientRect()
    return { x, y, width, height }
  }
  const closeLogin = () => {
    loginId++
    clearTimeout(loginTimer)
    if (dialog?.open) dialog.close()
    setLogin(undefined)
    return siteSearch.frame(undefined, 'login').catch(() => {})
  }
  onCleanup(() => {
    disposed = true
    generation++
    loginId++
    clearTimeout(loginTimer)
    void session?.close()
  })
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

  const display = (snapshot: SearchSnapshot) => {
    setResult(snapshot)
    const index = Math.min(requested, Math.max(0, Math.ceil(snapshot.rows.length / PAGE_SIZE) - 1))
    const batch = snapshot.rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)
    if (!batch.includes(active()!)) {
      setOriginal(undefined)
      setActive(batch[0])
      if (list) list.scrollTop = 0
    }
    setPage(index)
    setItems(batch)
  }
  const turnPage = (index: number) => {
    requested = index
    display(result())
    if (result().rows.length < (index + 1) * PAGE_SIZE && result().more) session?.next()
  }
  const reset = () => {
    generation++
    const closed = session?.close()
    session = undefined
    requested = 0
    display(blank)
    setNotice('')
    setCopyStatus('')
    return closed
  }
  const choose = (values: Site[]) => {
    setSites(values)
    rememberSites(values)
  }
  const toggle = (site: Site) => {
    const next = SITES.filter(value => value === site ? !sites().includes(value) : sites().includes(value))
    if (next.length) choose(next)
  }
  const run = async (values = sites(), text = query()) => {
    const keyword = text.trim()
    if (!keyword) return
    const link = postLink(keyword)
    const targets: Site[] = link ? ['x'] : values
    const closed = reset()
    const id = generation
    submitted = link || keyword
    const entry = { sites: targets, query: submitted }
    setRecent(saveSearches([entry, ...recent().filter(item =>
      item.sites.join() !== targets.join() || item.query !== entry.query)]))
    setResult({ ...blank, busy: true })
    await closed
    if (id !== generation) return
    session = sourceSession(submitted, targets, display)
    session.start()
  }
  const resume = async (site: Site) => {
    const current = session
    await closeLogin()
    if (session === current) current?.retry(site)
  }
  const connect = async (site: Site) => {
    const id = ++loginId
    setLogin(site)
    dialog.showModal()
    const poll = async () => {
      if (loginId !== id) return
      try {
        const raw = await siteSearch.poll('login')
        if (loginId !== id) return
        if (raw && JSON.parse(raw).status === 'connected') return void resume(site)
        loginTimer = setTimeout(poll, 300)
      } catch { if (loginId === id) void closeLogin() }
    }
    try {
      await siteSearch.start(site, submitted, bounds())
      await poll()
    } catch { if (loginId === id) void closeLogin() }
  }

  const expand = (item: SearchItem) => {
    if (!item.truncated) return Promise.resolve(item)
    const cached = expanded.get(item)
    if (cached) return cached
    const pending = siteSearch.detail(item.href).then(text => {
      if (!text?.trim() || text.trim().length < item.excerpt.length) throw new Error()
      return { ...item, excerpt: text.trim(), truncated: false }
    }).catch(() => {
      expanded.delete(item)
      return item
    })
    expanded.set(item, pending)
    return pending
  }
  let readId = 0
  const read = async (item?: SearchItem) => {
    const id = ++readId
    setDetail(item)
    setReading(!!item?.truncated)
    if (!item?.truncated) return
    const full = await expand(item)
    if (id !== readId || disposed) return
    setDetail(full)
    setReading(false)
  }
  createEffect(active, item => { void read(item) })
  const copy = async () => {
    try {
      const full = await Promise.all(selected().map(expand))
      await navigator.clipboard.writeText(full.map(row => [row.title, row.excerpt, row.href].join('\n')).join('\n\n'))
      setCopyStatus(t('Copied.'))
    } catch { setCopyStatus(t('Copy failed.')) }
  }
  const insert = async (entries: SearchItem[]) => {
    if (saving()) return
    setSaving(true)
    setNotice('')
    try {
      const full = entries.some(item => item.truncated) ? await Promise.all(entries.map(expand)) : entries
      if (disposed) return
      if (full.some(item => item.truncated)) {
        setNotice(t('Could not load the full text. Open the original or retry.'))
        return
      }
      const saved = props.onInsert(full)
      if (saved === true) return props.onClose()
      if (!saved) throw new Error()
      const paths = await saved
      setSelected(current => current.filter(item => !entries.some(entry => entry.href === item.href)))
      setNotice(t('Saved to {0}', paths.join(' · ')))
    } catch { setNotice(t('Could not save')) }
    finally { setSaving(false) }
  }
  return <section class="source-panel" aria-label={t('Search sources')} data-activate-on-release>
    <header class="sources-heading">
      <button type="button" onClick={props.onClose} aria-label={t('Back')} title={t('Back')}>‹</button>
      <strong>{t('Search sources')}</strong>
    </header>
    <div class="source-controls">
      <form class="source-field" onSubmit={event => { event.preventDefault(); void run() }}>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
        </svg>
        <input type="search" ref={input} value={query()} aria-label={t('Keywords')} placeholder={t('Search X or Zhihu, or paste an X post link')}
          onInput={event => {
            setQuery(event.currentTarget.value)
            if (!event.currentTarget.value && result() !== blank) void reset()
          }} />
        <button type="submit" disabled={!query().trim()}>{t('Search')}</button>
      </form>
      <div class="source-tabs">
        <For each={SITES}>{site =>
          <button aria-pressed={sites().includes(site) ? 'true' : 'false'}
            disabled={sites().length === 1 && sites().includes(site)} onClick={() => toggle(site)}>
            <Show when={sites().includes(site)}><span aria-hidden="true">✓ </span></Show>{label(site)}
          </button>
        }</For>
      </div>
      <Show when={result() === blank && recent().length}>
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
                  choose(entry.sites)
                  void run(entry.sites, entry.query)
                }}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                    <circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" />
                  </svg>
                  <span>{entry.query}</span>
                  <small>{entry.sites.map(label).join(' · ')}</small>
                </button>
                <button aria-label={t('Remove {0} from {1} search history', entry.query, entry.sites.map(label).join(' · '))}
                  onClick={() => setRecent(saveSearches(recent().filter(item => item !== entry)))}>×</button>
              </div>
            }</For>
          </div>
        </section>
      </Show>
    </div>
    <Show when={result() !== blank && !items().length && (result().busy || !result().issues.length)}>
      <div class="source-notice" role="status">
        <Show when={result().busy}>
          <strong>{t('Searching…')}</strong>
          <button onClick={() => void reset()}>{t('Cancel')}</button>
        </Show>
        <Show when={!result().busy && !result().issues.length}><strong>{t('No matches found.')}</strong></Show>
      </div>
    </Show>
    <Show when={result().issues.length}>
      <div class={items().length ? 'source-issues' : 'source-notice'} role="status">
        <For each={result().issues}>{issue =>
          <div class="source-issue">
            <Show when={issue.kind === 'login'} fallback={<>
              <span>{label(issue.site)} · {issue.kind === 'timeout' ? t('Search timed out.') : t('Could not read results.')}</span>
              <button onClick={() => session?.retry(issue.site)}>{t('Retry')}</button>
            </>}>
              <Show when={!items().length && issue.site === 'x'}>
                <small>{t('X may restrict accounts for automated access. You can paste a public post link without signing in.')}</small>
              </Show>
              <button onClick={() => void connect(issue.site)}>{t('Sign in on {0}', label(issue.site))}</button>
            </Show>
          </div>
        }</For>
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
              <button onClick={() => { setOriginal(undefined); setActive(item) }}>
                <SourceMark site={item.site} /><strong>{item.title}</strong><span>{item.excerpt}</span>
              </button>
            </div>
          }</For>
        </div>
        <Show when={original()} keyed fallback={
          <Show when={detail()} keyed>{item =>
            <article class="source-detail">
              <div class="source-tools">
                <SourceMark site={item.site} />
                <button onClick={() => setOriginal(item.href)}>{t('View original')}</button>
                <button disabled={saving() || reading()} onClick={() => void insert([item])}>{t('Insert into Markdown')}</button>
              </div>
              <h2>{item.title}</h2>
              <p>{item.excerpt}</p>
              <Show when={reading()}><small role="status">{t('Reading…')}</small></Show>
              <Show when={!reading() && item.truncated}>
                <button onClick={() => void read(active())}>{t('Could not load. Retry')}</button>
              </Show>
              <button class="source-link" onClick={() => setOriginal(item.href)}>{item.href}</button>
            </article>
          }</Show>
        }>{url => <BrowserPanel request={{ url, id: 1 }} onClose={() => setOriginal(undefined)}
            onExternal={href => props.onExternal?.(href)} onSource={() => setOriginal(undefined)} />}</Show>
      </div>
    </Show>
    <Show when={items().length && (result().busy || result().more || page() > 0 || result().rows.length > PAGE_SIZE)}>
      <nav class="source-pages" aria-label={t('Result pages')}>
        <button disabled={page() === 0 || result().busy}
          onClick={() => turnPage(page() - 1)}>{t('Previous page')}</button>
        <span aria-live="polite">{t('Page {0}', page() + 1)} · {page() * PAGE_SIZE + 1}–{page() * PAGE_SIZE + items().length}</span>
        <Show when={result().busy} fallback={
          <button disabled={!result().more && (page() + 1) * PAGE_SIZE >= result().rows.length}
            onClick={() => turnPage(page() + (items().length === PAGE_SIZE ? 1 : 0))}>{t('Next page')}</button>
        }>
          <span>{t('Searching…')}</span>
          <button onClick={() => void reset()}>{t('Cancel')}</button>
        </Show>
      </nav>
    </Show>
    <Show when={selected().length}>
      <footer class="source-actions">
        <button onClick={() => { setSelected([]); setNotice('') }}>{t('Cancel')}</button>
        <button onClick={copy}>{t('Copy selected sources')}</button>
        <span role="status">{copyStatus()}</span>
        <button class="source-connect" disabled={saving()} onClick={() => void insert(selected())}>{t('Insert selected ({0})', selected().length)}</button>
      </footer>
    </Show>
    <Show when={saving() || notice()}>
      <div class="source-save-status" role="status">{saving() ? t('Saving…') : notice()}</div>
    </Show>
    <dialog class="source-login" ref={dialog} onCancel={event => { event.preventDefault(); void closeLogin() }}>
      <div class="source-actions">
        <button onClick={() => void closeLogin()}>{t('Cancel')}</button>
        <strong>{login() === 'x' ? 'x.com' : t('Scan with Zhihu') + ' · www.zhihu.com'}</strong>
        <button onClick={() => login() && void resume(login()!)}>{t('Done')}</button>
      </div>
      <Show when={login() === 'x'}>
        <p class="source-login-help">{t('Use your X email, username or phone. If you signed up with Google or Apple and need an X password, choose “Forgot password?” on X.')}</p>
      </Show>
      <div class="source-login-page" ref={loginPage} />
    </dialog>
  </section>
}
