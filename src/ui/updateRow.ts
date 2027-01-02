import { locale, t } from '../i18n'
import { desktopAttachments } from '../io/tauri'
import type { AppUpdate } from '../io/appUpdate'
import { dialogButton } from './dialogKit'

const releases = 'https://github.com/richaction/onebox/releases'
const moment = (at: number) => new Date(at).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** The version of Onebox, whether there is a newer one, and the way to get it. `leave` saves everything, or says why it cannot yet. */
export function updateRow(update: AppUpdate, leave?: () => Promise<void>) {
  const row = document.createElement('div')
  row.className = 'settings-row settings-update'
  const copy = document.createElement('div')
  const name = document.createElement('div')
  const detail = document.createElement('p')
  detail.setAttribute('role', 'status')
  const notes = document.createElement('div')
  notes.className = 'settings-update-notes'
  const bar = document.createElement('progress')
  bar.max = 1
  copy.append(name, detail, bar, notes)
  const page = dialogButton(t('Download page'), () => { void desktopAttachments.openWeb(releases + '/latest') })
  const action = dialogButton('', () => {
    const { step } = update.state()
    if (leave && (step === 'found' || step === 'ready' || (step === 'failed' && update.state().found))) void update.run(leave)
    else void update.check()
  })
  const controls = document.createElement('div')
  controls.className = 'language-controls'
  controls.append(page, action)
  row.append(copy, controls)

  function show() {
    const { version, supported, step, found, progress, blocked, problem, checked } = update.state()
    const waits = step === 'checking' || step === 'loading' || step === 'installing'
    name.textContent = version ? `Onebox ${version}` : 'Onebox'
    detail.textContent = !supported ? t('This copy of Onebox does not update itself.')
      : blocked ? t('The update is ready.') + ' ' + blocked
      : problem === 'signature' ? t('The file that arrived is not the genuine one, so it was not installed. Try again later.')
      : problem === 'install' ? t('The update could not be put in place. Try again, or download Onebox and replace it by hand.')
      : problem === 'offline' ? found ? t('The update could not be loaded. Check the connection and try again.') : t('Could not check for updates. Check the connection and try again.')
      : step === 'checking' ? t('Checking for updates…')
      : step === 'loading' ? progress === undefined ? t('Loading version {0}…', found!.version) : t('Loading version {0}: {1}%', found!.version, Math.round(progress * 100))
      : step === 'installing' ? t('Installing. Onebox starts again in a moment.')
      : found ? t('Version {0} is available.', found.version)
      : checked ? t('Onebox is up to date. Last checked {0}.', moment(checked)) : t('Onebox looks for updates once a day.')
    bar.hidden = step !== 'loading'
    if (progress === undefined) bar.removeAttribute('value')
    else bar.value = progress
    const text = found && (locale.startsWith('zh') ? found.notes || found.notes_en : found.notes_en || found.notes)
    notes.textContent = text ?? ''
    notes.hidden = !text
    action.hidden = !supported
    action.disabled = waits
    action.textContent = step === 'ready' ? t('Restart now') : found ? t('Update and restart') : t('Check for updates')
    action.classList.toggle('ob-button-primary', !!found)
    page.hidden = supported && problem !== 'install' && problem !== 'signature'
  }
  show()
  return { row, end: update.listen(show) }
}
