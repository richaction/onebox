import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import { researchResults } from '../io/researchResults'
import type { ResearchActivity } from './Research'
import { t } from '../i18n'
import { isAnimation, postLink, publicationTime, sourceByline, preferredSites, recentSearches, rememberSites, saveSearches, siteSearch, sourceMedia, sourceKey, SITES, type RecentSearch, type SearchItem, type Site } from '../io/siteSearch'
import { PAGE_SIZE, sourceSession, type SearchSnapshot } from '../io/sourceSession'
import type { SourceDownload } from '../core/sourceNotes'
import { sourceStore } from '../io/sourceStore'
import { Highlight, sourceSnippet, SourceBody, SourcePreview, SourceThumbnails, createSourceTranslation } from './SourcePreview'
import BrowserPanel from './BrowserPanel'
import ContextMenu from './ContextMenu'
import { createSiteLogin } from './SiteLogin'
import './sourceSearch.css'

const label = (site: SearchItem['site']) => site === 'official' ? t('Official channels') : site === 'x' ? 'X' : t('Zhihu')
const blank: SearchSnapshot = { rows: [], issues: [], busy: false, more: false }

function mediaLabel(item: SearchItem) {
  const counts = { image: 0, animation: 0, video: 0 }
  for (const media of item.media ?? []) counts[isAnimation(media) ? 'animation' : media.kind]++
  return [
    counts.image && t('Image') + ' × ' + counts.image,
    counts.animation && t('Animated image') + ' × ' + counts.animation,
    counts.video && t('Video') + ' × ' + counts.video,
  ].filter(Boolean).join(' · ')
}

