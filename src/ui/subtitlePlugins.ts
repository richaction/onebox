import { nativeMessage } from '../i18n/native'
import { t } from '../i18n'
import { Channel } from '@tauri-apps/api/core'
import { invoke } from '../io/invoke'
import { createDialog, dialogButton, icon } from './dialogKit'
import './subtitlePlugins.css'

type Engine = 'qwen' | 'whisper' | 'hymt'
const names = { qwen: 'Qwen3-ASR', whisper: 'Whisper Small', hymt: 'HY-MT1.5' }
type Info = {
  version: string | null
  latest: string
  ready: boolean
  canInstall: boolean
  notes?: string
  runtimeMb?: number
  revision?: string | null
  latestRevision: string
  mlxAudio?: string | null
  latestMlxAudio?: string
}
type Catalog = { supported: boolean; hymt: Info; qwen: Info | null; whisper: Info | null }
type Progress = { stage: string; step?: number; steps?: number; bytes?: number; total?: number }
type Task = {
  engine: Engine
  id: string
  remove: boolean
  progress: Progress
  done: Promise<boolean>
  update?: (progress: Progress) => void
}
const catalog = () => invoke<Catalog>('subtitle_plugins')
const unsupported = t('Local transcription currently requires Apple silicon. You can still import SRT or VTT subtitles.')
// Reuse an installed engine before offering a new download.
export async function bilingualEngine(): Promise<'qwen' | 'whisper'> {
  const info = await catalog()
  return info.whisper?.ready || (!info.qwen?.ready && info.whisper) ? 'whisper' : 'qwen'
}

// The native operation outlives the settings panel. Reopening it attaches to
// the current task, including the last progress event, without restarting it.
let active: Task | undefined
let lastError = ''
let errorEngine: Engine | undefined

export function pluginOperationInProgress() { return !!active }

let checking: Promise<void> | undefined
let refreshPlugins: (() => void) | undefined
let manualResult: string | undefined
const checkDay = 'onebox.plugins.lastCheckDay'

function checkUpdates(manual: boolean) {
  if (checking || active) return checking
  manualResult = undefined
  try { localStorage.setItem(checkDay, new Date().toDateString()) } catch { /* storage unavailable */ }
  checking = invoke<void>('check_subtitle_updates')
    .then(() => { if (manual) manualResult = '' }, err => { if (manual) manualResult = String(err) })
    .finally(() => {
      checking = undefined
      refreshPlugins?.()
    })
  return checking
}

export async function checkPluginsDaily() {
  if (localStorage.getItem(checkDay) === new Date().toDateString()) return
  const info = await catalog()
  if (info.supported && info.qwen?.version && localStorage.getItem(checkDay) !== new Date().toDateString()) {
    await checkUpdates(false)
  }
}

function start(engine: Engine, remove: boolean, latest: string) {
  const id = 'subtitle:plugin:' + crypto.randomUUID()
  const updates = new Channel<Progress>()
  const task: Task = {
    id, engine, remove, progress: { stage: remove ? t('Uninstalling') : t('Preparing installation') },
    done: invoke<void>('manage_subtitle_plugin', { engine, remove, id, updates, targetVersion: remove ? null : latest })
      .then(() => true, err => {
        if (String(err) !== t('Installation canceled')) lastError = String(err)
        return false
      })
      .finally(() => { active = undefined }),
  }
  lastError = ''
  errorEngine = engine
  manualResult = undefined
  active = task
  updates.onmessage = progress => {
    if (active !== task) return
    task.progress = progress
    task.update?.(progress)
  }
  return task
}

function cancel(task: Task) {
  if (active === task && !task.remove) void invoke('cancel_media_import', { id: task.id }).catch(() => {})
}

function line(text: string, className = '') {
  const el = document.createElement('div')
  el.className = className
  el.textContent = text
  return el
}

