import { languages, locale, preference, readPreference, resolveLocale, savePreference, t } from '../i18n'
import { ai } from '../io/ai'
import { searchEngine, translationPreference } from '../io/translation'
import { isTauri } from '@tauri-apps/api/core'
import { open, save } from '@tauri-apps/plugin-dialog'
import { newsBackup, type BackupCount } from '../io/newsBackup'
import { readerSync } from '../io/readerSync'
import { lockRequest, vault } from '../io/vault'
import { createDialog, dialogButton, icon } from './dialogKit'
import { mountPlugins, pluginOperationInProgress } from './subtitlePlugins'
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

function general(panel: HTMLElement, applyLanguage?: ApplyLanguage) {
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
    gpt: 'GPT', hymt: t('Local · HY-MT1.5'),
  })
  translation.select.value = searchEngine()
  translation.select.onchange = () => localStorage.setItem(translationPreference, translation.select.value)
  panel.append(language.row, row, translation.row)
}

function account(panel: HTMLElement, openAi?: () => void) {
  const { row, detail } = setting('ChatGPT', t('Loading account…'))
  panel.append(row)
  const action = dialogButton(t('Sign in with ChatGPT'))
  row.append(action)
  if (openAi) row.append(dialogButton(t('Open AI sidebar'), openAi))
  const note = document.createElement('p')
  note.textContent = t('ChatGPT enables AI writing, search terms, summaries and translation. You can use Onebox without signing in.')
  panel.append(note)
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
          void refresh(t('Codex disconnected. Try again.'))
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

const backupFilter = { name: t('Onebox backup'), extensions: ['onebox-backup'] }
/** Keeps the subscriptions of several computers the same through a folder of a cloud drive. */
function syncRow(panel: HTMLElement) {
  const hint = t('Choose a folder that your cloud drive copies, the same one on every computer. Subscriptions, what you have read, daily news and search results come together by themselves.')
  const { row, detail } = setting(t('Sync computers'), hint)
  detail.setAttribute('role', 'status')
  const moment = (at: number) => new Date(at).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const show = () => {
    const { last, error } = readerSync.state()
    detail.textContent = error ? t('Not synced: {0}', error) : !last ? hint
      : t('Synced through {0}.', last.folder) + ' ' + (last.others.length
        ? t('Other computers: {0}.', last.others.map(({ name, at }) => `${name} (${moment(at)})`).join(', '))
        : t('No other computer yet. Choose the same folder there.'))
    choose.textContent = last ? t('Change folder…') : t('Choose folder…')
    stop.hidden = !last
  }
  const run = async (folder: string | null) => {
    choose.disabled = stop.disabled = true
    try { await readerSync.choose(folder) } catch { /* Shown below. */ }
    finally { choose.disabled = stop.disabled = false }
    show()
  }
  const choose = dialogButton('', async () => {
    const folder = await open({ directory: true, multiple: false })
    if (typeof folder === 'string') await run(folder)
  })
  const stop = dialogButton(t('Stop syncing'), () => void run(null))
  const controls = document.createElement('div')
  controls.className = 'language-controls'
  controls.append(stop, choose)
  row.append(controls)
  panel.append(row)
  show()
  void readerSync.now().then(show)
}

function vaultRow(panel: HTMLElement) {
  const { row, detail } = setting(t('Encrypted notes'), t('Right-click a note and choose Encrypt. No AI can read it, and it opens on every computer with the same password.'))
  detail.setAttribute('role', 'status')
  const change = dialogButton(t('Change password'), async () => {
    const { changePassword } = await import('./vaultDialogs')
    if (await changePassword()) detail.textContent = t('The password was changed.')
  })
  const lock = dialogButton(t('Lock now'), () => { window.dispatchEvent(new Event(lockRequest)); detail.textContent = t('Locked.') })
  change.hidden = lock.hidden = true
  void vault.status().then(({ exists, open }) => { change.hidden = !exists; lock.hidden = !open }).catch(() => {})
  row.append(change, lock)
  panel.append(row)
}

function data(panel: HTMLElement, reload?: ApplyLanguage) {
  syncRow(panel)
  const summary = ({ zhihu, x, accounts, sources, posts }: BackupCount) => t('{0} Zhihu briefs, {1} X briefs, {2} account records, {3} search results and {4} articles', zhihu, x, accounts, sources, posts)
  const add = (label: string, description: string, action: string, run: () => Promise<string | undefined>) => {
    const { row, detail } = setting(label, description)
    detail.setAttribute('role', 'status')
    const button = dialogButton(action, async () => {
      const dialog = panel.closest('dialog')!
      button.disabled = true
      dialog.inert = true
      try { detail.textContent = await run() ?? description }
      catch (error) { detail.textContent = error instanceof Error ? error.message : String(error) }
      finally {
        dialog.inert = false
        button.disabled = false
      }
    })
    row.append(button)
    panel.append(row)
    return row
  }
  const now = new Date()
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  add(t('Back up Onebox'), t('Saves subscriptions, daily news, X accounts, search results, research reports and settings to one file. Documents, AI chats and passwords are not included.'), t('Back up…'), async () => {
    const path = await save({ defaultPath: `Onebox-${day}.onebox-backup`, filters: [backupFilter] })
    return path ? t('Backed up: {0}.', summary(await newsBackup.save(path))) : undefined
  })
  const apply = dialogButton(t('Reload now'), async () => {
    const detail = restoreRow.querySelector<HTMLElement>('[role=status]')!
    const dialog = panel.closest('dialog')!
    dialog.inert = true
    try {
      if (pluginOperationInProgress()) throw new Error(t('Wait for the plugin operation in Settings to finish'))
      await reload!()
    } catch (error) { detail.textContent = error instanceof Error ? error.message : String(error) }
    finally { dialog.inert = false }
  }, 'primary')
  const restoreRow = add(t('Restore a backup'), t('Brings the data of two computers together. Where they differ, the later change counts. To make both the same, back up here afterwards and restore that on the other one.'), t('Restore…'), async () => {
    const path = await open({ multiple: false, filters: [backupFilter] })
    if (typeof path !== 'string') return
    const count = await newsBackup.restore(path)
    const parts = [count.zhihu + count.x + count.accounts + count.sources + count.posts && t('Restored: {0}.', summary(count)),
      count.reading && t('Subscriptions and reading marks: {0} changes.', count.reading),
      count.reports && t('Research reports: {0}.', count.reports),
      count.settings && t('Settings: {0}. They apply after reloading, which clears AI chats.', count.settings)].filter(Boolean)
    if (count.settings && reload) restoreRow.append(apply)
    return parts.join(' ') || t('Everything in this backup is already here.')
  })
  vaultRow(panel)
}

export function openSettings(openAi?: () => void, applyLanguage?: ApplyLanguage) {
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
    let closeAccount: (() => void) | undefined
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
          case 'general': general(panel, applyLanguage); break
          case 'account': closeAccount = account(panel, openAi && (() => { close(); openAi() })); break
          case 'data': data(panel, applyLanguage); break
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
      unmount?.()
      dialog.close()
      dialog.remove()
      resolve()
    }
    dialog.oncancel = event => { event.preventDefault(); close() }
    show('plugins')
    header.tabIndex = -1
    header.autofocus = true
    document.body.append(dialog)
    dialog.showModal()
  })
}
