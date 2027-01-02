import { languages, locale, preference, readPreference, resolveLocale, savePreference, t } from '../i18n'
import { ai } from '../io/ai'
import { automaticAi, setAutomaticAi } from '../io/aiSession'
import { autoCleanAssets, setAutoCleanAssets, setShowAssets, showAssets } from '../io/assetMaintenance'
import { searchEngine, translationPreference } from '../io/translation'
import { isTauri } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { appUpdate } from '../io/appUpdate'
import { newsBackup } from '../io/newsBackup'
import { readerSync } from '../io/readerSync'
import { vault } from '../io/vault'
import { createDialog, dialogButton, icon } from './dialogKit'
import { mountPlugins, pluginOperationInProgress } from './subtitlePlugins'
import { updateRow } from './updateRow'
import './settings.css'

const allSections = [
  { id: 'general', title: t('General'), icon: 'general' },
  { id: 'account', title: t('Account'), icon: 'account' },
  { id: 'data', title: t('Data'), icon: 'archive' },
  { id: 'plugins', title: t('Plugins'), icon: 'plugins' },
] as const
// Briefs are only stored by the desktop app.
const sections = allSections.filter(section => section.id !== 'data' || isTauri())

function setting(label: string, description: string) {
  const row = document.createElement('div')
  row.className = 'settings-row'
  const copy = document.createElement('div')
  const detail = document.createElement('p')
  detail.textContent = description
  copy.append(label, detail)
  row.append(copy)
  return { row, detail }
}

function selectSetting(label: string, description: string, options: Record<string, string>) {
  const { row, detail } = setting(label, description)
  const select = document.createElement('select')
  select.setAttribute('aria-label', label)
  for (const [value, name] of Object.entries(options)) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = name
    select.append(option)
  }
  row.append(select)
  return { row, detail, select }
}

type ApplyLanguage = () => Promise<void>

function general(panel: HTMLElement, applyLanguage?: ApplyLanguage, leave?: () => Promise<void>) {
  let end: (() => void) | undefined
  if (isTauri()) {
    const version = updateRow(appUpdate, leave && (async () => {
      if (pluginOperationInProgress()) throw new Error(t('Wait for the plugin operation in Settings to finish'))
      await leave()
    }))
    end = version.end
    panel.append(version.row)
  }
  const hint = t('Choose the language for the Onebox interface.')
  const language = selectSetting(t('Language'), hint, { system: t('Follow system'), ...languages })
  const picker = language.select
  for (const option of picker.options) {
    if (option.value !== 'system') option.lang = option.value
  }
  language.detail.setAttribute('role', 'status')
  const apply = dialogButton(t('Apply now'), async () => {
    if (!applyLanguage || apply.disabled) return
    const dialog = panel.closest('dialog')!
    apply.disabled = true
    dialog.inert = true
    language.detail.textContent = t('Saving and reloading…')
    try {
      if (pluginOperationInProgress()) throw new Error(t('Wait for the plugin operation in Settings to finish'))
      await applyLanguage()
    } catch (error) {
      language.detail.textContent = error instanceof Error ? error.message : t('Could not reload the interface. Try again.')
    } finally {
      dialog.inert = false
      apply.disabled = false
    }
  }, 'primary')
  const controls = document.createElement('div')
  controls.className = 'language-controls'
  controls.append(picker, apply)
  language.row.append(controls)
  function updateLanguage() {
    const pending = resolveLocale(preference(picker.value)) !== locale
    apply.hidden = !pending || !applyLanguage
    language.detail.textContent = !pending ? hint : applyLanguage
      ? t('Apply now to save and reload, or wait until next launch. Reloading clears undo history and AI chats.')
      : t('Changes apply the next time you open Onebox.')
  }
  picker.value = readPreference()
  updateLanguage()
  picker.onchange = () => {
    try {
      savePreference(preference(picker.value))
      updateLanguage()
    } catch {
      picker.value = readPreference()
      updateLanguage()
      language.detail.textContent = t('Could not save language preference.')
    }
  }

  const { row, select } = selectSetting(t('Appearance'), t('Choose the Onebox theme.'), {
    '': t('Follow system'), light: t('Light'), dark: t('Dark'),
  })
  select.value = document.documentElement.dataset.theme ?? ''
  select.onchange = () => {
    if (select.value) document.documentElement.dataset.theme = select.value
    else delete document.documentElement.dataset.theme
    localStorage.setItem('onebox.theme', select.value)
  }
  const translation = selectSetting(t('Search translation'), t('Local translation runs offline. The first use offers to install the plugin.'), {
    gpt: 'AI', hymt: t('Local · HY-MT1.5'),
  })
  translation.select.value = searchEngine()
  translation.select.onchange = () => localStorage.setItem(translationPreference, translation.select.value)
  panel.append(language.row, row, translation.row)
  if (isTauri()) {
    const visibility = selectSetting(t('Show assets folders'), t('Only affects the workspace sidebar.'), {
      off: t('Off'), on: t('On'),
    })
    visibility.select.value = showAssets() ? 'on' : 'off'
    visibility.select.onchange = () => setShowAssets(visibility.select.value === 'on')
    const cleanup = selectSetting(t('Automatic attachment cleanup'),
      t('Check weekly. Move unused Onebox imports to Trash after two checks at least 7 days apart.'), {
        on: t('On'), off: t('Off'),
      })
    cleanup.select.value = autoCleanAssets() ? 'on' : 'off'
    cleanup.select.onchange = () => setAutoCleanAssets(cleanup.select.value === 'on')
    const updates = selectSetting(t('Look for updates'), t('Once a day. Only the version is asked for. Nothing is installed without you.'), { on: t('On'), off: t('Off') })
    updates.select.value = appUpdate.automatic() ? 'on' : 'off'
    updates.select.onchange = () => appUpdate.setAutomatic(updates.select.value === 'on')
    panel.append(visibility.row, cleanup.row, updates.row)
  }
  return end
}