function progressView(container: HTMLElement, task: Task) {
  const meter = document.createElement('progress')
  const status = line('', 'plugin-status')
  const label = line('')
  const count = line('')
  status.append(label, count)
  status.setAttribute('role', 'status')
  const view = line('', 'plugin-meter')
  view.append(status, meter)
  container.replaceChildren(view)
  const update = ({ stage, step, steps, bytes = 0, total = 0 }: Progress) => {
    const verifying = total > 0 && bytes >= total
    label.textContent = verifying ? t('Verifying model…') : nativeMessage(stage) + '…'
    meter.setAttribute('aria-label', label.textContent)
    if (total && !verifying) {
      meter.max = total
      meter.value = bytes
      const size = (n: number) => total < 1e9 ? (n / 1e6).toFixed(1) : (n / 1e9).toFixed(2)
      count.textContent = size(bytes) + ' / ' + size(total) + (total < 1e9 ? ' MB' : ' GB') + ' · ' + Math.floor(bytes / total * 100) + '%'
    } else {
      meter.removeAttribute('value')
      count.textContent = step && steps ? t('Step ') + step + ' / ' + steps : ''
    }
  }
  task.update = update
  update(task.progress)
}

function actionLabel({ version, latest, ready }: Info) {
  return !version ? t('Install') : !ready ? t('Repair') : version !== latest ? t('Update') : t('Reinstall')
}

function componentVersion(current: string | null, target: string, plugin: Info, short = false) {
  const format = (value: string) => short ? value.slice(0, 7) : value
  if (!plugin.version) return format(target)
  if (!current) return t('Unknown')
  const update = plugin.version !== plugin.latest && current !== target
  return format(current) + (update ? ' → ' + format(target) : '')
}

function description(engine: Engine, { version, ready, runtimeMb }: Info, remove: boolean) {
  if (engine === 'hymt') return remove
    ? t('Remove HY-MT and its runtime. Saved translations are kept.')
    : t('Download Tencent HY-MT1.5 and llama.cpp (about 1.5 GB). Translations run offline on Apple silicon.')
  if (engine === 'whisper') return remove
    ? t('Remove the Whisper Small model and engine. Other plugins, videos and existing subtitles will be kept.')
    : t('Download whisper.cpp and the multilingual model packaged by DeepAILab (about 192 MB). Transcription runs offline and your media stays on this device.')
  if (remove) return t('Remove the Qwen3-ASR model and runtime. Videos and existing subtitles will be kept.')
  if (version && ready && runtimeMb) {
    return t('The runtime and engine download is about ') + runtimeMb + t(' MB. Verified models are reused. Missing or damaged models will be downloaded again. Versions switch after verification.')
  }
  return t('Download the engine, isolated runtime and model. The installation uses about 4.5 GB.') +
    (version ? t(' Reusable models will be kept. Versions switch after verification.') : t(' Transcription runs offline and your media stays on this device.'))
}

