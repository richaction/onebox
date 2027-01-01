import { open as openFile, save as saveFile } from '@tauri-apps/plugin-dialog'
import { createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { recognize, suggestedFeeds, weekly, type NewPost } from '../core/reader'
import { locale, t } from '../i18n'
import type { FeedFound, FeedOffer, Reader } from '../io/reader'
import { tauriFileSystem } from '../io/tauri'
import { ago, Icon, number } from './readerParts'
import { SignInPrompt, signInSite } from './SiteLogin'

const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
const groups: { title: string; feeds: readonly { title: string; url: string }[] }[] = [
  { title: t('News and markets'), feeds: suggestedFeeds.news }, { title: 'AI', feeds: suggestedFeeds.ai },
  { title: t('Technology'), feeds: suggestedFeeds.technology }, { title: t('Long reads'), feeds: suggestedFeeds.reading },
]
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
/** Why an address could not be read, in the words of the reader. */
const reason = (address: string, text: string) => text === 'x-author' ? t('Could not find out who wrote this. Paste the author\'s @name instead.')
  : /\/\/mp\.weixin\.qq\.com\//i.test(address) ? t('WeChat articles do not lead to a feed, so their account cannot be subscribed to.')
    : text === 'no-rsshub' ? t('No RSSHub server gave this route just now. Check the route, try again later, or enter a server of your own below.')
      : text === 'no-feed' ? t('No feed found at this address. Try the address of the feed itself.')
        : text === 'X account unavailable' ? t('The posts of this account could not be read. It may be private, or the public service missed it. Try again.')
          : t('Could not read this address: {0}', text)

type Look = (address: string) => Promise<FeedFound>
/** Reads what addresses lead to, a few at a time and each one once. */
function looking(look: Look): Look {
  const seen = new Map<string, Promise<FeedFound>>()
  const waiting: (() => void)[] = []
  let free = 3
  return address => {
    const known = seen.get(address)
    if (known) return known
    const work = (async () => {
      if (free) free--
      else await new Promise<void>(resolve => waiting.push(resolve))
      try { return await look(address) } finally {
        const next = waiting.shift()
        if (next) next()
        else free++
      }
    })()
    seen.set(address, work)
    work.catch(() => seen.delete(address))
    return work
  }
}

const words = (post: NewPost) => post.text.replace(/\s+/g, ' ').trim()
const heading = (post: NewPost) => post.title.trim() || words(post).slice(0, 90)

/** One of the latest posts, by its picture, or by a letter in a color of its own. */
function Tile(props: { post: NewPost; open: (url: string) => void }) {
  const [broken, setBroken] = createSignal(false)
  const picture = () => { const media = props.post.data.media?.[0]; return media?.image }
  const hue = () => [...heading(props.post)].slice(0, 8).reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 360, 7)
  return <a href={props.post.url} title={heading(props.post)} onClick={event => { event.preventDefault(); props.open(props.post.url) }}>
    <Show when={!broken() && picture()} fallback={<i aria-hidden="true" style={{ background: `light-dark(hsl(${hue()} 32% 72%), hsl(${hue()} 22% 34%))` }}>{[...heading(props.post).replace(/[^\p{L}\p{N}]/gu, '')][0]?.toUpperCase() ?? '·'}</i>}>
      {url => <img src={url()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(true)} />}</Show>
    <strong>{heading(props.post)}</strong><small>{ago(props.post.at)}</small>
  </a>
}

