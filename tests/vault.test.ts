import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import type { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { isNote, isSealed, plainName } from '../src/core/sealedNote'
import { desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { vaultLocked } from '../src/io/vault'
import { splitName } from '../src/ui/FileName'
import { changePassword, prepareSeal } from '../src/ui/vaultDialogs'
import { afterUiEvent } from './uiEvents'

const native = vi.hoisted(() => ({ heard: new Map<string, () => void>(), call: vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => null) }))
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: native.call,
}))
vi.mock('@tauri-apps/api/event', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/event')>(), listen: async (name: string, run: () => void) => { native.heard.set(name, run); return () => {} },
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
  onCloseRequested: async () => () => {}, minimize: async () => {}, isFullscreen: async () => true,
}) }))
vi.mock('@tauri-apps/api/webview', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/webview')>(),
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}))

let cleanup = () => {}
afterEach(() => { cleanup(); cleanup = () => {}; vi.restoreAllMocks(); native.call.mockImplementation(async () => null); document.body.replaceChildren() })

it('knows an encrypted note by its name', () => {
  expect(['a.md', 'a.md.age', 'a.png.age', 'a.age'].map(name => [isNote(name), isSealed(name)])).toEqual([[true, false], [true, true], [false, false], [false, false]])
  expect([plainName('账号.v2.md.age'), plainName('a.md'), plainName('a.png.age')]).toEqual(['账号.v2.md', 'a.md', 'a.png.age'])
  expect(splitName('账号.v2.md.age')).toEqual({ stem: '账号.v2', suffix: '.md' })
})

