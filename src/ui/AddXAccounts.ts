import { untrack } from 'solid-js'
import { findAccounts, followed, type FoundAccount } from '../core/xBrief'
import { locale, t } from '../i18n'
import { lookUpAccount, type Profile, type XBriefs } from '../io/xBrief'
import { createDialog, dialogButton } from './dialogKit'

const parallel = 3
type Row = { found: FoundAccount; element: HTMLLabelElement; box: HTMLInputElement; profile?: Profile; started: boolean; settled: boolean; touched: boolean }

/** Finds the X accounts in whatever is pasted, shows who they are, and follows the chosen ones. */
export function addXAccounts(x: XBriefs) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts x-add', title: t('Add X accounts'),
    description: t('Paste a profile link, a post link, @handles or any text that contains them.'), onClose: () => dialog.close() })
  const input = document.createElement('textarea')
  input.rows = 4
  input.spellcheck = false
  input.placeholder = 'https://x.com/dotey\n@karpathy'
  input.setAttribute('aria-label', t('Add X accounts'))
  const list = document.createElement('div')
  list.className = 'x-found'
  const hint = document.createElement('p')
  hint.className = 'ob-field-hint'
  hint.setAttribute('role', 'status')
  body.append(input, list, hint)

  let rows: Row[] = []
  let queue: Row[] = []
  let busy = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const known = new Map<string, Promise<Profile>>()
  const keyOf = ({ handle, post }: FoundAccount) => handle?.toLowerCase() ?? 'post:' + post
  const handleOf = (row: Row) => row.profile?.handle ?? row.found.handle
  const isFollowed = (handle?: string) => !!handle && followed(untrack(x.accounts)).some(name => name.toLowerCase() === handle.toLowerCase())
  const chosen = () => rows.filter(row => row.box.checked && !row.box.disabled && handleOf(row))

  function sync() {
    const count = new Set(chosen().map(row => handleOf(row)!.toLowerCase())).size
    add.disabled = !count
    add.textContent = count ? t('Add {0} accounts', count) : t('Add')
  }

  function draw(row: Row) {
    const handle = handleOf(row)
    const following = isFollowed(handle)
    const name = document.createElement('strong')
    name.textContent = row.profile?.name || (handle ? '@' + handle : t('Author of the post'))
    const detail = document.createElement('span')
    detail.textContent = [handle && row.profile && '@' + handle,
      row.profile?.followers && t('{0} followers', row.profile.followers.toLocaleString(locale)),
      following ? t('Already in your list') : !row.settled ? t('Looking up…')
        : !row.profile ? handle ? t('No details right now. You can still add it.') : t('Could not find the author of this post.') : ''].filter(Boolean).join(' · ')
    const text = document.createElement('div')
    text.append(name, detail)
    if (row.profile?.description) {
      const about = document.createElement('p')
      about.textContent = row.profile.description
      text.append(about)
    }
    row.box.disabled = following || (row.settled && !handle)
    // A link names an account for certain. A bare word might not, until it is found.
    if (following) row.box.checked = true
    else if (!row.touched) row.box.checked = !!handle && (!!row.profile || !!row.found.sure)
    row.element.replaceChildren(row.box, text)
    sync()
  }

  function next() {
    while (busy < parallel) {
      const row = queue.shift()
      if (!row) return
      busy++
      row.started = true
      const key = keyOf(row.found)
      let task = known.get(key)
      if (!task) known.set(key, task = lookUpAccount(row.found))
      void task.then(profile => { row.profile = profile }, () => { known.delete(key) }).finally(() => {
        busy--
        row.settled = true
        if (!dialog.isConnected) return
        if (rows.includes(row)) draw(row)
        next()
      })
    }
  }

  function read() {
    const found = findAccounts(input.value)
    const previous = rows
    rows = found.map(item => {
      const old = previous.find(row => keyOf(row.found) === keyOf(item))
      if (old) return old
      const box = document.createElement('input')
      box.type = 'checkbox'
      const row: Row = { found: item, element: document.createElement('label'), box, started: false, settled: false, touched: false }
      box.onchange = () => { row.touched = true; sync() }
      return row
    })
    queue = rows.filter(row => !row.started)
    list.replaceChildren(...rows.map(row => row.element))
    rows.forEach(draw)
    hint.textContent = input.value.trim() && !rows.length ? t('No X account found in this text.') : ''
    sync()
    next()
  }
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(read, 250) }
  input.onpaste = () => { clearTimeout(timer); timer = setTimeout(read) }

  const add = dialogButton(t('Add'), () => {
    const picked = chosen().map(row => ({ handle: handleOf(row)!, name: row.profile?.name, followers: row.profile?.followers }))
    const count = x.add(picked)
    input.value = ''
    rows = []
    queue = []
    list.replaceChildren()
    hint.textContent = t('Added {0} accounts. They are read from the next brief on.', count)
    sync()
    input.focus()
  }, 'primary')
  footer.append(dialogButton(t('Close'), () => dialog.close()), add)
  dialog.onclose = () => { clearTimeout(timer); queue = []; dialog.remove() }
  sync()
  document.body.append(dialog)
  dialog.showModal()
  input.focus()
}
