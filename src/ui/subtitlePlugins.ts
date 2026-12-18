import { Channel, invoke } from '@tauri-apps/api/core'
import { createDialog, dialogButton, icon } from './dialogKit'
import './subtitlePlugins.css'

type Engine = 'qwen' | 'whisper'
const names = { qwen: 'Qwen3-ASR', whisper: 'Whisper Small' }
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
type Catalog = { supported: boolean } & Record<Engine, Info>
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
const unsupported = '本地识别目前仅支持 Apple Silicon。仍可导入 SRT 或 VTT 字幕。'
// Reuse an installed engine before offering a new download.
export async function bilingualEngine(): Promise<Engine> {
  const info = await catalog()
  return info.whisper?.ready || (!info.qwen.ready && info.whisper) ? 'whisper' : 'qwen'
}

// The native operation outlives the settings panel. Reopening it attaches to
// the current task, including the last progress event, without restarting it.
let active: Task | undefined
let lastError = ''
let errorEngine: Engine | undefined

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
  if (info.supported && info.qwen.version && localStorage.getItem(checkDay) !== new Date().toDateString()) {
    await checkUpdates(false)
  }
}

function start(engine: Engine, remove: boolean, latest: string) {
  const id = 'subtitle:plugin:' + crypto.randomUUID()
  const updates = new Channel<Progress>()
  const task: Task = {
    id, engine, remove, progress: { stage: remove ? '正在卸载' : '准备安装' },
    done: invoke<void>('manage_subtitle_plugin', { engine, remove, id, updates, targetVersion: remove ? null : latest })
      .then(() => true, err => {
        if (String(err) !== '已取消安装') lastError = String(err)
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
    label.textContent = verifying ? '正在校验模型…' : stage + '…'
    meter.setAttribute('aria-label', label.textContent)
    if (total && !verifying) {
      meter.max = total
      meter.value = bytes
      const size = (n: number) => total < 1e9 ? (n / 1e6).toFixed(1) : (n / 1e9).toFixed(2)
      count.textContent = size(bytes) + ' / ' + size(total) + (total < 1e9 ? ' MB' : ' GB') + ' · ' + Math.floor(bytes / total * 100) + '%'
    } else {
      meter.removeAttribute('value')
      count.textContent = step && steps ? '步骤 ' + step + ' / ' + steps : ''
    }
  }
  task.update = update
  update(task.progress)
}

function actionLabel({ version, latest, ready }: Info) {
  return !version ? '安装' : !ready ? '修复' : version !== latest ? '更新' : '重新安装'
}

function componentVersion(current: string | null, target: string, plugin: Info, short = false) {
  const format = (value: string) => short ? value.slice(0, 7) : value
  if (!plugin.version) return format(target)
  if (!current) return '未知'
  const update = plugin.version !== plugin.latest && current !== target
  return format(current) + (update ? ' → ' + format(target) : '')
}

function description(engine: Engine, { version, ready, runtimeMb }: Info, remove: boolean) {
  if (engine === 'whisper') return remove
    ? '将移除 Whisper Small 模型和识别引擎，保留其他插件、视频和已生成的字幕。'
    : '将下载 DeepAILab 打包的 whisper.cpp 和多语言模型（约 192 MB）。安装后可离线识别，音视频留在本机。'
  if (remove) return '将移除 Qwen3-ASR 的模型和运行环境。视频和已生成的字幕都会保留。'
  if (version && ready && runtimeMb) {
    return '运行环境和引擎预计下载 ' + runtimeMb + ' MB。优先复用已校验的模型，缺失或损坏时会重新下载。验证成功后再切换版本。'
  }
  return '将下载识别引擎、独立运行环境和模型，安装后约占 4.5 GB。' +
    (version ? '可复用的模型会保留，校验成功后再切换版本。' : '安装后可离线识别，音视频留在本机。')
}

export function mountPlugins(panel: HTMLElement) {
  const content = line('', 'plugin-content')
  const header = line('', 'plugin-header')
  const check = dialogButton('检查更新', () => {
    if (active || checking) return
    void checkUpdates(true)
    updateButton()
  })
  const message = line('', 'plugin-note')
  message.setAttribute('role', 'status')
  check.hidden = true
  header.append(panel.querySelector('h2')!, check)
  panel.append(header, message, content)
  let disposed = false
  let confirming = false
  let request = 0

  function updateButton() {
    check.disabled = !!checking || !!active || confirming
    check.textContent = checking ? '正在检查…' : '检查更新'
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
      check.hidden = !info.supported
      updateButton()
      message.className = manualResult ? 'plugin-error' : 'plugin-note'
      message.textContent = manualResult ?? ''
      if (manualResult === '' && info.qwen.canInstall !== false) {
        const { version, latest } = info.qwen
        message.textContent = !version ? '可安装 Qwen3-ASR-1.7B' : version !== latest ? '发现可用更新' : '已是最新兼容版本'
      }
      content.replaceChildren(line('视频字幕', 'plugin-heading'))
      if (info.whisper) renderPlugin('whisper', info.whisper, info.supported)
      renderPlugin('qwen', info.qwen, info.supported)
      content.append(line(info.supported ? '识别在本机完成。生成双语字幕时优先使用已安装的 Whisper，仅将字幕文本发送给 GPT。' : unsupported, 'plugin-note'))
    } catch (err) {
      if (!disposed && current === request) content.replaceChildren(line(String(err), 'plugin-error'), dialogButton('重试', () => void list()))
    }
  }

  function renderPlugin(engine: Engine, plugin: Info, supported: boolean) {
    const { version, latest, ready } = plugin
    const newer = !!version && version !== latest
    const whisper = engine === 'whisper'
    const row = line('', 'plugin-row')
    const mark = line('', 'plugin-mark')
    mark.append(icon('waveform'))
    const name = line(names[engine], 'plugin-name')
    const label = !version ? '未安装' : !ready ? '需修复' : version === latest ? '已安装' : '可更新'
    const badge = line(label, ready ? 'plugin-badge plugin-ready' : 'plugin-badge')
    name.append(badge)
    const text = line('', 'plugin-copy')
    text.append(name, line(whisper ? '轻量多语言识别 · 分段时间轴' : '本地语音识别与逐词对齐', 'plugin-note'))
    row.append(mark, text)
    const card = line('', 'plugin-card')
    const details = line('', 'plugin-details')
    if (whisper) {
      details.append(
        line('识别模型', 'plugin-note'), line('Whisper Small · 多语言 · Q5_1'),
        line('推理引擎', 'plugin-note'), line('whisper.cpp ' + (version || latest)),
        line('安装大小', 'plugin-note'), line('约 198 MB'),
      )
    } else {
      const revision = line(componentVersion(plugin.revision ?? null, plugin.latestRevision, plugin, true))
      revision.title = componentVersion(plugin.revision ?? null, plugin.latestRevision, plugin)
      const mlx = componentVersion(plugin.mlxAudio ?? null, plugin.latestMlxAudio ?? '', plugin)
      details.append(
        line('识别模型', 'plugin-note'), line('Qwen3-ASR-1.7B · 8-bit'),
        line('模型修订', 'plugin-note'), revision,
        line('推理引擎', 'plugin-note'), line('MLX Audio ' + mlx),
        line('安装大小', 'plugin-note'), line('约 4.5 GB'),
      )
    }
    const area = line('', 'plugin-action')
    const verb = actionLabel(plugin)
    card.append(row, details)
    if (newer && plugin.notes) {
      const update = line('', 'plugin-release')
      if (ready && plugin.runtimeMb) update.append(line('复用模型时预计下载 ' + plugin.runtimeMb + ' MB'))
      update.append(line(plugin.notes, 'plugin-note'))
      card.append(update)
    }
    if (plugin.canInstall === false) card.append(line('当前插件比可用版本更新，暂时无法重新安装。', 'plugin-note'))
    card.append(area)
    content.append(card)
    if (!supported) return

    const controls = line('', 'plugin-controls')
    if (version) controls.append(dialogButton('卸载', () => confirm(true)))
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
      const question = line((remove ? '卸载' : verb) + ' ' + names[engine] + '？', 'plugin-heading')
      const buttons = line('', 'plugin-controls')
      const back = dialogButton('取消', () => {
        confirming = false
        controls.hidden = false
        area.replaceChildren()
        updateButton()
        if (!checking) void list()
      })
      const accept = dialogButton(remove ? '确认卸载' : verb, () => void observe(start(engine, remove, latest)), 'primary')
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
      badge.textContent = (task.remove ? '卸载' : verb) + '中'
      badge.className = 'plugin-badge'
      progressView(area, task)
      if (!task.remove) area.append(dialogButton('取消', () => cancel(task)))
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
  if (!info.supported) throw new Error(unsupported)
  if (active) throw new Error('请等待设置中的插件操作完成')
  if (!info[engine]) throw new Error('请重启 Onebox 以加载新插件')
  if (info[engine].ready) return true
  if (info[engine].canInstall === false) throw new Error('请先在设置中检查插件更新')
  if (document.querySelector('dialog[open]')) return false
  return new Promise<boolean>(resolve => {
    let task: Task | undefined
    const close = () => {
      if (task) cancel(task)
      else finish(false)
    }
    const { dialog, body, footer } = createDialog({
      className: 'plugin-prompt', title: actionLabel(info[engine]) + ' ' + names[engine] + '？',
      onClose: close,
    })
    const finish = (ok: boolean) => {
      signal.removeEventListener('abort', close)
      dialog.close()
      dialog.remove()
      resolve(ok)
    }
    const progress = line('', 'plugin-action')
    const action = dialogButton('安装并继续', async () => {
      action.disabled = true
      task = start(engine, false, info[engine].latest)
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
    body.append(line(description(engine, info[engine], false)), progress)
    footer.append(dialogButton('取消', close), action)
    dialog.oncancel = event => { event.preventDefault(); close() }
    signal.addEventListener('abort', close, { once: true })
    document.body.append(dialog)
    dialog.showModal()
  })
}
