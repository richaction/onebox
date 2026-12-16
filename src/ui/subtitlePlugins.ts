import { Channel, invoke } from '@tauri-apps/api/core'
import { createDialog, dialogButton, icon } from './dialogKit'
import './subtitlePlugins.css'

type Engine = 'qwen'
type Info = { version: string | null; latest: string; ready: boolean }
type Catalog = { supported: boolean } & Record<Engine, Info>
type Progress = { stage: string; step?: number; steps?: number; bytes?: number; total?: number }
type Task = {
  id: string
  remove: boolean
  progress: Progress
  done: Promise<boolean>
  update?: (progress: Progress) => void
}
const catalog = () => invoke<Catalog>('subtitle_plugins')
const unsupported = '本地识别目前仅支持 Apple Silicon。仍可导入 SRT 或 VTT 字幕。'
const size = '4.5 GB'

// The native operation outlives the settings panel. Reopening it attaches to
// the current task, including the last progress event, without restarting it.
let active: Task | undefined
let lastError = ''

function start(engine: Engine, remove: boolean) {
  const id = 'subtitle:plugin:' + crypto.randomUUID()
  const updates = new Channel<Progress>()
  const task: Task = {
    id, remove, progress: { stage: remove ? '正在卸载' : '准备安装' },
    done: invoke<void>('manage_subtitle_plugin', { engine, remove, id, updates })
      .then(() => true, err => {
        if (String(err) !== '已取消安装') lastError = String(err)
        return false
      })
      .finally(() => { active = undefined }),
  }
  lastError = ''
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
      const gb = (n: number) => (n / 1e9).toFixed(2)
      count.textContent = gb(bytes) + ' / ' + gb(total) + ' GB · ' + Math.floor(bytes / total * 100) + '%'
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

function description(version: string | null, remove: boolean) {
  if (remove) return '将移除 Qwen3-ASR 的模型和运行环境。视频和已生成的字幕都会保留。'
  return '将下载识别引擎、独立运行环境和模型，安装后约占 ' + size + '。' +
    (version ? '可复用的模型会保留，校验成功后再切换版本。' : '安装后可离线识别，音视频留在本机。')
}

export function mountPlugins(panel: HTMLElement) {
  const content = line('', 'plugin-content')
  panel.append(content)
  let disposed = false

  async function list() {
    try {
      const info = await catalog()
      if (disposed) return
      const plugin = info.qwen
      const { version, latest, ready } = plugin
      const row = line('', 'plugin-row')
      const mark = line('', 'plugin-mark')
      mark.append(icon('waveform'))
      const name = line('Qwen3-ASR', 'plugin-name')
      const label = !version ? '未安装' : !ready ? '需修复' : version === latest ? '已安装' : '可更新'
      const badge = line(label, ready ? 'plugin-badge plugin-ready' : 'plugin-badge')
      name.append(badge)
      const text = line('', 'plugin-copy')
      text.append(name, line('本地语音识别与逐词对齐', 'plugin-note'))
      row.append(mark, text)
      const card = line('', 'plugin-card')
      const details = line('', 'plugin-details')
      const release = version === 'legacy' ? '旧版' : 'v' + (version || latest)
      details.append(line('版本', 'plugin-note'), line(release), line('安装大小', 'plugin-note'), line('约 ' + size))
      const area = line('', 'plugin-action')
      const verb = actionLabel(plugin)
      card.append(row, details, area)
      content.replaceChildren(line('视频字幕', 'plugin-heading'), card,
        line(info.supported ? '识别在本机完成。生成双语字幕时，仅将字幕文本发送给 GPT。' : unsupported, 'plugin-note'))
      if (!info.supported) return

      const controls = line('', 'plugin-controls')
      if (version) controls.append(dialogButton('卸载', () => confirm(true)))
      controls.append(dialogButton(verb, () => confirm(false), !version || version !== latest ? 'primary' : 'secondary'))
      row.append(controls)
      if (lastError) area.append(line(lastError, 'plugin-error'))
      if (active) void observe(active)

      function confirm(remove: boolean) {
        controls.hidden = true
        const question = line((remove ? '卸载' : verb) + ' Qwen3-ASR？', 'plugin-heading')
        const buttons = line('', 'plugin-controls')
        const back = dialogButton('取消', () => { controls.hidden = false; area.replaceChildren() })
        const accept = dialogButton(remove ? '确认卸载' : verb, () => void observe(start('qwen', remove)), 'primary')
        if (remove) accept.classList.add('plugin-danger')
        buttons.append(back, accept)
        area.replaceChildren(question, line(description(version, remove), 'plugin-note'), buttons)
        back.focus()
      }

      async function observe(task: Task) {
        controls.hidden = true
        badge.textContent = (task.remove ? '卸载' : verb) + '中'
        badge.className = 'plugin-badge'
        progressView(area, task)
        if (!task.remove) area.append(dialogButton('取消', () => cancel(task)))
        await task.done
        if (!disposed) void list()
      }
    } catch (err) {
      if (!disposed) content.replaceChildren(line(String(err), 'plugin-error'), dialogButton('重试', () => void list()))
    }
  }
  void list()
  return () => {
    disposed = true
    if (active) active.update = undefined
  }
}

export async function ensurePlugin(engine: Engine, signal: AbortSignal) {
  const info = await catalog()
  signal.throwIfAborted()
  if (!info.supported) throw new Error(unsupported)
  if (active) throw new Error('请等待设置中的插件操作完成')
  if (info[engine].ready) return true
  if (document.querySelector('dialog[open]')) return false
  return new Promise<boolean>(resolve => {
    let task: Task | undefined
    const close = () => {
      if (task) cancel(task)
      else finish(false)
    }
    const { dialog, body, footer } = createDialog({
      className: 'plugin-prompt', title: actionLabel(info[engine]) + ' Qwen3-ASR？',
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
      task = start(engine, false)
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
    body.append(line(description(info[engine].version, false)), progress)
    footer.append(dialogButton('取消', close), action)
    dialog.oncancel = event => { event.preventDefault(); close() }
    signal.addEventListener('abort', close, { once: true })
    document.body.append(dialog)
    dialog.showModal()
  })
}
