import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { t } from '../i18n'
import { postLink, publicationTime, sourceByline, preferredSites, recentSearches, rememberSites, saveSearches, siteSearch, sourceMedia, sourceKey, SITES, type RecentSearch, type SearchItem, type Site } from '../io/siteSearch'
import { PAGE_SIZE, sourceSession, type SearchSnapshot } from '../io/sourceSession'
import type { SourceDownload } from '../core/sourceNotes'
import { sourceStore } from '../io/sourceStore'
import { Highlight, sourceSnippet, SourceBody, SourcePreview, createSourceTranslation } from './SourcePreview'
import BrowserPanel from './BrowserPanel'
import './sourceSearch.css'

const label = (site: Site) => site === 'x' ? 'X' : t('Zhihu')
const blank: SearchSnapshot = { rows: [], issues: [], busy: false, more: false }

function mediaLabel(item: SearchItem) {
  const images = item.media?.filter(media => media.kind === 'image').length ?? 0
  const videos = (item.media?.length ?? 0) - images
  return [images && t('Image') + ' × ' + images, videos && t('Video') + ' × ' + videos].filter(Boolean).join(' · ')
}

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
  onResearch?: (items: SearchItem[]) => void
  onInsert: (items: SearchItem[], job?: SourceDownload) => boolean | Promise<boolean | string[]>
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
  const [storageError, setStorageError] = createSignal(false)
  const [localOnly, setLocalOnly] = createSignal(false)
  const [showMedia, setShowMedia] = createSignal(false)
  const [progress, setProgress] = createSignal('')
  let download: AbortController | undefined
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
    download?.abort()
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

  const storageFailed = () => setStorageError(true)
  const store = (query: string, items: SearchItem[]) => {
    void sourceStore.save(query, items).catch(storageFailed)
  }
  const forget = (entry?: RecentSearch) => {
    setRecent(saveSearches(entry ? recent().filter(item => item !== entry) : []))
    void sourceStore.clear(entry).catch(storageFailed)
  }
  const display = (snapshot: SearchSnapshot) => {
    setResult(snapshot)
    const index = Math.min(requested, Math.max(0, Math.ceil(snapshot.rows.length / PAGE_SIZE) - 1))
    const batch = snapshot.rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)
    const current = active()
    if (!current || !batch.includes(current)) {
      const refreshed = current && batch.find(row => sourceKey(row) === sourceKey(current))
      if (!refreshed) {
        setOriginal(undefined)
        if (list) list.scrollTop = 0
      }
      setActive(refreshed ?? batch[0])
    }
    setPage(index)
    setItems(batch)
  }
  const turnPage = (index: number) => {
    requested = index
    display(result())
    if (result().more) session?.next(index)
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
    const local = localOnly()
    setStorageError(false)
    if (!local) setRecent(saveSearches([entry, ...recent().filter(item =>
      item.sites.join() !== targets.join() || item.query !== entry.query)]))
    setResult({ ...blank, busy: true })
    await closed
    if (id !== generation) return
    let offset = 0
    const load = async () => {
      try {
        const batch = await sourceStore.load(entry, offset)
        offset += batch.items.length
        return batch
      } catch {
        if (id === generation) storageFailed()
        return { items: [], more: false }
      }
    }
    const previous = await load()
    if (id !== generation) return
    session = sourceSession(entry.query, local ? [] : targets, display, previous.items,
      rows => store(entry.query, rows), previous.more ? load : undefined)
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

  // Share one public lookup between failed images and missing video posters.
  const fallback = new WeakMap<SearchItem, ReturnType<typeof siteSearch.post>>()
  const publicPost = (item: SearchItem) => {
    const pending = fallback.get(item)
    if (pending) return pending
    const lookup = siteSearch.post(item.href).catch(error => { fallback.delete(item); throw error })
    fallback.set(item, lookup)
    return lookup
  }
  const refreshMedia = async (item: SearchItem) => {
    if (item.site !== 'x') return []
    const id = generation
    const post = await publicPost(item).catch(() => undefined)
    const media = sourceMedia('x', post?.media)
    if (media.length && !disposed && id === generation && media.length >= (item.media?.length ?? 0)) {
      item.media = media
      item.missingMedia = false
      store(submitted, [item])
    }
    return media
  }
  const expand = (item: SearchItem) => {
    if (!item.truncated) {
      if (item.missingMedia && !item.media?.length) return refreshMedia(item).then(() => ({ ...item }))
      return Promise.resolve(item)
    }
    const cached = expanded.get(item)
    if (cached) return cached
    const id = generation
    const pending = (async () => {
      const min = item.excerpt.replace(/(?:…|\.\.\.)$/, '').trim().length
      const post = item.site === 'x' ? await publicPost(item).catch(() => null) : null
      const result = post?.excerpt?.trim() && post.excerpt.trim().length >= min ? post : await siteSearch.detail(item.href)
      const text = result?.excerpt?.trim()
      if (!text || text.length < min) throw new Error()
      const media = sourceMedia(item.site, result?.media)
      const full = { ...item, excerpt: text, truncated: false, media: media.length ? media : item.media,
        publishedAt: publicationTime({ href: item.href, publishedAt: result?.publishedAt ?? item.publishedAt }) }
      if (full.missingMedia && !full.media?.length) await refreshMedia(full)
      if (!disposed && id === generation) store(submitted, [full])
      return full
    })().catch(() => {
      expanded.delete(item)
      return item
    })
    expanded.set(item, pending)
    return pending
  }
  let readId = 0
  const read = async (item?: SearchItem, fetch = true) => {
    const id = ++readId
    setDetail(item)
    setReading(fetch && !!(item?.truncated || item?.missingMedia))
    if (!fetch || (!item?.truncated && !item?.missingMedia)) return
    const full = await expand(item)
    if (id !== readId || disposed) return
    setDetail(full)
    setReading(false)
  }
  createEffect(active, item => {
    setShowMedia(!localOnly())
    void read(item, !localOnly())
  })
  const copy = async () => {
    try {
      const full = localOnly() ? selected() : await Promise.all(selected().map(expand))
      await navigator.clipboard.writeText(full.map(row => [row.title, row.excerpt, row.href].join('\n')).join('\n\n'))
      setCopyStatus(t('Copied.'))
    } catch { setCopyStatus(t('Copy failed.')) }
  }
  const insert = async (entries: SearchItem[]) => {
    if (saving()) return
    const controller = download = new AbortController()
    setSaving(true)
    setProgress('')
    setNotice('')
    try {
      const full = entries.some(item => item.truncated || item.missingMedia) ? await Promise.all(entries.map(expand)) : entries
      if (disposed || controller.signal.aborted) return
      if (full.some(item => item.truncated)) {
        setNotice(t('Could not load the full text. Open the original or retry.'))
        return
      }
      const saved = await (full.some(item => item.media?.length)
        ? props.onInsert(full, { signal: controller.signal, progress: setProgress })
        : props.onInsert(full))
      if (saved === true) return props.onClose()
      if (!saved) throw new Error()
      setSelected(current => current.filter(item => !entries.some(entry => sourceKey(entry) === sourceKey(item))))
      setNotice(t('Saved to {0}', saved.join(' · ')))
    } catch (reason) {
      if (!controller.signal.aborted) setNotice((reason instanceof Error ? reason.message : String(reason)) || t('Could not save'))
    } finally { setSaving(false); download = undefined }
  }
  return <section class="source-panel" aria-label={t('Search sources')} data-activate-on-release>
    <header class="sources-heading">
      <button type="button" onClick={props.onClose} aria-label={t('Back')} title={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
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
      <div class="source-filters">
        <div class="source-tabs">
          <For each={SITES}>{site =>
            <button aria-pressed={sites().includes(site) ? 'true' : 'false'}
              disabled={sites().length === 1 && sites().includes(site)} onClick={() => toggle(site)}>
              <Show when={sites().includes(site)}><span aria-hidden="true">✓ </span></Show>{label(site)}
            </button>
          }</For>
        </div>
        <label class="source-local">
          <input type="checkbox" checked={localOnly()} disabled={saving()} onChange={event => {
            setLocalOnly(event.currentTarget.checked)
            void reset()
          }} />
          {t('Search locally only')}
        </label>
        <Show when={result().cached}><small class="source-cached">{t('{0} saved results', result().cached! + (result().moreCached ? '+' : ''))}</small></Show>
      </div>
      <Show when={storageError()}><small role="alert">{t('Local search storage unavailable')}</small></Show>
      <Show when={result() === blank && recent().length}>
        <section class="source-recent" aria-label={t('Recent searches')}>
          <header>
            <span>{t('Recent searches')}</span>
            <button onClick={() => forget()} title={t('Clear searches and saved results')}>{t('Clear')}</button>
          </header>
          <div class="source-recent-list">
            <For each={recent()}>{entry =>
              <div class="source-recent-row">
                <button class="source-repeat" title={[entry.query, ...entry.sites.map(label)].join(' · ')} onClick={() => {
                  setQuery(entry.query)
                  choose(entry.sites)
                  void run(entry.sites, entry.query)
                }}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                    <circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" />
                  </svg>
                  <span>{entry.query}</span>
                </button>
                <button aria-label={t('Remove {0} from {1} search history', entry.query, entry.sites.map(label).join(' · '))}
                  onClick={() => forget(entry)}>×</button>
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
              <input type="checkbox" aria-label={item.title} checked={selected().some(row => sourceKey(row) === sourceKey(item))}
                onChange={event => {
                  setCopyStatus('')
                  setSelected(rows => event.currentTarget.checked
                    ? [...rows, item] : rows.filter(row => sourceKey(row) !== sourceKey(item)))
                }} />
              <button onClick={() => { setOriginal(undefined); setActive(item) }}>
                <div class="source-meta"><strong>{item.title}</strong><SourceMark site={item.site} /></div>
                <span><Highlight text={sourceSnippet(item, submitted)} query={submitted} /></span>
                <Show when={item.media?.length}><small>{mediaLabel(item)}</small></Show>
              </button>
            </div>
          }</For>
        </div>
        <Show when={original()} keyed fallback={
          <Show when={detail()} keyed>{item => {
            const byline = sourceByline(item)
            const translation = createSourceTranslation(item, () => store(submitted, [item]))
            return <article class="source-detail">
              <div class="source-page">
                <div class="source-tools">
                  <div class="source-byline">
                    <h2>{t('Source · ')}<a class="source-open" href={item.href} title={item.title}
                      onClick={event => { event.preventDefault(); setOriginal(item.href) }}>{byline.name}</a>
                      <Show when={byline.date}>{date => <time datetime={byline.timestamp}> · {date()}</time>}</Show>
                    </h2>
                  </div>
                  <div class="source-commands">
                    <Show when={translation.available && !reading() && !item.truncated}>
                      <button class="source-translate" onClick={translation.toggle}
                        title={translation.busy() ? t('Cancel') : translation.translated() ? t('Show original') : t('Translate to Chinese')}>
                        {translation.busy() ? t('Translating…') : translation.translated() ? t('Show original') : t('Translate')}
                      </button>
                    </Show>
                    <button disabled={saving() || reading()} onClick={() => void insert([item])}>{t('Import to Markdown')}</button>
                    <SourceMark site={item.site} />
                  </div>
                </div>
                <Show when={translation.error()}><small role="alert">{translation.error()}</small></Show>
                <SourceBody text={translation.translated() || item.excerpt} query={submitted}
                  translated={!!translation.translated()} open={setOriginal} />
                <Show when={showMedia()} fallback={
                  <Show when={item.media?.length || item.missingMedia}>
                    <button class="source-load-media" onClick={() => {
                      setShowMedia(true)
                      if (!item.media?.length) void read(item)
                    }}>{t('Load online preview')}</button>
                  </Show>
                }><SourcePreview item={item} refresh={() => refreshMedia(item)} /></Show>
                <Show when={showMedia() && !reading() && item.missingMedia && !item.media?.length}>
                  <button onClick={() => { fallback.delete(item); void read(item) }}>{t('Retry')}</button>
                </Show>
                <Show when={reading()}><small role="status">{t('Reading…')}</small></Show>
                <Show when={!reading() && item.truncated}>
                  <button onClick={() => void read(active())}>{localOnly() ? t('Load full text online') : t('Could not load. Retry')}</button>
                </Show>
              </div>
            </article>
          }}</Show>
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
        <Show when={props.onResearch}>
          <button disabled={saving()} onClick={() => props.onResearch?.(selected())}>{t('Add to Research')}</button>
        </Show>
        <span role="status">{copyStatus()}</span>
        <button class="source-connect" disabled={saving()} onClick={() => void insert(selected())}>{t('Insert selected ({0})', selected().length)}</button>
      </footer>
    </Show>
    <Show when={saving() || notice()}>
      <div class="source-save-status" role="status">
        {saving() ? progress() || t('Saving…') : notice()}
        <Show when={saving()}><button onClick={() => download?.abort()}>{t('Cancel')}</button></Show>
      </div>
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