it('encrypts a note from its menu, keeps every AI away from it, and puts it away when locked', async () => {
  const root = '/notes'
  const entry = (name: string) => ({ name, path: root + '/' + name, markdown: true, directory: false })
  const disk = new Map([[root + '/账号.md', '我的账号'], [root + '/other.md', '别的']])
  const list = () => [...disk.keys()].map(path => entry(path.slice(root.length + 1)))
  const state = { exists: false, open: false, password: '' }
  native.call.mockImplementation(async (command, args) => {
    if (command === 'local_backups') return []
    if (command === 'vault_change_password') {
      if (!args!.recovery || args!.secret !== 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF') throw '恢复码不对'
      state.password = String(args!.password)
      return null
    }
    if (command === 'vault_status') return { exists: state.exists, open: state.open, canSeal: state.exists }
    if (command === 'vault_create') { Object.assign(state, { exists: true, open: true, password: args!.password }); return 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }
    if (command === 'vault_unlock') { if (args!.password !== state.password) throw '密码不对'; state.open = true; return null }
    if (command === 'vault_lock') { state.open = false; return null }
    if (command === 'vault_inspect') return { images: 3, shared: 1, videos: 0, existing: false }
    if (command === 'vault_seal') {
      const from = String(args!.path)
      const to = args!.seal ? from + '.age' : from.slice(0, -4)
      disk.set(to, disk.get(from)!)
      disk.delete(from)
      return to
    }
    return null
  })
  vi.spyOn(desktopWorkspace, 'droppedDirectories').mockResolvedValue([])
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockImplementation(async () => ({ root, entries: list() }))
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async () => list())
  vi.spyOn(desktopWorkspace, 'watchDirectories').mockResolvedValue(async () => {})
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async path => {
    if (isSealed(path) && !state.open) throw 'vault-locked'
    return { id: 1, total: 1, readonly: false, version: disk.get(path)!, blocks: [{ type: 'paragraph', content: [{ type: 'text', text: disk.get(path)! }] }] }
  })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopDocuments, 'version').mockImplementation(async path => disk.get(path) ?? null as never)
  const write = vi.spyOn(desktopDocuments, 'write').mockImplementation(async (path, content) => { disk.set(path, content.trim()); return content.trim() })
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  cleanup = () => { dispose(); host.remove() }
  const row = (name: string) => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${root}/${name}"] .workspace-row-button`)!
  const page = () => host.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }
  const shows = (text: string) => vi.waitFor(() => { expect(page().textContent).toBe(text); expect(page().getAttribute('contenteditable')).toBe('true') })
  const menu = (name: string) => {
    afterUiEvent(() => row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    return [...host.querySelectorAll<HTMLButtonElement>('.workspace-context-menu [role="menuitem"]')]
  }
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog.vault-dialog[open]')
  const answer = async (title: string, values: string[], button: string) => {
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(title))
    const fields = [...dialog()!.querySelectorAll('input')]
    values.forEach((value, i) => { fields[i].value = value })
    ;[...dialog()!.querySelectorAll('button')].find(item => item.textContent === button)!.click()
  }

  await vi.waitFor(() => expect(row('账号.md')).toBeTruthy())
  afterUiEvent(() => row('账号.md').click())
  await shows('我的账号')
  expect(host.querySelector('.ai-toggle')).toBeTruthy()
  afterUiEvent(() => menu('账号.md').find(item => item.textContent === '加密…')!.click())
  await answer('设一个密码', ['short', 'short'], '设置密码')
  expect(dialog()!.textContent).toContain('至少 8 个字符')
  await answer('设一个密码', ['correct horse', 'other horse'], '设置密码')
  expect(dialog()!.textContent).toContain('不一样')
  await answer('设一个密码', ['correct horse', 'correct horse'], '设置密码')
  await answer('AAAA-BBBB', [], '我已抄好')
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('加密“账号.md”？'))
  expect(dialog()!.textContent).not.toContain('网盘')
  expect(dialog()!.textContent).toContain('正文和 3 张图片会加密')
  expect(dialog()!.textContent).toContain('1 张图片别的笔记也在用')
  await answer('加密', [], '加密')
  await vi.waitFor(() => expect(disk.has(root + '/账号.md.age')).toBe(true))
  await vi.waitFor(() => expect(row('账号.md.age')).toBeTruthy())
  await shows('我的账号')
  // The name stays as it was.
  expect(row('账号.md.age').querySelector('.workspace-entry-name')!.textContent).toBe('账号.md')
  const icons = () => [...row('账号.md.age').querySelectorAll('[data-file-icon]')].map(icon => icon.getAttribute('data-file-icon'))
  // It keeps the icon of a note. The lock on the right is open while the note can be read.
  expect(icons()).toEqual(['document', 'lock-open'])
  expect(host.querySelector('.ai-toggle, .ai-sidebar, .markdown-export-trigger')).toBeNull()
  expect(menu('账号.md.age').map(item => item.textContent)).toContain('取消加密')
  expect(menu('账号.md.age').some(item => item.textContent!.includes('AI'))).toBe(false)

  // Locked by hand, from the menu or the lock beside the title. An open note is saved and put away.
  expect(menu('other.md').map(item => item.textContent)).not.toContain('立即锁定')
  afterUiEvent(() => page().editor.commands.insertContent('手动 '))
  afterUiEvent(() => menu('账号.md.age').find(item => item.textContent === '立即锁定')!.click())
  await vi.waitFor(() => expect(state.open).toBe(false))
  expect(disk.get(root + '/账号.md.age')).toContain('手动')
  expect(page().textContent).toBe('')
  await vi.waitFor(() => expect(icons()).toEqual(['document', 'lock']))
  // There is nothing more to lock.
  await vi.waitFor(() => expect(menu('账号.md.age').map(item => item.textContent)).not.toContain('立即锁定'))
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.editor-locked button')!.click())
  await answer('解锁加密笔记', ['correct horse'], '解锁')
  await vi.waitFor(() => expect(page().textContent).toContain('手动'))
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.file-lock')!.click())
  await vi.waitFor(() => expect(state.open).toBe(false))
  expect(page().textContent).toBe('')
  await vi.waitFor(() => expect(host.querySelector('.editor-locked button')).toBeTruthy())
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.editor-locked button')!.click())
  await answer('解锁加密笔记', ['correct horse'], '解锁')
  await vi.waitFor(() => expect(page().textContent).toContain('手动'))
  await vi.waitFor(() => expect(page().getAttribute('contenteditable')).toBe('true'))

  // The screen is locked. That saves first. Then nothing of the note is left on the screen.
  afterUiEvent(() => page().editor.commands.insertContent('新增 '))
  afterUiEvent(() => native.heard.get(vaultLocked)!())
  await vi.waitFor(() => expect(host.querySelector('.editor-locked')?.textContent).toContain('“账号.md”已锁定'))
  expect(write.mock.lastCall![0]).toBe(root + '/账号.md.age')
  expect(disk.get(root + '/账号.md.age')).toContain('新增')
  await vi.waitFor(() => expect(state.open).toBe(false))
  expect(page().textContent).toBe('')

  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.editor-locked button')!.click())
  await answer('解锁加密笔记', ['wrong horse'], '解锁')
  await vi.waitFor(() => expect(dialog()!.textContent).toContain('密码不对'))
  // Giving up opens nothing.
  ;[...dialog()!.querySelectorAll('button')].find(item => item.textContent === '取消')!.click()
  await vi.waitFor(() => expect(dialog()).toBeNull())
  expect(page().textContent).toBe('')
  await new Promise(resolve => setTimeout(resolve, 20))
  // Another note is left for the locked one: that only shows that it is locked. The password is asked for by the button.
  afterUiEvent(() => row('other.md').click())
  await shows('别的')
  afterUiEvent(() => page().editor.commands.insertContent('改过 '))
  afterUiEvent(() => row('账号.md.age').click())
  await vi.waitFor(() => expect(host.querySelector('.editor-locked')?.textContent).toContain('“账号.md”已锁定'))
  expect(dialog()).toBeNull()
  expect(disk.get(root + '/other.md')).toContain('改过')
  expect(page().textContent).toBe('')
  expect(row('账号.md.age').getAttribute('aria-current')).toBe('page')
  afterUiEvent(() => row('other.md').click())
  await vi.waitFor(() => expect(page().textContent).toContain('改过'))
  expect(host.querySelector('.editor-locked')).toBeNull()
  // Sealing a second note uses only the verified public key, even when it is the active document.
  const prompts = () => native.call.mock.calls.filter(([cmd]) => cmd === 'vault_unlock' || cmd === 'vault_create').length
  const before = prompts()
  const encryptOther = () => afterUiEvent(() => menu('other.md').find(item => item.textContent === '加密…')!.click())
  encryptOther()
  await answer('加密“other.md”？', [], '取消')
  await vi.waitFor(() => expect(dialog()).toBeNull())
  expect(disk.has(root + '/other.md')).toBe(true)
  encryptOther()
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('所有加密笔记共用一个密码'))
  expect(dialog()!.querySelector('input')).toBeNull()
  await answer('加密“other.md”？', [], '加密')
  await vi.waitFor(() => expect(host.querySelector('.editor-locked')?.textContent).toContain('“other.md”已锁定'))
  expect(disk.get(root + '/other.md.age')).toContain('改过')
  expect(page().textContent).toBe('')
  expect(dialog()).toBeNull()
  expect(state.open).toBe(false)
  expect(prompts()).toBe(before)
  afterUiEvent(() => row('账号.md.age').click())
  await vi.waitFor(() => expect(host.querySelector('.editor-locked button')).toBeTruthy())
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.editor-locked button')!.click())
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('忘记密码？'))
  const oldInput = dialog()!.querySelector('input')!
  oldInput.value = 'discard this'
  dialog()!.querySelector<HTMLButtonElement>('.vault-help button')!.click()
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('修改密码'))
  expect(oldInput.value).toBe('')
  expect(document.querySelector('#settings-data')?.getAttribute('aria-selected')).toBe('true')
  expect([...dialog()!.querySelectorAll('input')].map(input => input.placeholder)).toEqual(['恢复码', '新密码', '再输入一次新密码'])
  expect(document.activeElement).toBe(dialog()!.querySelector('input'))
  await answer('修改密码', ['bad code', 'new horse', 'new horse'], '修改密码')
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('恢复码不对'))
  await answer('修改密码', ['AAAA-BBBB-CCCC-DDDD-EEEE-FFFF', 'new horse', 'new horse'], '修改密码')
  await vi.waitFor(() => expect(document.querySelector('#settings-data-panel')?.textContent).toContain('密码已修改'))
  expect(state.open).toBe(false)
  expect(page().textContent).toBe('')
  document.querySelector<HTMLButtonElement>('.settings-window .ob-dialog-close')!.click()
  afterUiEvent(() => host.querySelector<HTMLButtonElement>('.editor-locked button')!.click())
  await answer('解锁加密笔记', ['new horse'], '解锁')
  await vi.waitFor(() => expect(page().textContent).toContain('新增'))
  afterUiEvent(() => menu('账号.md.age').find(item => item.textContent === '取消加密')!.click())
  await vi.waitFor(() => expect(disk.has(root + '/账号.md')).toBe(true))
  await vi.waitFor(() => expect(host.querySelector('.ai-toggle')).toBeTruthy())
})

