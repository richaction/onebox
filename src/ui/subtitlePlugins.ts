import { Channel, invoke } from '@tauri-apps/api/core'
import { createDialog, dialogButton } from './dialogKit'
import './subtitlePlugins.css'

const engines = {
  qwen: { title: 'Qwen3-ASR', size: '4.5 GB', detail: '中英文识别与逐词对齐' },
}
type Engine = keyof typeof engines
type Catalog = { supported: boolean } & Record<Engine, { version: string | null; latest: string; ready: boolean }>
const catalog = () => invoke<Catalog>('subtitle_plugins')
const unsupported = '本地识别目前仅支持 Apple Silicon。仍可导入 SRT 或 VTT 字幕。'

export async function ensurePlugin(engine: Engine, signal: AbortSignal) {
  const info = await catalog()
  signal.throwIfAborted()
  if (!info.supported) throw new Error(unsupported)
  if (info[engine].ready) return true
  return show(info, engine, signal)
}

export async function openPluginSettings() {
  try {
    await show(await catalog())
  } catch (error) {
    const { dialog } = createDialog({ className: 'plugin-panel', title: '无法读取插件', description: String(error), onClose: () => dialog.close() })
    dialog.onclose = () => dialog.remove()
    document.body.append(dialog)
    dialog.showModal()
  }
}

function line(text: string, className = '') {
  const el = document.createElement('div')
  el.className = className
  el.textContent = text
  return el
}

function show(info: Catalog, requested?: Engine, signal?: AbortSignal) {
  if (document.querySelector('dialog[open]')) return Promise.resolve(false)
  return new Promise<boolean>(resolve => {
    let running: { id: string; remove: boolean } | undefined
    const close = () => {
      if (running) {
        if (!running.remove) void invoke('cancel_media_import', { id: running.id }).catch(() => {})
        return
      }
      finish(false)
    }
    const { dialog, header, body, footer } = createDialog({ className: 'plugin-panel', title: '设置', onClose: close })
    const title = header.querySelector('h2')!
    const cross = header.querySelector('button')!
    const status = line('', 'plugin-status')
    status.setAttribute('role', 'status')
    const finish = (success: boolean) => {
      signal?.removeEventListener('abort', close)
      dialog.close()
      dialog.remove()
      resolve(success)
    }
    dialog.oncancel = event => { event.preventDefault(); close() }
    signal?.addEventListener('abort', close, { once: true })

    function list() {
      title.textContent = '设置'
      body.replaceChildren(line('字幕插件', 'plugin-heading'))
      footer.replaceChildren(line(info.supported ? '模型保存在本机，安装后可离线识别。' : unsupported, 'plugin-note'))
      for (const engine of Object.keys(engines) as Engine[]) {
        const { title, detail, size } = engines[engine]
        const { version, latest, ready } = info[engine]
        const legacy = version === 'legacy'
        const label = !version ? '未安装' : !ready ? '需修复' : legacy ? '已安装 · 旧版' : '已安装 · v' + version
        const row = line('', 'plugin-row')
        const text = line(title, 'plugin-name')
        text.append(line(detail + ' · 约 ' + size, 'plugin-note'), line(label, ready ? 'plugin-ready' : 'plugin-note'))
        row.append(text)
        if (info.supported) {
          if (version) {
            const remove = dialogButton('卸载', () => confirmAction(engine, true))
            remove.classList.add('plugin-remove')
            row.append(remove)
          }
          const action = !version ? '安装' : !ready ? '修复' : version !== latest ? '更新' : '重新安装'
          row.append(dialogButton(action, () => confirmAction(engine, false), version ? 'secondary' : 'primary'))
        }
        body.append(row)
      }
    }

    function confirmAction(engine: Engine, remove: boolean) {
      const { title: name, size } = engines[engine]
      const { version, latest, ready } = info[engine]
      const verb = remove ? '卸载' : !version ? '安装' : !ready ? '修复' : version === latest ? '重新安装' : '更新'
      title.textContent = verb + ' ' + name + '？'
      const message = remove
        ? '将移除此插件的本地模型和运行环境。视频和已生成的字幕都会保留。'
        : '将下载识别引擎、独立运行环境和模型，安装后约占 ' + size + '。' +
          (version ? '相同的模型会复用，验证成功后再切换版本。' : '安装后可离线识别，音视频留在本机。')
      const action = dialogButton(remove ? '确认卸载' : requested ? '安装并继续' : verb, () => void change(), 'primary')
      if (remove) action.classList.add('plugin-danger')
      const dismiss = dialogButton('取消', requested ? close : list)
      status.textContent = ''
      body.replaceChildren(line(message), status)
      footer.replaceChildren(dismiss, action)
      if (dialog.open) dismiss.focus()

      async function change() {
        if (running) return
        const id = 'subtitle:plugin:' + crypto.randomUUID()
        running = { id, remove }
        action.disabled = true
        dismiss.disabled = cross.disabled = remove
        dismiss.onclick = close
        status.textContent = remove ? '正在卸载…' : '准备安装…'
        status.classList.remove('plugin-error')
        const updates = new Channel<string>()
        updates.onmessage = message => { if (running?.id === id) status.textContent = message }
        try {
          await invoke('manage_subtitle_plugin', { engine, remove, id, updates })
          info = await catalog()
          if (requested) finish(info[engine].ready)
          else list()
        } catch (err) {
          if (signal?.aborted || String(err) === '已取消安装') {
            if (requested) finish(false)
            else list()
          } else {
            status.textContent = String(err)
            status.classList.add('plugin-error')
          }
        } finally {
          running = undefined
          action.disabled = dismiss.disabled = cross.disabled = false
          dismiss.onclick = requested ? close : list
        }
      }
    }

    if (requested) confirmAction(requested, false)
    else list()
    document.body.append(dialog)
    dialog.showModal()
  })
}