function account(panel: HTMLElement) {
  const { row, detail } = setting('ChatGPT', t('Loading account…'))
  panel.append(row)
  const action = dialogButton(t('Sign in with ChatGPT'))
  row.append(action)
  const note = document.createElement('p')
  note.textContent = t('Sign in to use AI writing, note Q&A and summaries. Editing, local search and subscriptions work without ChatGPT.')
  const automatic = selectSetting(t('Automatic AI tasks'),
    t('While signed in, update note summaries when idle in summary view. Manual AI tools remain available when off.'),
    { on: t('On'), off: t('Off') })
  automatic.select.value = automaticAi() ? 'on' : 'off'
  automatic.select.onchange = () => setAutomaticAi(automatic.select.value === 'on')
  panel.append(note, automatic.row)
  let disposed = false
  let version = 0
  let loginId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let off: (() => void) | undefined
  function cancel() {
    if (loginId) void ai.cancelLogin(loginId).catch(() => {})
    loginId = undefined
    clearTimeout(timer)
  }
  async function refresh(error?: string) {
    const id = ++version
    action.disabled = true
    try {
      const user = await ai.account()
      if (disposed || id !== version) return
      detail.textContent = error || (user ? [user.email, user.plan].filter(Boolean).join(' · ') : t('Signed out'))
      action.textContent = user ? t('Sign out') : t('Sign in with ChatGPT')
      action.onclick = user ? async () => {
        action.disabled = true
        try { await ai.logout(); void refresh() }
        catch (reason) { void refresh(String(reason)) }
      } : signIn
    } catch {
      if (disposed || id !== version) return
      detail.textContent = t('Cannot load account. Check the AI sidebar connection.')
      action.textContent = t('Retry')
      action.onclick = () => void refresh()
    } finally { if (!disposed && id === version) action.disabled = false }
  }
  async function signIn() {
    const id = ++version
    action.disabled = true
    try {
      off ??= await ai.events(event => {
        if (disposed) return
        if (event.method === 'disconnected') {
          cancel()
          void refresh(t('AI disconnected. Try again.'))
        } else if (event.method === 'account/login/completed' && (!loginId || event.params.loginId === loginId)) {
          loginId = undefined
          clearTimeout(timer)
          void refresh(event.params.success ? undefined : event.params.error)
        }
      })
      if (disposed) { off(); return }
      const token = await ai.login()
      if (disposed || id !== version) { void ai.cancelLogin(token).catch(() => {}); return }
      loginId = token
      detail.textContent = t('Finish signing in to ChatGPT in your browser')
      action.textContent = t('Cancel sign-in')
      action.disabled = false
      action.onclick = () => { cancel(); void refresh() }
      timer = setTimeout(() => { cancel(); void refresh() }, 180000)
    } catch (reason) { if (!disposed && id === version) void refresh(String(reason)) }
  }
  void refresh()
  return () => { disposed = true; off?.(); cancel() }
}

