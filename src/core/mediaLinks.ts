export const IMAGE_EXTENSIONS = ['png', 'apng', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'svg', 'ico']

export function sharedHttpsLink(text: string): string | undefined {
  const normalized = text.trim().replaceAll('\\:', ':')
  const links = normalized.match(/https?:\/\/[^\s<>"]+/gi)
  if (links?.length !== 1) return
  try {
    const url = new URL(links[0].replace(/[。，！）】]+$/u, ''))
    if (url.protocol !== 'https:') return
    return url.href
  } catch { return }
}

export function explicitXMedia(url: URL): 'video' | 'photo' | undefined {
  if (!/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/u.test(url.hostname)) return
  if (/^\/i\/videos\/tweet\/\d+\/?$/u.test(url.pathname)) return 'video'
  const match = /^\/(?:[^/]+|i\/web)\/status\/\d+\/(photo|video)\/[1-4]\/?$/u.exec(url.pathname)
  if (match) return match[1] === 'photo' ? 'photo' : 'video'
}

/** A bare X status might be shared as text. Only explicit photo URLs auto-import outside the picker. */
export function pastedImageLink(text: string): string | undefined {
  const link = sharedHttpsLink(text)
  if (!link || !/^https:\/\/[^\s<>"]+$/iu.test(text.trim())) return
  const url = new URL(link)
  if (/\.(?:jpe?g|a?png|webp|gif|bmp|ico|avif)$/iu.test(url.pathname) ||
      (url.hostname === 'pbs.twimg.com' && url.pathname.startsWith('/media/')) ||
      explicitXMedia(url) === 'photo') return link
}