/** A feed to subscribe to. A `quiet` one only shows its posts when asked, the others once they are in sight. */
function Offer(props: { offer: FeedOffer; quiet?: boolean; reader: Reader; look: Look; stay: () => void; done: (id: string) => void; open: (url: string) => void }) {
  let card!: HTMLLIElement
  const offer = () => props.offer
  const [found, setFound] = createSignal<FeedFound>()
  const [state, setState] = createSignal<'' | 'loading' | 'failed'>('')
  const [whole, setWhole] = createSignal(false)
  const [adding, setAdding] = createSignal(false)
  const [issue, setIssue] = createSignal('')
  let gone = false
  onCleanup(() => { gone = true })
  const address = () => offer().url
  /** The subscription to it, if there is one. */
  const mine = () => props.reader.sources().find(row => row.url === address() || row.id === found()?.id)
  async function load() {
    if (untrack(found) || untrack(state) === 'loading') return untrack(found)
    setState('loading')
    setIssue('')
    try {
      const feed = await props.look(untrack(address))
      if (!gone) { setFound(feed); setState('') }
      return feed
    } catch (error) {
      if (!gone) { setState('failed'); setIssue(reason(untrack(address), message(error))) }
    }
  }
  onSettled(() => {
    if (untrack(() => props.quiet)) return
    if (typeof IntersectionObserver === 'undefined') { void load(); return }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void load()
    }, { rootMargin: '120px' })
    observer.observe(card)
    return () => observer.disconnect()
  })
  async function subscribe() {
    if (untrack(adding)) return
    setAdding(true)
    setIssue('')
    try {
      const feed = await props.look(untrack(address))
      if (gone) return
      props.stay()
      await props.reader.subscribe(untrack(address), feed)
    } catch (error) { if (!gone) setIssue(reason(untrack(address), message(error))) }
    finally { if (!gone) setAdding(false) }
  }
  const preview = () => { setWhole(!untrack(whole)); void load() }
  const rate = () => { const count = offer().weekly ?? (found() && weekly(found()!.posts, Date.now())); return count ? Math.max(1, Math.round(count)) : undefined }
  const title = () => offer().title || found()?.title || address()
  const tiles = () => found()?.posts.slice(0, 4) ?? []
  return <li class="reader-offer" ref={card} data-quiet={props.quiet ? '' : undefined}>
    <div class="reader-offer-head">
      <Show when={!props.quiet}><Icon source={{ id: address(), url: address(), name: title(), icon: offer().icon || found()?.icon }} /></Show>
      <div>
        <strong>{title()}</strong><Show when={address().startsWith('rsshub:')}><small class="reader-hub">RSSHub</small></Show>
        <Show when={!props.quiet}><p>{address()}</p><Show when={offer().description}>{text => <p>{text()}</p>}</Show></Show>
      </div>
      <Show when={props.quiet}><Buttons /></Show>
    </div>
    <Show when={!props.quiet}>
      <Show when={state() === 'loading'}><div class="reader-tiles" role="status" aria-label={t('Reading the latest posts…')}><i /><i /><i /><i /></div></Show>
      <Show when={tiles().length && !whole()}><div class="reader-tiles"><For each={tiles()} keyed={post => post.key}>{post => <Tile post={post()} open={props.open} />}</For></div></Show>
    </Show>
    <Show when={props.quiet && whole() && state() === 'loading'}><p class="reader-loading" role="status"><i class="reader-spin" />{t('Reading the latest posts…')}</p></Show>
    <Show when={whole() && found()}>{feed => <ol class="reader-latest">
      <For each={feed().posts.slice(0, 10)} keyed={post => post.key}>{post => <li>
        <a href={post().url} onClick={event => { event.preventDefault(); props.open(post().url) }}><strong>{heading(post())}</strong>
          <Show when={post().title && words(post()).slice(0, 160)}>{text => <span>{text()}</span>}</Show></a><small>{ago(post().at)}</small></li>}</For>
    </ol>}</Show>
    <Show when={issue() && (!props.quiet || whole() || !adding())}><p class="reader-offer-issue" role="alert"><span>{issue()}</span>
      <button type="button" onClick={() => void load()}>{t('Try again')}</button></p></Show>
    <Show when={!props.quiet}><footer>
      <Show when={offer().subscribers}>{count => <span>{t('{0} subscribers', compact.format(count()))}</span>}</Show>
      <Show when={rate()}>{count => <span>{t('{0} posts a week', number(count()))}</span>}</Show>
      <Buttons />
    </footer></Show>
  </li>

  function Buttons() {
    return <span class="reader-offer-buttons">
      <button type="button" class="reader-tool" aria-expanded={whole() ? 'true' : 'false'} onClick={preview}>{whole() ? t('Collapse') : t('Preview')}</button>
      <Show when={mine()} fallback={<button type="button" class="ob-button ob-button-primary" disabled={adding()} onClick={() => void subscribe()}>{adding() ? t('Adding…') : t('Subscribe')}</button>}>
        {row => <button type="button" class="ob-button" title={t('Subscribed')} onClick={() => props.done(row().id)}>{t('Read')}</button>}</Show>
    </span>
  }
}