function SourceMark(props: { site: SearchItem['site'] }) {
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
  visible?: boolean
  siteSearch?: boolean
  onActivity?: (activity?: ResearchActivity) => void
  onHistory?: () => void
  onInsert: (items: SearchItem[], job?: SourceDownload) => boolean | Promise<boolean | string[]>
  onExternal?: (url: string) => void
}) {
  const research = props.siteSearch !== undefined
  const history = recentSearches()
  const resume = research && history[0]?.resume ? history[0] : undefined
  const [sites, setSites] = createSignal<Site[]>(resume?.sites.length ? resume.sites : research ? [...SITES] : preferredSites())
  const [query, setQuery] = createSignal(resume?.query ?? '')
  const [recent, setRecent] = createSignal(history)
  const [result, setResult] = createSignal(blank)
  const [page, setPage] = createSignal(0)
  const [filter, setFilter] = createSignal<SearchItem['site']>()
  const filtered = (snapshot: SearchSnapshot, site = filter()) => site ? snapshot.rows.filter(row => row.site === site) : snapshot.rows
  const [items, setItems] = createSignal<SearchItem[]>([])
  const [active, setActive] = createSignal<SearchItem>()
  const [selected, setSelected] = createSignal<SearchItem[]>([])
  const [copyStatus, setCopyStatus] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [storageError, setStorageError] = createSignal('')
  const [savedCount, setSavedCount] = createSignal(0)
  const savedKeys = new Set<string>()
  let pendingWrites = 0
  const [localOnly, setLocalOnly] = createSignal(false)
  const restored = new WeakSet<SearchItem>()
  const [showMedia, setShowMedia] = createSignal(false)
  const [progress, setProgress] = createSignal('')
  let download: AbortController | undefined
  const [saving, setSaving] = createSignal(false)
  const { connect, Login } = createSiteLogin()
  const [original, setOriginal] = createSignal<string>()
  const [detail, setDetail] = createSignal<SearchItem>()
  const [reading, setReading] = createSignal(false)
  const expanded = new WeakMap<SearchItem, Promise<SearchItem>>()
  let input!: HTMLInputElement
  let list: HTMLDivElement | undefined
  let session: ReturnType<typeof sourceSession> | undefined
  let disposed = false
  let generation = 0
  let requested = 0
  let submitted = ''
  let submittedSites: Site[] = []
  let latest = blank
  const dismissed = new Set<string>()
  const [removed, setRemoved] = createSignal<SearchItem>()
  const [rowMenu, setRowMenu] = createSignal<{ x: number; y: number; item: SearchItem }>()
  const closeRowMenu = () => setRowMenu(undefined)
  onCleanup(() => {
    disposed = true
    download?.abort()
    generation++
    void session?.close()
  })
  // The parent passes a computed prop. Read it in the tracked phase so
  // Solid can initialize it before the focus side effect runs.
  createEffect(() => props.visible !== false, visible => {
    if (visible) {
      input.focus()
      if (resume && !generation) void run(sites(), resume.query, 'restore')
    } else {
      closeRowMenu()
      closeClipMenu()
      setOriginal(undefined)
      input.blur()
    }
  })
  const [clipMenu, setClipMenu] = createSignal<{ x: number; y: number; excerpt: string; range: Range }>()
  const closeClipMenu = () => setClipMenu(undefined)
  let prose: HTMLDivElement | undefined
  const proseSelection = () => {
    const selected = document.getSelection()
    const body = prose?.querySelector('.source-prose')
    if (body && selected?.rangeCount && !selected.isCollapsed &&
      body.contains(selected.anchorNode) && body.contains(selected.focusNode)) return selected
  }
  const selection = () => proseSelection()?.toString().trim() ?? ''
  const openClipMenu = (event: MouseEvent) => {
    if (!research || reading() || saving()) return
    // Catch the secondary press before WebKit changes the selection, including Ctrl-click.
    if (event.type !== 'contextmenu' && event.button !== 2 && !(event.button === 0 && event.ctrlKey)) return
    if (clipMenu() && event.type !== 'pointerdown') {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const selected = proseSelection()
    const excerpt = selected?.toString().trim()
    if (!selected || !excerpt) return
    event.preventDefault()
    event.stopPropagation()
    setClipMenu({ x: event.clientX, y: event.clientY, excerpt, range: selected.getRangeAt(0).cloneRange() })
  }
  // Menu keyboard focus can hide or clear the native selection in WKWebView.
  createEffect(clipMenu, menu => {
    if (!menu || !globalThis.CSS?.highlights || !globalThis.Highlight) return
    const highlight = new globalThis.Highlight(menu.range)
    CSS.highlights.set('onebox-source-clip', highlight)
    return () => {
      if (CSS.highlights.get('onebox-source-clip') === highlight) CSS.highlights.delete('onebox-source-clip')
    }
  })

  const storageFailed = (error?: unknown) => setStorageError(String(error).includes('search cache full')
    ? t('Search cache full. Clear saved results to cache more. Your notes are unaffected.')
    : t('Local search storage unavailable'))
  // Count only keys read from SQLite or acknowledged after a committed write.
  // A fresh hit may replace a cached row without changing its identity.
  const updateStatus = (snapshot: SearchSnapshot) => {
    const count = snapshot.rows.reduce((n, row) => n + Number(savedKeys.has(sourceKey(row))), 0)
    setSavedCount(count)
    if (snapshot === blank) props.onActivity?.()
    else if (snapshot.busy || pendingWrites) props.onActivity?.('running')
    else if (snapshot.rows.length) props.onActivity?.(count === snapshot.rows.length ? 'ready' : 'failed')
    else props.onActivity?.(snapshot.issues.length ? 'failed' : 'summary')
  }
  const store = async (query: string, items: SearchItem[], initial = false) => {
    const id = generation
    if (initial) pendingWrites++
    try {
      await sourceStore.save(query, items)
      if (id === generation) for (const item of items) savedKeys.add(sourceKey(item))
    } catch (error) {
      if (id === generation) storageFailed(error)
    } finally {
      if (id === generation) {
        if (initial) pendingWrites--
        updateStatus(result())
      }
    }
  }
  const forget = (entry?: RecentSearch) => {
    setRecent(saveSearches(entry ? recent().filter(item => item !== entry) : []))
    void sourceStore.clear(entry).catch(storageFailed)
  }
  const display = (snapshot: SearchSnapshot, rows = filtered(snapshot), replacement?: number) => {
    setResult(snapshot)
    updateStatus(snapshot)
    const index = Math.min(requested, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1))
    const batch = rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)
    const current = active()
    if (!current || !batch.includes(current)) {
      const refreshed = current && batch.find(row => sourceKey(row) === sourceKey(current))
      if (!refreshed) {
        setOriginal(undefined)
        if (list && replacement === undefined) list.scrollTop = 0
      }
      setActive(refreshed ?? batch[replacement ?? 0] ?? batch.at(-1))
    }
    setPage(index)
    setItems(batch)
    return index
  }
  // Keep the unfiltered snapshot for undo and stable SQLite page offsets.
  const publish = (snapshot: SearchSnapshot, replacement?: number) => {
    latest = snapshot
    if (!dismissed.size) return display(snapshot)
    const rows = snapshot.rows.filter(item => !dismissed.has(sourceKey(item)))
    const visible = { ...snapshot, rows }
    const matches = filtered(visible)
    if (filter() && !matches.length) {
      setFilter(undefined)
      requested = 0
    }
    const index = display(visible, matches.length ? matches : rows, replacement)
    if (!rows.length && snapshot.moreCached && !snapshot.busy) session?.next(Math.floor(snapshot.rows.length / PAGE_SIZE))
    return index
  }
  const dismiss = (item: SearchItem, hidden: boolean) => {
    const id = generation
    void sourceStore.dismiss(submitted, item, hidden).catch(error => {
      if (id === generation) storageFailed(error)
    })
    const key = sourceKey(item)
    if (hidden) dismissed.add(key)
    else dismissed.delete(key)
    setRemoved(hidden ? item : undefined)
    setNotice('')
    const current = active()
    const replace = hidden && current && sourceKey(current) === key
    requested = publish(latest, replace ? items().indexOf(current) : undefined)
  }
  const turnPage = (index: number) => {
    requested = index
    display(result())
    if (result().more && (!research || (index + 1) * PAGE_SIZE >= filtered(result()).length)) session?.next(index)
  }
  const reset = (starting = false) => {
    generation++
    submitted = ''
    if (!starting && research && recent()[0]?.resume) {
      setRecent(saveSearches(recent().map(item => ({ ...item, resume: undefined }))))
    }
    const closed = session?.close()
    session = undefined
    requested = 0
    latest = blank
    savedKeys.clear()
    pendingWrites = 0
    dismissed.clear()
    setRemoved(undefined)
    closeRowMenu()
    setFilter(undefined)
    display(blank)
    setNotice('')
    setCopyStatus('')
    return closed
  }
  const choose = (values: Site[]) => {
    setSites(values)
    if (!research) rememberSites(values)
  }
  const toggle = (site: Site) => {
    const next = SITES.filter(value => value === site ? !sites().includes(value) : sites().includes(value))
    if (research || next.length) choose(next)
  }
  const run = async (values = sites(), text = query(), mode: 'search' | 'history' | 'restore' = 'search') => {
    const keyword = text.trim()
    if (!keyword) return
    const link = postLink(keyword)
    const targets: Site[] = link ? ['x'] : props.siteSearch === false ? [] : values
    if (props.siteSearch && !targets.length) return
    const term = (link || keyword).toLowerCase()
    if (research && result().busy && submitted.toLowerCase() === term && submittedSites.join() === targets.join()) return
    const closed = reset(true)
    const id = generation
    submitted = link || keyword
    submittedSites = targets
    const entry = { sites: targets, query: submitted, ...(props.siteSearch === false && !link && { official: true }) }
    const local = (research && mode !== 'search') || localOnly()
    setStorageError('')
    if (!localOnly() && mode !== 'restore') {
      const older = recent().filter(item => item.sites.join() !== targets.join() || item.query.toLowerCase() !== term)
        .map(({ resume: _, ...item }) => item)
      setRecent(saveSearches([{ ...entry, ...(research && { resume: true }) }, ...older]))
    }
    setResult({ ...blank, busy: true })
    props.onActivity?.('running')
    await closed
    if (id !== generation) return
    let offset = 0
    const load = async (): ReturnType<typeof sourceStore.load> => {
      try {
        const batch = await sourceStore.load(entry, offset)
        offset += batch.items.length
        if (id === generation) for (const item of batch.items) {
          savedKeys.add(sourceKey(item))
          if (research) restored.add(item)
        }
        return batch
      } catch {
        if (id === generation) storageFailed()
        return { items: [], more: false }
      }
    }
    const first = await load()
    if (id !== generation) return
    if (research) first.dismissed?.forEach(key => dismissed.add(key))
    // Finish reading this keyword's saved hits before new writes can shift
    // offsets. Leave unrelated full-text matches and the legacy search paged.
    const previous = [...first.items]
    let more = first.more
    while (research && more && offset < (first.remembered ?? 0)) {
      const next = await load()
      if (id !== generation) return
      previous.push(...next.items)
      more = next.more && next.items.length > 0
    }
    const save = (rows: SearchItem[]) => void store(entry.query, rows, true)
    const loadMore = more ? load : undefined
    const knownLink = research && link && (savedKeys.has(link) || dismissed.has(link))
    session = research && !link && !local
      ? researchResults(entry.query, targets, publish, previous, save, loadMore, dismissed)
      : sourceSession(entry.query, local || knownLink ? [] : targets, publish, previous, save, loadMore)
    session.start()
  }
  const signIn = async (site: SearchItem['site']) => {
    if (site === 'official') return
    const current = session
    if (await connect(site, submitted) && !disposed && session === current) current?.retry(site)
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
    if (item.site === 'official') return []
    const id = generation
    const post = await (item.site === 'x' ? publicPost(item) : siteSearch.detail(item.href)).catch(() => undefined)
    const media = sourceMedia(item.site, post?.media)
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
      const media = item.site === 'official' ? [] : sourceMedia(item.site, result?.media)
      if (!text && !item.excerpt && media.length) return { ...item, media, truncated: false }
      if (!text || text.length < min) throw new Error()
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
    closeClipMenu()
    setDetail(item)
    setReading(fetch && !!(item?.truncated || item?.missingMedia))
    if (!fetch || (!item?.truncated && !item?.missingMedia)) return
    const full = await expand(item)
    if (id !== readId || disposed) return
    setDetail(full)
    setReading(false)
  }
  createEffect(() => [active(), !localOnly()] as const, ([item, online]) => {
    setShowMedia(online)
    void read(item, online && !(item && restored.has(item)))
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
    setRemoved(undefined)
    setProgress('')
    setNotice('')
    try {
      const full = !research && entries.some(item => item.truncated || item.missingMedia) ? await Promise.all(entries.map(expand)) : entries
      if (disposed || controller.signal.aborted) return
      if (full.some(item => item.truncated)) {
        setNotice(t('Could not load the full text. Open the original or retry.'))
        return
      }
      let unavailable = full.some(item => item.missingMedia && !item.media?.length)
      const saved = await (full.some(item => item.media?.length)
        ? props.onInsert(full, { signal: controller.signal, progress: setProgress, unavailable: () => { unavailable = true } })
        : props.onInsert(full))
      if (saved === true) return props.onClose()
      if (!saved) throw new Error()
      setSelected(current => current.filter(item => !entries.some(entry => sourceKey(entry) === sourceKey(item))))
      setNotice(t('Saved to {0}', saved.join(' · ')) + (unavailable
        ? ' · ' + t('Some attachments could not be downloaded. See the original source.') : ''))
    } catch (reason) {
      if (!controller.signal.aborted) setNotice((reason instanceof Error ? reason.message : String(reason)) || t('Could not save'))
    } finally { setSaving(false); download = undefined }
  }
  const stop = () => {
    const current = session
    if (!current) return
    void current.close()
    session = undefined
    publish({ ...latest, busy: false, more: false, moreCached: false })
  }
  const insertClip = async (item: SearchItem, excerpt: string, displayed = item.excerpt) => {
    if (saving() || reading() || item !== detail()) return
    // Resolve media on the original record so an excerpt never replaces cached text.
    if (item.missingMedia && !item.media?.length) await refreshMedia(item)
    if (disposed || item !== detail()) return
    await insert([{ ...item, excerpt: excerpt || displayed, translation: undefined,
      truncated: !excerpt && !!displayed.trim() && item.truncated }])
    if (excerpt && selection() === excerpt) document.getSelection()?.removeAllRanges()
  }
  return <section class={['source-panel', { 'source-research': research }]} hidden={props.visible === false}
    aria-label={research ? 'Research' : t('Search sources')} data-activate-on-release>
    <header class="sources-heading">
      <button type="button" onClick={props.onClose} aria-label={t('Back')} title={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{research ? 'Research' : t('Search sources')}</strong>
      <Show when={props.onHistory}><button class="source-archive" onClick={props.onHistory}>{t('Previous reports')}</button></Show>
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
        <button type="submit" disabled={!query().trim() || (props.siteSearch && !sites().length && !postLink(query().trim()))}>{t('Search')}</button>
      </form>
      <div class="source-filters">
        <Show when={props.siteSearch !== false && (!research || !result().rows.length)}><div class="source-tabs">
          <For each={SITES}>{site =>
            <button aria-pressed={sites().includes(site) ? 'true' : 'false'}
              disabled={!research && sites().length === 1 && sites().includes(site)} onClick={() => toggle(site)}>
              <Show when={sites().includes(site)}><span aria-hidden="true">✓ </span></Show>{label(site)}
            </button>
          }</For>
        </div></Show>
        <Show when={!research}><label class="source-local">
          <input type="checkbox" checked={localOnly()} disabled={saving()} onChange={event => {
            setLocalOnly(event.currentTarget.checked)
            void reset()
          }} />
          {t('Search locally only')}
        </label></Show>
        <Show when={research && result().rows.length}>
          <div class="source-tabs">
            <For each={[undefined, ...SITES] as const}>{site => {
              const count = () => site ? result().rows.filter(row => row.site === site).length : result().rows.length
              return <Show when={count()}><button aria-pressed={filter() === site ? 'true' : 'false'}
                onClick={() => { setFilter(site); requested = 0; display(result(), site ? filtered(result(), site) : result().rows) }}>
                {site ? label(site) : t('All')} {count()}
              </button></Show>
            }}</For>
          </div>
        </Show>
        <Show when={result().rows.length}>
          <small class="source-cached">{t('{0} of {1} saved locally', savedCount(), result().rows.length)}</small>
        </Show>
      </div>
      <Show when={storageError()}><small role="alert">{storageError()}</small></Show>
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
                  const targets = props.siteSearch && !entry.sites.length ? [...SITES] : entry.sites
                  choose(targets)
                  void run(targets, entry.query, 'history')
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
              <span>{label(issue.site)} · {issue.kind === 'timeout' ? t('Search timed out.') :
                issue.kind === 'account' ? t('Sign in with ChatGPT in the AI sidebar first') : t('Could not read results.')}</span>
              <button onClick={() => session?.retry(issue.site)}>{t('Retry')}</button>
            </>}>
              <Show when={!items().length && issue.site === 'x'}>
                <small>{t('X may restrict accounts for automated access. You can paste a public post link without signing in.')}</small>
              </Show>
              <button onClick={() => void signIn(issue.site)}>{t('Sign in on {0}', label(issue.site))}</button>
            </Show>
          </div>
        }</For>
      </div>
    </Show>
    <Show when={items().length}>
      <div class="source-results">
        <div class="source-list" ref={list} onScroll={closeRowMenu}>
          <For each={items()}>{item =>
            <div class="source-row" data-active={active()?.href === item.href ? 'true' : 'false'}
              onContextMenu={event => {
                if (!research) return
                event.preventDefault()
                event.stopPropagation()
                const rect = event.currentTarget.getBoundingClientRect()
                setRowMenu({ item, x: event.clientX || rect.left + 12, y: event.clientY || rect.top + 12 })
              }}>
              <Show when={!research}><input type="checkbox" aria-label={item.title} checked={selected().some(row => sourceKey(row) === sourceKey(item))}
                onChange={event => {
                  setCopyStatus('')
                  setSelected(rows => event.currentTarget.checked
                    ? [...rows, item] : rows.filter(row => sourceKey(row) !== sourceKey(item)))
                }} /></Show>
              <button onClick={() => { setOriginal(undefined); setActive(item) }}>
                <div class="source-meta"><strong>{item.title}</strong><SourceMark site={item.site} /></div>
                <span><Highlight text={sourceSnippet(item, submitted)} query={submitted} /></span>
                <Show when={research && props.visible !== false && item.media?.length}><SourceThumbnails item={item} /></Show>
                <Show when={item.media?.length}><small>{mediaLabel(item)}</small></Show>
              </button>
            </div>
          }</For>
        </div>
        <Show when={rowMenu()} keyed>{menu =>
          <ContextMenu class="source-context-menu" at={menu} label={menu.item.title} close={closeRowMenu}
            actions={[{ label: t('Delete'), run: () => dismiss(menu.item, true) }]} />
        }</Show>
        <Show when={original()} keyed fallback={
          <Show when={detail()} keyed>{item => {
            const byline = sourceByline(item)
            const translation = createSourceTranslation(item, () => store(submitted, [item]))
            const displayed = () => translation.translated() || item.excerpt
            return <article class="source-detail" onScroll={closeClipMenu}>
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
                    <Show when={!research}><button disabled={saving() || reading()} onClick={() => void insert([item])}>{t('Import to Markdown')}</button></Show>
                    <Show when={research}>
                      <button type="button" class="source-insert" title={t('Insert the selection or the entire result into MD')}
                        disabled={saving() || reading() || (!displayed().trim() && !item.media?.length)}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => void insertClip(item, selection(), displayed())}>{t('Insert into MD')}</button>
                    </Show>
                    <SourceMark site={item.site} />
                  </div>
                </div>
                <Show when={translation.error()}><small role="alert">{translation.error()}</small></Show>
                <div ref={prose} onPointerDown={openClipMenu} onMouseDown={openClipMenu} onContextMenu={openClipMenu}>
                  <SourceBody text={displayed()} query={submitted} translated={!!translation.translated()} open={setOriginal} />
                </div>
                <Show when={clipMenu()} keyed>{menu =>
                  <ContextMenu class="source-context-menu" at={menu} label={t('Selected text')}
                    close={restore => {
                      closeClipMenu()
                      const selected = document.getSelection()
                      if (restore && selected?.isCollapsed && prose?.contains(menu.range.commonAncestorContainer)) {
                        selected.removeAllRanges()
                        selected.addRange(menu.range)
                      }
                    }}
                    actions={[
                      { label: t('Insert into MD'), run: () => void insertClip(item, menu.excerpt) },
                      { label: t('Copy'), run: async () => {
                        try { await navigator.clipboard.writeText(menu.excerpt) }
                        catch { setNotice(t('Copy failed.')) }
                      } },
                    ]} />
                }</Show>
                <Show when={showMedia()} fallback={
                  <Show when={item.media?.length || item.missingMedia}>
                    <button class="source-load-media" onClick={() => {
                      setShowMedia(true)
                      if (!item.media?.length) void read(item)
                    }}>{t('Load online preview')}</button>
                  </Show>
                }><Show when={props.visible !== false}>
                  <SourcePreview item={item} refresh={() => refreshMedia(item)} open={props.onExternal} />
                </Show></Show>
                <Show when={showMedia() && !reading() && item.missingMedia && !item.media?.length}>
                  <button onClick={() => { fallback.delete(item); void read(item) }}>{t('Retry')}</button>
                </Show>
                <Show when={reading()}><small role="status">{t('Reading…')}</small></Show>
                <Show when={!reading() && item.truncated}>
                  <button onClick={() => void read(active())}>{localOnly() || restored.has(item) ? t('Load full text online') : t('Could not load. Retry')}</button>
                </Show>
              </div>
            </article>
          }}</Show>
        }>{url => <BrowserPanel request={{ url, id: 1 }} onClose={() => setOriginal(undefined)}
            onExternal={href => props.onExternal?.(href)} onSource={() => setOriginal(undefined)} />}</Show>
      </div>
    </Show>
    <Show when={items().length && (result().busy || result().more || page() > 0 || filtered(result()).length > PAGE_SIZE)}>
      <nav class="source-pages" aria-label={t('Result pages')}>
        <Show when={research && result().busy}>
          <span>{t('Searching…')}</span>
          <button onClick={stop}>{t('Cancel')}</button>
        </Show>
        <button disabled={page() === 0 || (!research && result().busy)}
          onClick={() => turnPage(page() - 1)}>{t('Previous page')}</button>
        <span aria-live="polite">{t('Page {0}', page() + 1)} · {page() * PAGE_SIZE + 1}–{page() * PAGE_SIZE + items().length}</span>
        <Show when={result().busy && !research} fallback={
          <button disabled={!result().more && (page() + 1) * PAGE_SIZE >= filtered(result()).length}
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
    <Show when={removed()} keyed>{item =>
      <div class="source-save-status" role="status">
        {t('Result deleted')} <button onClick={() => dismiss(item, false)}>{t('Undo')}</button>
      </div>
    }</Show>
    <Show when={saving() || notice()}>
      <div class="source-save-status" role="status">
        {saving() ? progress() || t('Saving…') : notice()}
        <Show when={saving()}><button onClick={() => download?.abort()}>{t('Cancel')}</button></Show>
      </div>
    </Show>
    <Login />
  </section>
}
