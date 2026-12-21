import { zhCN } from './zh-CN'

export const languages = { en: 'English', 'zh-CN': '简体中文' } as const
export type Locale = keyof typeof languages
export type Preference = 'system' | Locale
const key = 'onebox.language'

export function preference(value: unknown): Preference {
  return typeof value === 'string' && Object.hasOwn(languages, value) ? value as Locale : 'system'
}

export function readPreference(): Preference {
  if (typeof window === 'undefined') return 'system'
  try { return preference(window.localStorage.getItem(key)) } catch { return 'system' }
}

export function savePreference(value: Preference) {
  if (value === 'system') localStorage.removeItem(key)
  else localStorage.setItem(key, value)
}

export function resolveLocale(choice: Preference, system = globalThis.navigator?.language): Locale {
  if (choice !== 'system') return choice
  return /^zh(?:[-_]|$)/i.test(system ?? '') ? 'zh-CN' : 'en'
}

// Menus and editor extensions are built once per session.
export const locale = resolveLocale(readPreference())
type Message = keyof typeof zhCN

export function translator(language: Locale) {
  const catalog = language === 'zh-CN' ? zhCN : undefined
  return (message: Message, ...args: unknown[]): string => {
    const text = catalog?.[message] ?? message
    return args.length ? text.replace(/\{(\d+)\}/g, (_, index) => String(args[index])) : text
  }
}

export const t = translator(locale)