/** Finds subscriptions by a name or an address, shows what they bring, and suggests a few. `stay` keeps this open when there is a first one. */
export default function AddFeed(props: { reader: Reader; stay: () => void; done: (id?: string) => void; open: (url: string) => void }) {
  const reader = untrack(() => props.reader)
  let field!: HTMLInputElement
  let hub!: HTMLInputElement
  const [offers, setOffers] = createSignal<FeedOffer[]>()
  const [busy, setBusy] = createSignal(false)
  const [issue, setIssue] = createSignal('')
  const [login, setLogin] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const [server, setServer] = createSignal(false)
  const kind = createMemo(() => recognize(typed()))
  const kinds = { x: t('X account'), post: t('The author of a post on X'), rsshub: 'RSSHub', web: t('Website or RSS: the feed is found by itself') }
  const look = looking(reader.lookUp)
  let turn = 0
  onCleanup(() => { turn = -1 })
  function clear() {
    turn++
    setBusy(false)
    setOffers(undefined)
    setIssue('')
    setLogin('')
  }
  async function search(text: string) {
    const query = text.trim()
    clear()
    if (!query) return
    const now = turn
    setBusy(true)
    try {
      const address = recognize(query)
      if (address) {
        try {
          const feed = await look(query)
          if (now === turn) setOffers([{ url: query, title: feed.title, icon: feed.icon }])
          return
        } catch (error) {
          if (now !== turn) return
          if (signInSite(message(error))) { setLogin(query); return }
          // A name can look like an address, as `node.js` does.
          const names = address.kind === 'web' && !/:\/\/|\//.test(query) ? await reader.search(query).catch(() => []) : []
          if (now !== turn) return
          if (names.length) setOffers(names)
          else setIssue(reason(query, message(error)))
          return
        }
      }
      const found = await reader.search(query)
      if (now !== turn) return
      setOffers(found.length ? found : undefined)
      if (!found.length) setIssue(t('Nothing found by this name. Try another one, or paste an address.'))
    } catch { if (now === turn) setIssue(t('The search could not be reached. Try again, or paste an address.')) }
    finally { if (now === turn) setBusy(false) }
  }
  const shared = { reader, look, stay: () => props.stay(), done: (id: string) => props.done(id), open: (url: string) => props.open(url) }
  return <section class="reader-add">
    <h2>{t('Add a subscription')}</h2>
    <form onSubmit={event => { event.preventDefault(); void search(field.value) }}>
      <input ref={field} type="text" spellcheck={false} autocomplete="off" autocapitalize="off" placeholder={t('A name, an address, @account or rsshub://…')} aria-label={t('Name or address')}
        onInput={event => { setTyped(event.currentTarget.value); setIssue(''); setLogin(''); if (!event.currentTarget.value) clear() }} />
      <button type="submit" class="ob-button ob-button-primary" disabled={busy()}>{busy() ? t('Looking it up…') : t('Search')}</button>
      <button type="button" class="ob-button" onClick={() => props.done()}>{t('Close')}</button>
    </form>
    <Show when={kind()} fallback={<p class="reader-kind">{t('Names are looked up at Feedly and in the list of RSSHub.')}</p>}>{found => <p class="reader-kind"><b data-kind={found().kind}>{kinds[found().kind]}</b> {found().name}</p>}</Show>
    <Show when={login()}><SignInPrompt site="x" reason={t('X shows the author of this address only after signing in.')} onDone={() => void search(login())} /></Show>
    <Show when={issue()}><p role="alert" class="daily-info">{issue()}</p></Show>
    <Show when={offers()} fallback={<Show when={!busy()}>
      <h3>{t('Suggestions')}</h3>
      <For each={groups}>{group => <section class="reader-suggestions"><h4>{group.title}</h4>
        <ul><For each={group.feeds}>{feed => <Offer quiet offer={feed} {...shared} />}</For></ul></section>}</For>
      <p class="reader-hubs"><a href="https://docs.rsshub.app/routes/popular" onClick={event => { event.preventDefault(); props.open('https://docs.rsshub.app/routes/popular') }}>{t('Find more on RSSHub')} ↗</a>
        <button type="button" aria-expanded={server() ? 'true' : 'false'} onClick={() => setServer(!server())}>{t('My RSSHub server')}</button></p>
      <Show when={server()}><form class="reader-server" onSubmit={event => { event.preventDefault(); const address = hub.value.trim().replace(/\/+$/, ''); if (address && !/^https:\/\/[^\s/]+\.[^\s/]+(?:\/\S*)?$/.test(address)) { setIssue(t('Enter an address that begins with https://')); return } reader.setHub(address); setServer(false) }}>
        <input ref={hub} type="text" inputmode="url" spellcheck={false} autocomplete="off" value={reader.hub()} placeholder="https://rsshub.example.com" aria-label={t('My RSSHub server')} />
        <button type="submit" class="ob-button">{t('Save')}</button>
        <p>{t('Asked first. Without one, Onebox asks public servers run by volunteers, who can see which routes are read.')}</p>
      </form></Show>
      <Transfer reader={reader} />
    </Show>}>{rows => <>
      <p class="reader-found" role="status">{t('{0} found', number(rows().length))} <button type="button" aria-label={t('Clear the results')} title={t('Clear the results')} onClick={() => { field.value = ''; setTyped(''); clear(); field.focus() }}>×</button></p>
      <ul class="reader-offers"><For each={rows()} keyed={offer => offer.url}>{offer => <Offer offer={offer()} {...shared} />}</For></ul>
    </>}</Show>
  </section>
}

