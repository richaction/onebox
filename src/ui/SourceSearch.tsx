import { createEffect, createSignal, flush, For, onCleanup, Show } from 'solid-js'
import { siteName } from '../io/researchSites'
import { researchResults } from '../io/researchResults'
import type { DailyNews } from '../io/dailyNews'
import { allStories, headlineKey, storyTitle, topicQuote, topicSummary, type Topic } from '../core/dailyNews'
import type { ResearchActivity } from './Research'
import { t } from '../i18n'
import { isAnimation, postLink, publicationTime, sourceByline, preferredSites, recentSearches, rememberSites, saveSearches, siteSearch, sourceMedia, sourceKey, SITES, type RecentSearch, type SearchItem, type Site } from '../io/siteSearch'
import { PAGE_SIZE, sourceSession, type SearchSnapshot } from '../io/sourceSession'
import type { SourceClip } from '../core/sourceClips'
import type { SourceDownload } from '../core/sourceNotes'
import { IRRELEVANT, keepSense, keptSense, sortSenses } from '../io/sourceSenses'
import { sourceStore } from '../io/sourceStore'
import { Highlight, selectedPassage, sourceSnippet, sourceText, SourceBody, SourcePreview, SourceThumbnails, createSourceTranslation } from './SourcePreview'
import BrowserPanel from './BrowserPanel'
import ContextMenu from './ContextMenu'
import { createSiteLogin } from './SiteLogin'
import './sourceSearch.css'