export function mountPlugins(panel: HTMLElement) {
  const content = line('', 'plugin-content')
  const header = line('', 'plugin-header')
  const check = dialogButton(t('Check for updates'), () => {
    if (active || checking) return
    void checkUpdates(true)
    updateButton()
  })
  const message = line('', 'plugin-note')
  message.setAttribute('role', 'status')
  header.append(panel.querySelector('h2')!)
  panel.append(header, message, content)
  let disposed = false
  let confirming = false
  let request = 0

  function updateButton() {
    check.disabled = !!checking || !!active || confirming
    check.textContent = checking ? t('Checking…') : t('Check for updates')
    if (checking) message.textContent = ''
  }

  refreshPlugins = () => {
    if (confirming || active) return
    void list()
  }

  async function list() {
    const current = ++request
    try {
      const info = await catalog()
      if (disposed || current !== request || confirming) return
      if (info.supported && info.qwen) header.append(check)
      else check.remove()
      updateButton()
      message.className = manualResult ? 'plugin-error' : 'plugin-note'
      message.textContent = manualResult ?? ''
      if (manualResult === '' && info.qwen && info.qwen.canInstall !== false) {
        const { version, latest } = info.qwen
        message.textContent = !version ? t('Qwen3-ASR-1.7B available') : version !== latest ? t('Update available') : t('Latest compatible version installed')
      }
      content.replaceChildren()
      if (info.qwen) {
        content.append(line(t('Video subtitles'), 'plugin-heading'))
        if (info.whisper) renderPlugin('whisper', info.whisper, info.supported)
        renderPlugin('qwen', info.qwen, info.supported)
        content.append(line(info.supported ? t('Transcription runs locally and uses Whisper first when available. Only subtitle text is sent to GPT for bilingual subtitles.') : unsupported, 'plugin-note'))
      } else if (!info.supported) {
        content.append(line(t('Local translation requires Apple silicon.'), 'plugin-note'))
      }
      if (info.hymt && info.supported) {
        content.append(line(t('Search translation'), 'plugin-heading'))
        renderPlugin('hymt', info.hymt, true)
      }
    } catch (err) {
      if (!disposed && current === request) content.replaceChildren(line(String(err), 'plugin-error'), dialogButton(t('Retry'), () => void list()))
    }
  }

  function renderPlugin(engine: Engine, plugin: Info, supported: boolean) {
    const { version, latest, ready } = plugin
    const newer = !!version && version !== latest
    const whisper = engine === 'whisper'
    const translation = engine === 'hymt'
    const row = line('', 'plugin-row')
    const mark = line('', 'plugin-mark')
    mark.append(icon(translation ? 'type' : 'waveform'))
    const name = line(names[engine], 'plugin-name')
    const label = !version ? t('Not installed') : !ready ? t('Needs repair') : version === latest ? t('Installed') : t('Updatable')
    const badge = line(label, ready ? 'plugin-badge plugin-ready' : 'plugin-badge')
    name.append(badge)
    const text = line('', 'plugin-copy')
    text.append(name, line(translation ? t('Choose HY-MT in General to translate search results offline.') : whisper ? t('Lightweight multilingual transcription · Segment timing') : t('Local transcription with word alignment'), 'plugin-note'))
    row.append(mark, text)
    const card = line('', 'plugin-card')
    const details = line('', 'plugin-details')
    if (translation) {
      details.append(
        line(t('Translation model'), 'plugin-note'), line('HY-MT1.5 · 1.8B · Q6_K'),
        line(t('Inference engine'), 'plugin-note'), line('llama.cpp b13548'),
        line(t('Installed size'), 'plugin-note'), line(t('About 1.5 GB')),
      )
    } else if (whisper) {
      details.append(
        line(t('Speech model'), 'plugin-note'), line(t('Whisper Small · Multilingual · Q5_1')),
        line(t('Inference engine'), 'plugin-note'), line('whisper.cpp ' + (version || latest)),
        line(t('Installed size'), 'plugin-note'), line(t('About 198 MB')),
      )
    } else {
      const revision = line(componentVersion(plugin.revision ?? null, plugin.latestRevision, plugin, true))
      revision.title = componentVersion(plugin.revision ?? null, plugin.latestRevision, plugin)
      const mlx = componentVersion(plugin.mlxAudio ?? null, plugin.latestMlxAudio ?? '', plugin)
      details.append(
        line(t('Speech model'), 'plugin-note'), line('Qwen3-ASR-1.7B · 8-bit'),
        line(t('Model revision'), 'plugin-note'), revision,
        line(t('Inference engine'), 'plugin-note'), line('MLX Audio ' + mlx),
        line(t('Installed size'), 'plugin-note'), line(t('About 4.5 GB')),
      )
    }
    const area = line('', 'plugin-action')
    const verb = actionLabel(plugin)
    card.append(row, details)
    if (newer && plugin.notes) {
      const update = line('', 'plugin-release')
      if (ready && plugin.runtimeMb) update.append(line(t('Estimated download when reusing model: ') + plugin.runtimeMb + ' MB'))
      update.append(line(plugin.notes, 'plugin-note'))
      card.append(update)
    }
    if (plugin.canInstall === false) card.append(line(t('The installed plugin is newer than the available version. Reinstallation is unavailable.'), 'plugin-note'))
    card.append(area)
    content.append(card)
    if (!supported) return

    const controls = line('', 'plugin-controls')
    if (version) controls.append(dialogButton(t('Uninstall'), () => confirm(true)))
    if (plugin.canInstall !== false) controls.append(dialogButton(verb, () => confirm(false), !version || version !== latest ? 'primary' : 'secondary'))
    if (active && active.engine !== engine) for (const button of controls.querySelectorAll('button')) button.disabled = true
    row.append(controls)
    if (lastError && engine === errorEngine) area.append(line(lastError, 'plugin-error'))
    if (active?.engine === engine) void observe(active)

    function confirm(remove: boolean) {
      if (active || confirming) return
      disableOtherControls()
      confirming = true
      ++request
      updateButton()
      controls.hidden = true
      const question = line(t('{0} {1}?', remove ? t('Uninstall') : verb, names[engine]), 'plugin-heading')
      const buttons = line('', 'plugin-controls')
      const back = dialogButton(t('Cancel'), () => {
        confirming = false
        controls.hidden = false
        area.replaceChildren()
        updateButton()
        if (!checking) void list()
      })
      const accept = dialogButton(remove ? t('Confirm uninstall') : verb, () => void observe(start(engine, remove, latest)), 'primary')
      if (remove) accept.classList.add('plugin-danger')
      buttons.append(back, accept)
      area.replaceChildren(question, line(description(engine, plugin, remove), 'plugin-note'), buttons)
      back.focus()
    }

    function disableOtherControls() {
      for (const button of content.querySelectorAll<HTMLButtonElement>('.plugin-row button')) {
        if (!controls.contains(button)) button.disabled = true
      }
    }

    async function observe(task: Task) {
      disableOtherControls()
      confirming = false
      updateButton()
      message.textContent = ''
      controls.hidden = true
      badge.textContent = task.remove ? t('Uninstalling…') : t('{0}…', verb)
      badge.className = 'plugin-badge'
      progressView(area, task)
      if (!task.remove) area.append(dialogButton(t('Cancel'), () => cancel(task)))
      await task.done
      if (!disposed) void list()
    }
  }
  void list()
  return () => {
    disposed = true
    refreshPlugins = undefined
    manualResult = undefined
    if (active) active.update = undefined
  }
}