function confirmStopSyncing() {
  return new Promise<boolean>(resolve => {
    let sure = false
    const { dialog, body, footer } = createDialog({ className: 'settings-confirm', title: t('Stop syncing?'), onClose: () => dialog.close() })
    const text = document.createElement('p')
    text.textContent = t('Changes on this computer and on the others no longer reach each other. Nothing is deleted, and you can resume at any time.')
    body.append(text)
    const cancel = dialogButton(t('Cancel'), () => dialog.close())
    const stop = dialogButton(t('Stop syncing'), () => { sure = true; dialog.close() })
    stop.classList.add('settings-danger-sure')
    footer.append(cancel, stop)
    dialog.onclose = () => { dialog.remove(); resolve(sure) }
    document.body.append(dialog)
    dialog.showModal()
    cancel.focus()
  })
}

/** Everything besides the documents is backed up by itself: here every day, and in a folder of a cloud drive, which also
 *  keeps several computers the same. */
function backupRow(panel: HTMLElement, reload?: ApplyLanguage) {
  const { row, detail } = setting(t('Backup and sync'), t('Subscriptions, what you have read, X accounts, search results, reports and settings are backed up automatically. Documents, AI chats and passwords are not included.'))
  row.classList.add('settings-backup')
  const status = document.createElement('p')
  const result = document.createElement('p')
  for (const line of [status, result]) line.setAttribute('role', 'status')
  detail.after(status, result)
  const moment = (at: number) => new Date(at).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const dialog = () => panel.closest('dialog')!
  const applied = t('They apply after reloading, which clears AI chats.')

  const show = async () => {
    const backups = await newsBackup.list().catch(() => [])
    const { last, error } = readerSync.state()
    status.textContent = [
      backups.length ? t('This computer: last backed up {0}.', moment(backups[0].at)) : t('This computer: the first backup follows shortly.'),
      error ? t('Not synced: {0}', error) : !last ? t('Choose a folder synced across your computers to store an extra backup and merge changes.')
        : last.paused ? t('Syncing is stopped ({0}). Nothing was deleted.', last.folder)
        : t('Synced through {0}.', last.folder) + ' ' + (last.others.length ? t('Other computers: {0}.', last.others.map(({ name, at }) => `${name} (${moment(at)})`).join(', '))
          : t('No other computer yet. Choose the same folder there.')),
    ].join(' ')
    choose.textContent = last ? t('Change folder…') : t('Choose folder…')
    stop.hidden = !last
    stop.textContent = last?.paused ? t('Resume syncing') : t('Stop syncing')
    stop.classList.toggle('settings-danger', !!last && !last.paused)
  }
  const run = async (work: () => Promise<string | undefined>) => {
    choose.disabled = stop.disabled = true
    dialog().inert = true
    apply.remove()
    result.textContent = ''
    try { result.textContent = await work() ?? '' }
    catch (error) { result.textContent = error instanceof Error ? error.message : String(error) }
    finally {
      dialog().inert = false
      choose.disabled = stop.disabled = false
    }
    await show()
  }
  /** Settings are read when the window loads. */
  const took = (settings: number) => {
    if (settings && reload) controls.append(apply)
    return settings ? t('Settings: {0}.', settings) + ' ' + applied : ''
  }
  const apply = dialogButton(t('Reload now'), async () => {
    dialog().inert = true
    try {
      if (pluginOperationInProgress()) throw new Error(t('Wait for the plugin operation in Settings to finish'))
      await reload!()
    } catch (error) { result.textContent = error instanceof Error ? error.message : String(error) }
    finally { dialog().inert = false }
  }, 'primary')
  const choose = dialogButton('', async () => {
    const folder = await open({ directory: true, multiple: false })
    // What went wrong stands in the line above.
    if (typeof folder === 'string') await run(() => readerSync.choose(folder).then(({ settings }) => took(settings), () => undefined))
  })
  const stop = dialogButton(t('Stop syncing'), async () => {
    if (readerSync.state().last?.paused) return run(() => readerSync.resume().then(({ settings }) => took(settings), () => undefined))
    if (await confirmStopSyncing()) await run(() => readerSync.choose(null).then(() => undefined, () => undefined))
  })
  const controls = document.createElement('div')
  controls.className = 'language-controls'
  controls.append(stop, choose)
  row.append(controls)
  panel.append(row)
  void show()
  void readerSync.now().then(show)
}