const label = (site: SearchItem['site']) => site === 'official' ? t('Official channels') : siteName(site)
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
  news?: DailyNews
  fromNews?: Topic
  returnToNews?: (topic: Topic) => void
  onActivity?: (activity?: ResearchActivity, quiet?: boolean) => void
  onInsert: (items: SourceClip[], job?: SourceDownload) => boolean | Promise<boolean | string[]>
  onExternal?: (url: string) => void
}) {
  const research = props.siteSearch !== undefined
  const history = recentSearches()
  const resume = research && history[0]?.resume ? history[0] : undefined
  const [sites, setSites] = createSignal<Site[]>(resume?.sites.length ? resume.sites : research ? [...SITES] : preferredSites())
  const [query, setQuery] = createSignal(resume?.query ?? '')
  const [recent, setRecent] = createSignal(history)
  const [result, setResult] = createSignal(blank)
  const [filter, setFilter] = createSignal<SearchItem['site']>()
  // What each hit is about. Undefined shows every meaning except irrelevant hits.
  const [senses, setSenses] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [sense, setSense] = createSignal<string>()
  const [sorting, setSorting] = createSignal<'idle' | 'working' | 'signedOut' | 'failed'>('idle')
  const senseQueries = new Map<string, string>()
  const sorted = new Set<string>()
  let sorter: AbortController | undefined
  const about = (row: SearchItem) => senses().get(sourceKey(row))
  const pickRows = (rows: SearchItem[], site: SearchItem['site'] | undefined, meaning: string | undefined) => rows.filter(row =>
    (!site || row.site === site) && (meaning === undefined ? about(row) !== IRRELEVANT : about(row) === meaning))
  const filtered = (snapshot: SearchSnapshot, site = filter()) => pickRows(snapshot.rows, site, sense())
  const meanings = () => {
    const counts = new Map<string, number>()
    for (const row of result().rows) {
      const label = about(row)
      if (label !== undefined) counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => Number(a[0] === IRRELEVANT) - Number(b[0] === IRRELEVANT) || b[1] - a[1])
  }
  // Rows marked for deletion, while several are being chosen.
  const [marked, setMarked] = createSignal<ReadonlySet<string>>()
  let lastMarked: string | undefined
  const [undo, setUndo] = createSignal<SearchItem[]>()
  const [items, setItems] = createSignal<SearchItem[]>([])
  const [active, setActive] = createSignal<SearchItem>()
  const [selected, setSelected] = createSignal<SearchItem[]>([])
  const [copyStatus, setCopyStatus] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [storageError, setStorageError] = createSignal('')
  const [savedCount, setSavedCount] = createSignal(0)
  const savedKeys = new Set<string>()
  let pendingWrites = 0
  const [searchActive, setSearchActive] = createSignal(false)
  const [updates, setUpdates] = createSignal(0)
  const unseen = new Set<string>()
  let tracking = false
  let loadNext: (() => ReturnType<typeof sourceStore.load>) | undefined
  const [localOnly, setLocalOnly] = createSignal(false)
  const [showMedia, setShowMedia] = createSignal(false)
  const [progress, setProgress] = createSignal('')
  let download: AbortController | undefined
  const [saving, setSaving] = createSignal(false)
  const { connect, Login } = createSiteLogin()
  const [original, setOriginal] = createSignal<string>()
  const [topicDraft, setTopicDraft] = createSignal(false)
  const [topic, setTopic] = createSignal<Topic>()
  const currentStory = (context: Topic) => allStories(props.news?.editions().find(e => e.slot === context.slot))
    .find(s => s.listings.some(row => headlineKey(row) === headlineKey(context.row))) ?? context.story
  const [detail, setDetail] = createSignal<SearchItem>()
  const [reading, setReading] = createSignal(false)
  const expanded = new Map<string, Promise<SearchItem> | SearchItem>()
  const readFailures = new WeakMap<SearchItem, 'login' | 'paid' | 'timeout' | 'incomplete'>()
  const backfill = new Map<Site, Map<string, SearchItem>>()
  const attempted = new Set<string>()
  const working = new Set<Site>()
  let nearby: SearchItem[] = []
  let input!: HTMLInputElement
  let list: HTMLDivElement | undefined
  let session: ReturnType<typeof sourceSession> | undefined
  let disposed = false
  let generation = 0
  let limit = PAGE_SIZE
  let submitted = ''
  let submittedSites: Site[] = []
  let latest = blank
  const dismissed = new Set<string>()
  const [rowMenu, setRowMenu] = createSignal<{ x: number; y: number; item: SearchItem }>()
  const closeRowMenu = () => setRowMenu(undefined)
  onCleanup(() => {
    disposed = true
    download?.abort()
    sorter?.abort()
    generation++
    void session?.close()
  })
  // The parent passes a computed prop. Read it in the tracked phase so
  // Solid can initialize it before the focus side effect runs.
  createEffect(() => props.visible !== false, visible => {
    if (visible) {
      input.focus()
      if (resume && !generation && !props.fromNews && !topicDraft()) queueMicrotask(() => {
        if (!disposed && !generation) void run(sites(), resume.query, 'restore')
      })
    } else {
      closeRowMenu()
      closeClipMenu()
      setOriginal(undefined)
      input.blur()
    }
  })
  type Clip = NonNullable<ReturnType<typeof selectedPassage>>
  const [clipMenu, setClipMenu] = createSignal<{ x: number; y: number; clip: Clip; range: Range }>()
  const closeClipMenu = () => setClipMenu(undefined)
  let prose: HTMLDivElement | undefined
  const proseSelection = () => {
    const selected = document.getSelection()
    const body = prose?.querySelector<HTMLElement>('.source-prose')
    if (body && selected?.rangeCount && !selected.isCollapsed &&
      body.contains(selected.anchorNode) && body.contains(selected.focusNode)) {
      const range = selected.getRangeAt(0).cloneRange()
      const clip = selectedPassage(body, range)
      if (clip) return { range, clip }
    }
  }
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
    if (!selected) return
    event.preventDefault()
    event.stopPropagation()
    setClipMenu({ x: event.clientX, y: event.clientY, ...selected })
  }
  // WebKit may clear the selection or narrow it to the word under the pointer.
  // While the menu has focus, paint only the captured range.
  createEffect(clipMenu, menu => {
    const container = prose
    const highlights = globalThis.CSS?.highlights
    if (!menu || !container || !highlights || !globalThis.Highlight) return
    const highlight = new globalThis.Highlight(menu.range)
    highlights.set('onebox-source-clip', highlight)
    container.setAttribute('data-clip-highlight', '')
    return () => {
      container.removeAttribute('data-clip-highlight')
      if (highlights.get('onebox-source-clip') === highlight) highlights.delete('onebox-source-clip')
    }
  })

  const storageFailed = (error?: unknown) => setStorageError(String(error).includes('search cache full')
    ? t('Search cache full. Clear saved results to cache more. Your notes are unaffected.')
    : t('Local search storage unavailable'))
  const startSearch = () => {
    backfill.clear()
    attempted.clear()
    setSearchActive(true)
    if (tracking) props.onActivity?.('running', true)
    else props.onActivity?.('running')
  }
  const clearActivity = () => {
    setSearchActive(false)
    props.onActivity?.()
  }
  // Only a live search can produce a completion notification.
  const updateStatus = (snapshot: SearchSnapshot) => {
    const count = snapshot.rows.reduce((n, row) => n + Number(savedKeys.has(sourceKey(row))), 0)
    setSavedCount(count)
    if (!session || !searchActive() || snapshot.busy || pendingWrites) return
    setSearchActive(false)
    if (research && count && !postLink(submitted) && !storageError()) {
      const successful = submittedSites.filter(site => !snapshot.issues.some(issue => issue.site === site))
      if (successful.length) void fillMissing(successful, snapshot.rows)
    }
    if (snapshot.issues.some(issue => issue.kind === 'login')) props.onActivity?.('login')
    else if (snapshot.issues.length || count !== snapshot.rows.length) props.onActivity?.('failed')
    else props.onActivity?.(count ? 'ready' : 'summary')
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
      if (initial && id === generation) {
        pendingWrites--
        updateStatus(result())
      }
    }
  }
  const forget = (entry?: RecentSearch) => {
    setRecent(saveSearches(entry ? recent().filter(item => item !== entry) : []))
    void sourceStore.clear(entry).catch(storageFailed)
  }
  const display = (snapshot: SearchSnapshot, rows = filtered(snapshot), replacement?: number) => {
    const current = replacement === undefined ? active() : undefined
    // A stream can prepend fresh hits while the reader is already deep in the list.
    if (current && snapshot !== result()) limit = Math.max(limit, rows.indexOf(current) + 1)
    setResult(snapshot)
    updateStatus(snapshot)
    if (!snapshot.busy) queueMicrotask(() => void sortRows())
    const context = topic()
    if (context && !topicDraft() && !snapshot.busy) {
      const story = currentStory(context)
      if (!topicSummary(story, context.row)) {
        for (const item of snapshot.rows) {
          const quote = topicQuote(story, item.href, sourceText(item))
          if (quote) {
            props.news?.addQuote(context, quote)
            break
          }
        }
      }
    }
    const batch = rows.slice(0, limit)
    if (!current || !batch.includes(current)) {
      const refreshed = current && batch.find(row => sourceKey(row) === sourceKey(current))
      if (!refreshed) {
        setOriginal(undefined)
        if (list && replacement === undefined) list.scrollTop = 0
      }
      setActive(refreshed ?? batch[replacement ?? 0] ?? batch.at(-1))
    }
    setItems(batch)
  }
  // Keep the unfiltered snapshot so dismissing results does not shift cache offsets.
  const publish = (snapshot: SearchSnapshot, replacement?: number) => {
    latest = snapshot
    if (!dismissed.size && !unseen.size) return display(snapshot)
    // Keep the current list anchored until the reader chooses to see updates.
    const rows: SearchItem[] = []
    const added: SearchItem[] = []
    for (const item of snapshot.rows) {
      const key = sourceKey(item)
      if (dismissed.has(key)) continue
      if (unseen.has(key)) added.push(item)
      else rows.push(item)
    }
    setUpdates(added.length)
    rows.push(...added)
    const visible = { ...snapshot, rows }
    const matches = filtered(visible)
    if ((filter() || sense() !== undefined) && !matches.length) {
      setFilter(undefined)
      setSense(undefined)
      limit = PAGE_SIZE
      display(visible, pickRows(rows, undefined, undefined), replacement)
    } else display(visible, matches, replacement)
    if (!rows.length && snapshot.moreCached && !snapshot.busy) session?.next(Math.floor(snapshot.rows.length / PAGE_SIZE))
  }
  const revealUpdates = () => {
    unseen.clear()
    setUpdates(0)
    setFilter(undefined)
    limit = PAGE_SIZE
    if (list) list.scrollTop = 0
    const rows = latest.rows.filter(item => !dismissed.has(sourceKey(item)))
    display({ ...latest, rows }, pickRows(rows, undefined, sense()), 0)
  }
  // Every hit contains the keyword. Let GPT tell what each one is about, once per hit.
  async function sortRows() {
    const keyword = submitted
    if (!research || props.siteSearch === false || disposed || sorter || !keyword || postLink(keyword) || result().busy || result().rows.length < 6) return
    const rows = latest.rows.filter(row => !dismissed.has(sourceKey(row)) && !sorted.has(sourceKey(row)) && about(row) === undefined)
    if (!rows.length) return
    const id = generation
    const task = sorter = new AbortController()
    for (const row of rows) sorted.add(sourceKey(row))
    setSorting('working')
    let state: 'idle' | 'signedOut' | 'failed' = 'idle'
    try {
      const known = [...new Set(senses().values())].filter(label => label !== IRRELEVANT)
      const found = await sortSenses(keyword, rows, known, task.signal)
      if (disposed || id !== generation) return
      if (!found) state = 'signedOut'
      else {
        for (const [label, query] of found.queries) senseQueries.set(label, query)
        void sourceStore.sort(keyword, rows, found.labels).catch(() => { /* Sorted again next time. */ })
        applySenses(new Map([...senses(), ...found.labels]))
      }
    } catch { state = 'failed' }
    finally {
      if (sorter === task) sorter = undefined
      if (!disposed && id === generation) setSorting(state)
    }
  }
  const applySenses = (next: ReadonlyMap<string, string>) => {
    const kept = keptSense(submitted)?.label
    const choose = sense() === undefined && kept && ![...senses().values()].includes(kept) && [...next.values()].includes(kept)
    setSenses(next)
    if (choose) setSense(kept)
    flush()
    publish(latest)
  }
  const changeSense = (label?: string) => {
    if (label === sense()) return
    setSense(label)
    if (label !== IRRELEVANT) keepSense(submitted, label === undefined ? undefined
      : { label, query: senseQueries.get(label) ?? keptSense(submitted)?.query ?? submitted + ' ' + label })
    limit = PAGE_SIZE
    if (list) list.scrollTop = 0
    display(result(), pickRows(result().rows, filter(), label))
  }
  const dismiss = (item: SearchItem) => {
    const id = generation
    void sourceStore.dismiss(submitted, [item], true).catch(error => {
      if (id === generation) storageFailed(error)
    })
    const key = sourceKey(item)
    dismissed.add(key)
    props.news?.removeQuote(item.href)
    setNotice('')
    setUndo(undefined)
    const current = active()
    publish(latest, current && sourceKey(current) === key ? items().indexOf(current) : undefined)
  }
  const dismissMany = (rows: SearchItem[]) => {
    if (!rows.length) return
    const id = generation
    void sourceStore.dismiss(submitted, rows, true).catch(error => { if (id === generation) storageFailed(error) })
    for (const row of rows) {
      dismissed.add(sourceKey(row))
      props.news?.removeQuote(row.href)
    }
    setMarked(undefined)
    setUndo(rows)
    setNotice(t('Deleted {0} results.', rows.length))
    publish(latest)
  }
  const restore = () => {
    const rows = undo() ?? []
    const id = generation
    void sourceStore.dismiss(submitted, rows, false).catch(error => { if (id === generation) storageFailed(error) })
    for (const row of rows) dismissed.delete(sourceKey(row))
    setUndo(undefined)
    setNotice('')
    publish(latest)
  }
  const shownRows = () => filtered(result())
  const mark = (item: SearchItem, range: boolean) => {
    const rows = shownRows().map(sourceKey)
    const key = sourceKey(item)
    const next = new Set(marked())
    const on = !next.has(key)
    const from = range && lastMarked ? rows.indexOf(lastMarked) : -1
    const to = rows.indexOf(key)
    for (const row of from < 0 ? [key] : rows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
      if (on) next.add(row)
      else next.delete(row)
    }
    lastMarked = key
    setMarked(next)
  }
  const markedRows = () => shownRows().filter(row => marked()?.has(sourceKey(row)))
  const loadNearEnd = () => {
    if (!list?.clientHeight || list.scrollHeight - list.scrollTop - list.clientHeight > 240) return
    const snapshot = result()
    const rows = filtered(snapshot)
    if (items().length < rows.length) {
      limit += PAGE_SIZE
      setItems(rows.slice(0, limit))
    } else if (snapshot.more && !snapshot.busy) {
      limit = Math.max(limit, rows.length + PAGE_SIZE)
      session?.next(Math.floor(latest.rows.length / PAGE_SIZE))
    }
  }
  // Check again after rendering a batch or resizing. Short lists can have
  // more results even when there is no scrollbar yet.
  createEffect(() => [items(), props.visible] as const, ([rows, visible]) => {
    if (!list || !rows.length || visible === false) return
    const observer = new ResizeObserver(loadNearEnd)
    observer.observe(list)
    return () => observer.disconnect()
  })
  const changeFilter = (site?: SearchItem['site']) => {
    if (site === filter()) return
    setFilter(site)
    limit = PAGE_SIZE
    if (list) list.scrollTop = 0
    display(result(), pickRows(result().rows, site, sense()))
  }
  const reset = (starting = false) => {
    generation++
    setTopicDraft(false)
    if (!starting) setTopic(undefined)
    expanded.clear()
    backfill.clear()
    attempted.clear()
    nearby = []
    clearActivity()
    submitted = ''
    if (!starting && research && recent()[0]?.resume) {
      setRecent(saveSearches(recent().map(item => ({ ...item, resume: undefined }))))
    }
    const closed = session?.close()
    session = undefined
    limit = PAGE_SIZE
    latest = blank
    tracking = false
    unseen.clear()
    setUpdates(0)
    loadNext = undefined
    savedKeys.clear()
    pendingWrites = 0
    dismissed.clear()
    closeRowMenu()
    sorter?.abort()
    sorter = undefined
    sorted.clear()
    senseQueries.clear()
    setSenses(new Map())
    setSense(undefined)
    setSorting('idle')
    setMarked(undefined)
    setUndo(undefined)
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
  createEffect(() => props.fromNews, context => {
    if (!context) return
    setTopic(context)
    setQuery(context.row.feed === 'x' ? storyTitle(context.story, context.row) : context.row.title)
    setTopicDraft(true)
    if (!sites().length) choose([...SITES])
    queueMicrotask(() => { if (!disposed) { input.focus(); input.select() } })
  })
  const newSearch = () => {
    void reset()
    setQuery('')
    choose([...SITES])
    setStorageError('')
    input.focus()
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
    const same = research && submitted.toLowerCase() === term && submittedSites.join() === targets.join()
    if (same && (result().busy || searchActive())) return
    if (mode !== 'search' || (!topicDraft() && !same)) setTopic(undefined)
    setTopicDraft(false)
    const save = (rows: SearchItem[]) => {
      if (tracking) for (const row of rows) unseen.add(sourceKey(row))
      void store(submitted, rows, true)
    }
    if (same && mode === 'search' && !link && result().rows.length && !storageError()) {
      const previous = latest.rows
      const more = latest.moreCached ? loadNext : undefined
      const id = generation
      tracking = true
      startSearch()
      const current = session
      await current?.close()
      if (id !== generation || current !== session || !searchActive()) return
      session = researchResults(submitted, targets, publish, previous, save, more, dismissed, keptSense(submitted)?.query)
      session.start()
      return
    }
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
    await closed
    if (id !== generation) return
    let offset = 0
    const load = async (): ReturnType<typeof sourceStore.load> => {
      try {
        const batch = await sourceStore.load(entry, offset)
        offset += batch.scanned ?? batch.items.length
        if (id === generation) for (const item of batch.items) savedKeys.add(sourceKey(item))
        return batch
      } catch {
        if (id === generation) storageFailed()
        return { items: [], more: false }
      }
    }
    const first = await load()
    if (id !== generation) return
    if (research) {
      first.dismissed?.forEach(key => dismissed.add(key))
      if (first.senses) {
        const known = new Map(Object.entries(first.senses))
        const kept = keptSense(submitted)?.label
        setSenses(known)
        if (kept && [...known.values()].includes(kept)) setSense(kept)
        flush()
      }
    }
    // Finish reading this keyword's saved hits before new writes can shift
    // offsets. Leave unrelated full-text matches and the legacy search paged.
    const previous = [...first.items]
    let more = first.more
    while (research && more && offset < (first.remembered ?? 0)) {
      const next = await load()
      if (id !== generation) return
      previous.push(...next.items)
      more = next.more && (next.scanned ?? next.items.length) > 0
    }
    loadNext = more ? load : undefined
    const knownLink = research && link && (savedKeys.has(link) || dismissed.has(link))
    session = research && !link && !local
      ? researchResults(entry.query, targets, publish, previous, save, loadNext, dismissed, keptSense(entry.query)?.query)
      : sourceSession(entry.query, local || knownLink ? [] : targets, publish, previous, save, loadNext)
    if (!local && !knownLink) startSearch()
    session.start()
  }
  const retry = (site: SearchItem['site']) => {
    if (!session) return
    startSearch()
    session.retry(site)
  }
  const signIn = async (site: SearchItem['site']) => {
    if (site === 'official') return
    const current = session
    if (await connect(site, submitted) && !disposed && session === current) retry(site)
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
    const key = sourceKey(item)
    const cached = expanded.get(key)
    if (cached) return Promise.resolve(cached)
    const id = generation
    const pending = (async () => {
      // Zhihu search prefixes previews with the author, which is absent from the answer body.
      const snippet = item.excerpt.replace(/(?:展开)?阅读全文\s*$/, '').trim().replace(/(?:…|\.\.\.)$/, '').trim()
      const min = (item.site === 'zhihu' ? snippet.replace(/^[^：:\n]{1,32}[：:]\s*/, '') : snippet).length
      const post = item.site === 'x' ? await publicPost(item).catch(() => null) : null
      if (disposed || id !== generation || dismissed.has(key)) return item
      const preview = post?.excerpt?.trim()
      const result = preview && !post?.truncated && preview.length >= min && !/(?:…|\.\.\.)$/.test(preview)
        ? post : await siteSearch.detail(item.href)
      if (!result) throw new Error('detail-timeout')
      const text = result?.excerpt?.trim()
      const media = item.site === 'official' ? [] : sourceMedia(item.site, result?.media)
      if ((!text && (item.excerpt || !media.length)) || (text && text.length < min)) throw new Error()
      const full = { ...item, excerpt: text || '', truncated: false, media: media.length ? media : item.media,
        missingMedia: media.length ? false : item.missingMedia,
        publishedAt: item.publishedAt ?? publicationTime({ href: item.href, publishedAt: result?.publishedAt }) }
      if (!disposed && id === generation && !dismissed.has(key)) {
        expanded.set(key, full)
        // Display the article immediately. The ordered SQLite write can finish independently.
        void store(submitted, [full])
      }
      return full
    })().catch(error => {
      readFailures.set(item, error?.message === 'site-login' ? 'login' : error?.message === 'site-paid' ? 'paid'
        : error?.message === 'detail-timeout' ? 'timeout' : 'incomplete')
      if (id === generation) expanded.delete(key)
      return item
    })
    expanded.set(key, pending)
    return pending
  }
  // During reading, only the next two rows in the current filter are eligible.
  // Resume the rest of an explicit search's backfill when leaving Research.
  const drain = async (site: Site) => {
    if (working.has(site)) return
    working.add(site)
    try {
      while (!disposed && !storageError()) {
        const queue = backfill.get(site)
        const row = props.visible === false ? queue?.values().next().value : nearby.find(candidate => {
          if (candidate.site !== site) return false
          const key = sourceKey(candidate)
          return queue?.has(key) || (candidate.truncated && !expanded.has(key) && !attempted.has(key))
        })
        if (!row) return
        const key = sourceKey(row)
        queue?.delete(key)
        attempted.add(key)
        if (dismissed.has(key)) continue
        const cached = expanded.get(key)
        if (cached instanceof Promise) {
          await cached
          continue
        }
        const item = cached ?? row
        if (item.truncated) {
          await expand(item)
        } else if (!item.publishedAt) {
          const current = session
          let time = publicationTime(item)
          if (!time) {
            const data = await siteSearch.detail(item.href).catch(() => null)
            time = publicationTime({ href: item.href, publishedAt: data?.publishedAt })
          }
          if (!time || disposed || session !== current || dismissed.has(key)) continue
          await sourceStore.published(item, time)
          item.publishedAt = time
        }
      }
    } catch (error) {
      if (!disposed) storageFailed(error)
    } finally {
      working.delete(site)
    }
  }
  const fillMissing = async (sites: Site[], rows: SearchItem[]) => {
    const current = session
    const valid = () => !disposed && session === current && !searchActive() && !storageError()
    try {
      const missing = new Set(await sourceStore.missing({ sites, query: submitted }))
      if (!missing.size || !valid()) return
      for (const site of sites) {
        const queue = new Map<string, SearchItem>()
        for (const row of rows) {
          if (row.site !== site) continue
          const key = sourceKey(row)
          if (missing.has(key) && !attempted.has(key)) queue.set(key, row)
        }
        backfill.set(site, queue)
        void drain(site)
      }
    } catch (error) {
      if (valid()) storageFailed(error)
    }
  }
  let readId = 0
  const read = async (item?: SearchItem, fetch = true) => {
    const id = ++readId
    closeClipMenu()
    const cached = fetch && item?.truncated && expanded.get(sourceKey(item))
    if (cached && !(cached instanceof Promise)) item = cached
    setDetail(item)
    setReading(fetch && !!(item?.truncated || item?.missingMedia))
    if (!fetch || (!item?.truncated && !item?.missingMedia)) return
    const full = await expand(item)
    if (id !== readId || disposed) return
    setDetail(full)
    setReading(false)
    // Only the open article needs missing preview metadata. Don't hold its
    // text back while resolving the preview.
    if (item.truncated && !full.truncated && full.missingMedia && !full.media?.length) {
      const media = await refreshMedia(full)
      if (media.length && id === readId && !disposed) setDetail({ ...full })
    }
  }
  createEffect(() => [active(), !localOnly(), props.visible !== false] as const, ([item, online, visible]) => {
    if (!visible) return
    setShowMedia(online)
    void read(item, online)
  })
  createEffect(() => [active(), result(), filter(), props.visible, localOnly(), original()] as const,
    ([item, snapshot, site, visible, local, page]) => {
      nearby = []
      if (!props.siteSearch || local || page) return
      if (visible === false) {
        queueMicrotask(() => {
          for (const site of SITES) void drain(site)
        })
        return
      }
      if (!item) return
      // Use the filtered results even at the edge of the rendered batch.
      // A brief dwell avoids fetching articles the reader skips past.
      const timer = setTimeout(() => {
        const rows = filtered(snapshot, site)
        const index = rows.indexOf(item)
        if (index < 0) return
        nearby = rows.slice(index + 1, index + 3).filter(row =>
          !snapshot.issues.some(issue => issue.site === row.site))
        for (const site of SITES) void drain(site)
      }, 250)
      return () => clearTimeout(timer)
    })
  const copy = async () => {
    try {
      const full = localOnly() ? selected() : await Promise.all(selected().map(expand))
      await navigator.clipboard.writeText(full.map(row => [row.title, sourceText(row), row.href].join('\n')).join('\n\n'))
      setCopyStatus(t('Copied.'))
    } catch { setCopyStatus(t('Copy failed.')) }
  }
  const insert = async (entries: SourceClip[]) => {
    if (saving()) return
    const controller = download = new AbortController()
    setSaving(true)
    setProgress('')
    setNotice('')
    setUndo(undefined)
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
    clearActivity()
    publish({ ...latest, busy: false, more: false, moreCached: false })
  }
  const searching = () => {
    if (!research || !searchActive()) return false
    const keyword = query().trim()
    const link = postLink(keyword)
    return (link || keyword).toLowerCase() === submitted.toLowerCase()
      && (!!link || !props.siteSearch || submittedSites.join() === sites().join())
  }
  const insertClip = async (item: SearchItem, clip: Clip | undefined, displayed = item.excerpt) => {
    if (saving() || reading() || item !== detail()) return
    // Resolve media on the original record so an excerpt never replaces cached text.
    if (item.missingMedia && !item.media?.length) await refreshMedia(item)
    if (disposed || item !== detail()) return
    await insert([{ ...item, excerpt: displayed, ...clip, translation: undefined,
      truncated: !clip && !!displayed.trim() && item.truncated }])
    if (clip && proseSelection()?.clip.excerpt === clip.excerpt) document.getSelection()?.removeAllRanges()
  }
  return <section class={['source-panel', { 'source-research': research, 'daily-draft': topicDraft() }]} hidden={props.visible === false}
    aria-label={research ? 'Research' : t('Search sources')} data-activate-on-release>
    <header class="sources-heading">
      <button type="button" onClick={props.onClose} aria-label={t('Back')} title={t('Back')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <strong>{research ? 'Research' : t('Search sources')}</strong>
      <Show when={items().length && result().busy}>
        <span class="source-running" role="status">{t('Searching…')}
          <button onClick={research ? stop : () => void reset()}>{t('Cancel')}</button>
        </span>
      </Show>
      <Show when={updates() > 0}>
        <button type="button" class="source-updates" onClick={revealUpdates}>{t('View new results ({0})', updates())} ↑</button>
      </Show>
      <Show when={research && result() !== blank}>
        <button type="button" class="source-new" onClick={newSearch}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
          {t('New search')}
        </button>
      </Show>
    </header>
    <div class="source-controls">
      <Show when={topic()}>{context => <div class="daily-context">
        <button type="button" title={t('Back to this topic')} onClick={() => {
          setOriginal(undefined)
          props.returnToNews?.(context())
        }}>‹ {t('Daily news')} · {storyTitle(currentStory(context()), context().row)}</button>
        <Show when={topicSummary(currentStory(context()), context().row)}>{summary =>
          <p>
            <Show when={currentStory(context()).quote}>{quote =>
              <a class="daily-quote" href={quote().url} onClick={event => {
                event.preventDefault()
                props.onExternal?.(quote().url)
              }}>{t('Original source')} ↗</a>
            }</Show>
            {summary()}
          </p>
        }</Show>
      </div>}</Show>
      <form class="source-field" onSubmit={event => { event.preventDefault(); void run() }}>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round" />
        </svg>
        <input type="search" ref={input} value={query()} aria-label={t('Keywords')} placeholder={t('Search X or Zhihu, or paste an X post link')}
          onInput={event => {
            setQuery(event.currentTarget.value)
            if (!event.currentTarget.value) {
              setTopic(undefined)
              setTopicDraft(false)
              if (result() !== blank) void reset()
            } else if (!topicDraft() && event.currentTarget.value !== submitted) setTopic(undefined)
          }} />
        <button type="submit" aria-busy={searching() ? 'true' : 'false'}
          disabled={searching() || !query().trim() || (props.siteSearch && !sites().length && !postLink(query().trim()))}>
          {searching() ? t('Searching…') : t('Search')}
        </button>
      </form>
      <div class="source-filters">
        <Show when={props.siteSearch !== false && (!research || !result().rows.length || topicDraft())}><div class="source-tabs">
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
        <Show when={research && result().rows.length && !topicDraft()}>
          <div class="source-tabs">
            <For each={[undefined, ...SITES] as const}>{site => {
              const count = () => pickRows(result().rows, site, sense()).length
              return <Show when={count()}><button aria-pressed={filter() === site ? 'true' : 'false'}
                onClick={() => changeFilter(site)}>
                {site ? label(site) : t('All')} {count()}
              </button></Show>
            }}</For>
          </div>
        </Show>
        <Show when={!topicDraft() && result().rows.length}>
          <small class="source-cached">{t('{0} of {1} saved locally', savedCount(), result().rows.length)}</small>
          <Show when={research && !marked()}>
            <button type="button" class="source-mark-many" onClick={() => { lastMarked = undefined; setUndo(undefined); setNotice(''); setMarked(new Set<string>()) }}>{t('Delete several…')}</button>
          </Show>
        </Show>
      </div>
      <Show when={research && !topicDraft() && result().rows.length && (meanings().length > 1 || sorting() !== 'idle')}>
        <div class="source-senses" role="group" aria-label={t('Meaning')}>
          <Show when={meanings().length > 1}>
            <button type="button" aria-pressed={sense() === undefined ? 'true' : 'false'} onClick={() => changeSense()}>{t('Every meaning')}</button>
            <For each={meanings()}>{([label, count]) =>
              <button type="button" aria-pressed={sense() === label ? 'true' : 'false'} data-irrelevant={label === IRRELEVANT ? '' : undefined}
                onClick={() => changeSense(label)}>{label || t('Irrelevant')} {count}</button>
            }</For>
          </Show>
          <Show when={sorting() === 'working'}><small role="status">{t('GPT is sorting the results by meaning…')}</small></Show>
          <Show when={sorting() === 'signedOut'}><small>{t('Sign in to ChatGPT in the AI sidebar to sort results by meaning.')}</small></Show>
          <Show when={sorting() === 'failed'}><small>{t('Could not sort the results.')} <button type="button" onClick={() => {
            for (const row of latest.rows) if (about(row) === undefined) sorted.delete(sourceKey(row))
            void sortRows()
          }}>{t('Retry')}</button></small></Show>
        </div>
        <Show when={sense()}>{label =>
          <div class="source-sense-actions">
            <button type="button" disabled={searching() || saving()} onClick={() => { setQuery(submitted); flush(); void run() }}>{t('Search again for “{0}”', label())}</button>
            <Show when={result().rows.some(row => about(row) !== label())}>
              <button type="button" onClick={() => dismissMany(result().rows.filter(row => about(row) !== undefined && about(row) !== label()))}>
                {t('Delete the other {0}', result().rows.filter(row => about(row) !== undefined && about(row) !== label()).length)}</button>
            </Show>
          </div>
        }</Show>
      </Show>
      <Show when={marked()}>{chosen =>
        <div class="source-sense-actions" role="group" aria-label={t('Delete several…')}>
          <button type="button" onClick={() => setMarked(markedRows().length === shownRows().length ? new Set<string>() : new Set(shownRows().map(sourceKey)))}>
            {chosen().size && markedRows().length === shownRows().length ? t('Select none') : t('Select all {0}', shownRows().length)}</button>
          <button type="button" class="source-delete-many" disabled={!markedRows().length} onClick={() => dismissMany(markedRows())}>{t('Delete {0}', markedRows().length)}</button>
          <button type="button" onClick={() => setMarked(undefined)}>{t('Cancel')}</button>
        </div>
      }</Show>
      <Show when={!topicDraft() && result().plan}>{value => {
        const description = () => {
          const plan = value()
          if (plan === 'pending') return t('AI is extracting search terms…')
          const terms = submittedSites.map(site => label(site) + ' · ' + plan[site].join(' / ')).join('　')
          if (plan.mode === 'ai') return t('AI search terms') + '　' + terms
          return (plan.mode === 'signedOut' ? t('Sign in to ChatGPT for AI search terms') : t('AI unavailable')) +
            ' · ' + t('Keyword search') + '　' + plan.x[0]
        }
        return <small class="source-plan" role="status" title={description()}>{description()}</small>
      }}</Show>
      <Show when={storageError()}><small role="alert">{storageError()}</small></Show>
      <Show when={!topicDraft() && result() === blank && recent().length}>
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
              <button onClick={() => retry(issue.site)}>{t('Retry')}</button>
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
        <div class="source-list" ref={list} onScroll={() => { closeRowMenu(); loadNearEnd() }}>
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
              <Show when={marked()}>{chosen => <input type="checkbox" tabindex={-1} aria-label={item.title} checked={chosen().has(sourceKey(item))}
                onClick={event => { event.preventDefault(); mark(item, event.shiftKey) }} />}</Show>
              <button onClick={event => {
                if (marked()) return mark(item, event.shiftKey)
                setOriginal(undefined)
                setActive(item)
              }}>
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
            actions={[{ label: t('Delete'), run: () => dismiss(menu.item) }]} />
        }</Show>
        <Show when={original()} keyed fallback={
          <Show when={detail()} keyed>{item => {
            const byline = sourceByline(item)
            const translation = createSourceTranslation(item, () => store(submitted, [item]))
            const displayed = () => sourceText(item, translation.translated() || item.excerpt)
            return <article class="source-detail" onScroll={closeClipMenu}>
              <div class="source-page">
                <div class="source-tools">
                  <div class="source-byline">
                    <h2><a class="source-open" href={item.href} title={item.title}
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
                        onClick={() => void insertClip(item, proseSelection()?.clip, displayed())}>{t('Insert into MD')}</button>
                    </Show>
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
                      if (restore && selected && proseSelection()?.clip.excerpt !== menu.clip.excerpt && prose?.contains(menu.range.commonAncestorContainer)) {
                        selected.removeAllRanges()
                        selected.addRange(menu.range)
                      }
                    }}
                    actions={[{ label: t('Insert into MD'), run: () => void insertClip(item, menu.clip) }]} />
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
                <Show when={reading()}><div class="source-reading" role="status">{t('Reading…')}</div></Show>
                <Show when={!reading() && item.truncated}>
                  <Show when={!localOnly()} fallback={<button onClick={() => void read(active())}>{t('Load full text online')}</button>}>
                    <div class="source-read-issue" role="status">
                      <Show when={readFailures.get(item) === 'login'} fallback={<>
                        {readFailures.get(item) === 'paid' ? t('Zhihu requires a subscription or purchase to read more.')
                          : readFailures.get(item) === 'timeout' ? t('Full text timed out. Showing the preview.') : t('Full text unavailable. Showing the preview.')}
                        <button onClick={() => void read(active())}>{t('Retry')}</button>
                      </>}>
                        <button onClick={async () => {
                          if (item.site !== 'official' && await connect(item.site, submitted) && !disposed && item === detail()) void read(active())
                        }}>{t('Sign in on {0}', label(item.site))}</button>
                      </Show>
                      <button onClick={() => setOriginal(item.href)}>{t('Original source')}</button>
                    </div>
                  </Show>
                </Show>
              </div>
            </article>
          }}</Show>
        }>{url => <BrowserPanel request={{ url, id: 1 }} onClose={() => setOriginal(undefined)}
            onExternal={href => props.onExternal?.(href)} onSource={() => setOriginal(undefined)} />}</Show>
      </div>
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
      <div class="source-save-status" role="status">
        {saving() ? progress() || t('Saving…') : notice()}
        <Show when={saving()}><button onClick={() => download?.abort()}>{t('Cancel')}</button></Show>
        <Show when={!saving() && undo()}><button onClick={restore}>{t('Undo')}</button></Show>
      </div>
    </Show>
    <Login />
  </section>
}
