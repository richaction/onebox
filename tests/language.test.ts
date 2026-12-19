import { afterEach, expect, it, vi } from 'vitest'
import { preference, resolveLocale, translator } from '../src/i18n'
import { zhCN } from '../src/i18n/zh-CN'

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {},
  invoke: async () => ({ supported: false }),
}))

afterEach(() => {
  localStorage.removeItem('onebox.language')
  document.querySelector<HTMLButtonElement>('.ob-dialog-close')?.click()
  vi.resetModules()
})

it('matches Chinese locales and uses English for all other system languages', () => {
  for (const tag of ['zh', 'zh-CN', 'zh_Hans_CN', 'zh-Hant-TW', 'ZH-HK']) {
    expect(resolveLocale('system', tag)).toBe('zh-CN')
  }
  for (const tag of ['en', 'en-US', 'fr-CA', 'zhx', '']) {
    expect(resolveLocale('system', tag)).toBe('en')
  }
  expect(resolveLocale('en', 'zh-CN')).toBe('en')
  expect(resolveLocale('zh-CN', 'en-US')).toBe('zh-CN')
  for (const invalid of [null, 'toString', 'fr', '']) expect(preference(invalid)).toBe('system')
})

it('keeps the same placeholders and treats user text as literal data', () => {
  const tokens = (text: string) => text.match(/\{\w+\}/g)?.sort() ?? []
  for (const [english, chinese] of Object.entries(zhCN)) {
    expect(english).not.toMatch(/\p{Script=Han}/u)
    expect(chinese).not.toBe('')
    expect(tokens(chinese), english).toEqual(tokens(english))
  }
  const name = '新建文件夹 $& {1}.md'
  expect(translator('en')('Preview {0}', name)).toBe('Preview ' + name)
  expect(translator('zh-CN')('Preview {0}', name)).toBe('预览 ' + name)
})

async function settings() {
  const { openSettings } = await import('../src/ui/settings')
  const done = openSettings()
  const general = document.querySelector<HTMLButtonElement>('#settings-general')!
  general.click()
  const select = document.querySelector<HTMLSelectElement>('#settings-general-panel select')!
  return {
    general, select,
    async change(value: string) {
      select.value = value
      select.dispatchEvent(new Event('change'))
      document.querySelector<HTMLButtonElement>('.ob-dialog-close')!.click()
      await done
      vi.resetModules()
    },
  }
}

it('remembers an explicit choice across launches and allows returning to system language', async () => {
  const initial = await settings()
  expect(initial.general.textContent).toContain('常规')
  expect(initial.select.value).toBe('system')
  await initial.change('en')

  const english = await settings()
  expect(english.general.textContent).toContain('General')
  expect(english.select.getAttribute('aria-label')).toBe('Language')
  expect(english.select.value).toBe('en')
  expect(Array.from(english.select.options, option => option.textContent))
    .toEqual(['Follow system', 'English', '简体中文'])
  const { headingCommands } = await import('../src/core/blockCommands')
  expect(headingCommands[0].label).toBe('Heading 1')
  await english.change('system')

  expect(localStorage.getItem('onebox.language')).toBeNull()
  expect((await import('../src/i18n')).locale).toBe('zh-CN')
  expect((await import('../src/core/blockCommands')).headingCommands[0].label).toBe('一级标题')
})

it('translates known native diagnostics while preserving paths and unknown errors', async () => {
  localStorage.setItem('onebox.language', 'en')
  const { nativeMessage } = await import('../src/i18n/native')
  expect(nativeMessage('已取消安装')).toBe('Installation canceled')
  expect(nativeMessage('无法读取 你好.md：EIO')).toBe('Cannot read 你好.md: EIO')
  expect(nativeMessage('changed on disk')).toBe('changed on disk')
  expect(nativeMessage('未识别的错误')).toBe('未识别的错误')
})
