import { ai } from '../io/ai'
import { createDialog, dialogButton, icon } from './dialogKit'
import { mountPlugins } from './subtitlePlugins'
import './settings.css'

const sections = [
  { id: 'general', title: '常规', icon: 'general' },
  { id: 'account', title: '账户', icon: 'account' },
  { id: 'plugins', title: '插件', icon: 'plugins' },
] as const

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

function general(panel: HTMLElement) {
  const { row } = setting('外观', '选择 Onebox 的界面主题。')
  const select = document.createElement('select')
  select.setAttribute('aria-label', '外观')
  for (const [value, label] of [['', '跟随系统'], ['light', '浅色'], ['dark', '深色']]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    select.append(option)
  }
  select.value = document.documentElement.dataset.theme ?? ''
  select.onchange = () => {
    if (select.value) document.documentElement.dataset.theme = select.value
    else delete document.documentElement.dataset.theme
    localStorage.setItem('onebox.theme', select.value)
  }
  row.append(select)
  panel.append(row)
}

function account(panel: HTMLElement, openAi?: () => void) {
  const { row, detail } = setting('ChatGPT', '正在读取账户…')
  panel.append(row)
  if (openAi) row.append(dialogButton('打开 AI 侧栏', openAi))
  const note = document.createElement('p')
  note.textContent = '字幕翻译与 AI 侧栏使用同一账户。' + (openAi ? '' : '打开 Markdown 文档后可在 AI 侧栏管理登录。')
  panel.append(note)
  void ai.account().then(user => {
    detail.textContent = user ? [user.email, user.plan].filter(Boolean).join(' · ') : '未登录'
  }).catch(() => { detail.textContent = '无法读取账户，请检查 AI 侧栏的连接。' })
}

export function openSettings(openAi?: () => void) {
  if (document.querySelector('dialog[open]')) return
  return new Promise<void>(resolve => {
    const { dialog, header, body, footer } = createDialog({
      className: 'settings-window', title: '设置', onClose: close,
    })
    const nav = document.createElement('div')
    nav.setAttribute('role', 'tablist')
    nav.setAttribute('aria-label', '设置分类')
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
          case 'general': general(panel); break
          case 'account': account(panel, openAi && (() => { close(); openAi() })); break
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