const listFilter = { name: 'OPML', extensions: ['opml', 'xml'] }
/** Takes the list of subscriptions to another computer, or from another reader. */
function Transfer(props: { reader: Reader }) {
  const reader = untrack(() => props.reader)
  const [busy, setBusy] = createSignal(false)
  const [done, setDone] = createSignal('')
  const run = (work: () => Promise<string | undefined>) => async () => {
    setBusy(true)
    setDone('')
    try { setDone(await work() ?? '') }
    catch (error) { setDone(error instanceof Error && error.message === 'no-opml' ? t('This file holds no list of subscriptions.') : t('That did not work. Try again.')) }
    finally { setBusy(false) }
  }
  const give = run(async () => {
    const path = await saveFile({ defaultPath: `Onebox-${t('Subscriptions')}-${new Date().toLocaleDateString('sv')}.opml`, filters: [{ name: 'OPML', extensions: ['opml'] }] })
    if (!path) return
    await tauriFileSystem.writeText(path, reader.list())
    return t('Exported {0} subscriptions. Import the file on the other computer.', number(reader.sources().length))
  })
  const take = run(async () => {
    const path = await openFile({ multiple: false, filters: [listFilter] })
    if (typeof path !== 'string') return
    const { added, all } = await reader.take(await tauriFileSystem.readText(path))
    return t('Added {0} of {1}. The others were here already.', number(added), number(all))
  })
  return <section class="reader-transfer">
    <h3>{t('Another computer')}</h3>
    <p>{t('Take the list along as an OPML file, which other readers understand, too. Articles are not in it, each computer fetches them itself.')}</p>
    <div><button type="button" class="ob-button" disabled={busy() || !reader.sources().length} onClick={give}>{t('Export subscriptions…')}</button>
      <button type="button" class="ob-button" disabled={busy()} onClick={take}>{t('Import subscriptions…')}</button></div>
    <Show when={done()}><p role="status" class="daily-info">{done()}</p></Show>
  </section>
}