function vaultRow(panel: HTMLElement) {
  const { row, detail } = setting(t('Encrypted notes'), t('Right-click a note and choose Encrypt. No AI can read it, and it opens on every computer with the same password.'))
  detail.setAttribute('role', 'status')
  const edit = async (recover = false) => {
    const { changePassword } = await import('./vaultDialogs')
    if (panel.isConnected && await changePassword(recover)) detail.textContent = t('The password was changed.')
  }
  const change = dialogButton(t('Change password'), () => void edit())
  change.hidden = true
  void vault.status().then(({ exists }) => { change.hidden = !exists }).catch(() => {})
  row.append(change)
  panel.append(row)
  return edit
}

/** `leave` saves everything before Onebox is started anew, and fails while something has to be finished. */
export function openSettings(applyLanguage?: ApplyLanguage, leave?: () => Promise<void>, target?: 'recover-password') {
  if (document.querySelector('dialog[open]')) return
  return new Promise<void>(resolve => {
    const { dialog, header, body, footer } = createDialog({
      className: 'settings-window', title: t('Settings'), onClose: close,
    })
    const nav = document.createElement('div')
    nav.setAttribute('role', 'tablist')
    nav.setAttribute('aria-label', t('Settings categories'))
    nav.setAttribute('aria-orientation', 'vertical')
    const tabs = sections.map(section => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.setAttribute('role', 'tab')
      tab.id = 'settings-' + section.id
      tab.setAttribute('aria-controls', tab.id + '-panel')
      tab.append(icon(section.icon), section.title)
      tab.onclick = () => show(section.id)
      nav.append(tab)
      return tab
    })
    header.append(nav)
    footer.remove()
    const panels = sections.map((section, index) => {
      const panel = document.createElement('section')
      panel.setAttribute('role', 'tabpanel')
      panel.id = tabs[index].id + '-panel'
      panel.setAttribute('aria-labelledby', tabs[index].id)
      const heading = document.createElement('h2')
      heading.textContent = section.title
      panel.append(heading)
      body.append(panel)
      return panel
    })
    let editPassword: ReturnType<typeof vaultRow> | undefined
    let closeAccount: (() => void) | undefined
    let closeGeneral: (() => void) | undefined
    let unmount: (() => void) | undefined
    function show(id: typeof sections[number]['id']) {
      sections.forEach(({ id: key }, index) => {
        const selected = key === id
        const panel = panels[index]
        tabs[index].tabIndex = selected ? 0 : -1
        tabs[index].setAttribute('aria-selected', String(selected))
        panel.hidden = !selected
        if (!selected || panel.childElementCount > 1) return
        switch (key) {
          case 'general': closeGeneral = general(panel, applyLanguage, leave); break
          case 'account': closeAccount = account(panel); break
          case 'data':
            backupRow(panel, applyLanguage)
            editPassword = vaultRow(panel)
            break
          case 'plugins': unmount = mountPlugins(panel); break
        }
      })
    }
    nav.onkeydown = event => {
      const index = tabs.indexOf(event.target as HTMLButtonElement)
      const next = ({ ArrowDown: index + 1, ArrowUp: index - 1, ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 } as Record<string, number>)[event.key]
      if (typeof next !== 'number') return
      event.preventDefault()
      const tab = tabs[(next + tabs.length) % tabs.length]
      tab.click()
      tab.focus()
    }
    function close() {
      if (dialog.inert) return
      closeAccount?.()
      closeGeneral?.()
      unmount?.()
      dialog.close()
      dialog.remove()
      resolve()
    }
    dialog.oncancel = event => { event.preventDefault(); close() }
    show(target === 'recover-password' ? 'data' : appUpdate.state().found ? 'general' : 'plugins')
    header.tabIndex = -1
    header.autofocus = true
    document.body.append(dialog)
    dialog.showModal()
    if (target === 'recover-password') void editPassword?.(true)
  })
}