export async function ensurePlugin(engine: Engine, signal: AbortSignal) {
  const info = await catalog()
  signal.throwIfAborted()
  if (!info.supported) throw new Error(engine === 'hymt' ? t('Local translation requires Apple silicon.') : unsupported)
  if (active) throw new Error(t('Wait for the plugin operation in Settings to finish'))
  const plugin = info[engine]
  if (!plugin) throw new Error(t('Restart Onebox to load the new plugin'))
  if (plugin.ready) return true
  if (plugin.canInstall === false) throw new Error(t('Check for plugin updates in Settings first'))
  if (document.querySelector('dialog[open]')) return false
  return new Promise<boolean>(resolve => {
    let task: Task | undefined
    const close = () => {
      if (task) cancel(task)
      else finish(false)
    }
    const { dialog, body, footer } = createDialog({
      className: 'plugin-prompt', title: t('{0} {1}?', actionLabel(plugin), names[engine]),
      onClose: close,
    })
    const finish = (ok: boolean) => {
      signal.removeEventListener('abort', close)
      dialog.close()
      dialog.remove()
      resolve(ok)
    }
    const progress = line('', 'plugin-action')
    const action = dialogButton(t('Install and continue'), async () => {
      action.disabled = true
      task = start(engine, false, plugin.latest)
      progressView(progress, task)
      const installed = await task.done
      task = undefined
      if (signal.aborted || !lastError) {
        finish(!signal.aborted && installed)
      } else {
        progress.replaceChildren(line(lastError, 'plugin-error'))
        action.disabled = false
      }
    }, 'primary')
    body.append(line(description(engine, plugin, false)), progress)
    footer.append(dialogButton(t('Cancel'), close), action)
    dialog.oncancel = event => { event.preventDefault(); close() }
    signal.addEventListener('abort', close, { once: true })
    document.body.append(dialog)
    dialog.showModal()
  })
}