it('asks to confirm the existing password only when the key or an encrypted copy needs verification', async () => {
  for (const existing of [true, false]) {
    native.call.mockImplementation(async cmd => cmd === 'vault_status' ? { exists: true, open: false, canSeal: existing } : null)
    const ready = prepareSeal({ images: 0, shared: 0, videos: 0, existing })
    await vi.waitFor(() => expect(document.querySelector('dialog h2')?.textContent).toBe('确认加密密码'))
    expect(document.querySelector('dialog')?.textContent).toContain(existing ? '同名加密文件' : '验证共用钥匙')
    document.querySelector<HTMLButtonElement>('dialog .ob-dialog-close')!.click()
    expect(await ready).toBeUndefined()
  }
})

it('changes the password with the present one, or with the recovery code when that is forgotten', async () => {
  const calls: unknown[] = []
  native.call.mockImplementation(async (command, args) => {
    if (command !== 'vault_change_password') return null
    calls.push(args)
    if (args!.secret === 'wrong') throw '原密码不对'
    return null
  })
  const changed = changePassword()
  const dialog = document.querySelector('dialog')!
  const inputs = [...dialog.querySelectorAll('input')]
  const fill = (...values: string[]) => { values.forEach((value, i) => { inputs[i].value = value }); dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })) }
  const status = () => dialog.querySelector('[role=status]')!.textContent
  expect(inputs.map(input => input.placeholder)).toEqual(['原密码', '新密码', '再输入一次新密码'])
  fill('', 'battery staple', 'battery staple')
  expect(status()).toBe('请把每一项都填上')
  fill('correct horse', 'battery staple', 'battery stapler')
  expect(status()).toBe('两次输入的密码不一样')
  expect(calls).toEqual([])
  fill('wrong', 'battery staple', 'battery staple')
  expect(status()).toBe('正在修改密码…')
  expect(dialog.querySelector('[role=status] .preview-spinner')).toBeTruthy()
  await vi.waitFor(() => expect(status()).toBe('原密码不对'))
  expect(dialog.querySelector('.preview-spinner')).toBeNull()
  dialog.querySelector<HTMLButtonElement>('.vault-other')!.click()
  expect([inputs[0].placeholder, inputs[0].value, inputs[1].value]).toEqual(['恢复码', '', 'battery staple'])
  fill('AAAA-BBBB', 'battery staple', 'battery staple')
  expect(await changed).toBe(true)
  expect(calls).toEqual([{ secret: 'wrong', recovery: false, password: 'battery staple' }, { secret: 'AAAA-BBBB', recovery: true, password: 'battery staple' }])
})
