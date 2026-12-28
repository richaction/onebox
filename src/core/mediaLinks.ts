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
  const match = /^\/(?:[^/]+|i\/web)\/status\/\d+\/(photo|video)\/(?:[1-9]|1\d|20)\/?$/u.exec(url.pathname)
  if (match) return match[1] === 'photo' ? 'photo' : 'video'
}

/** An X post or photo link worth checking for multiple photos. */
export function xPhotoPost(link: string): boolean {
  try {
    const url = new URL(link)
    return xPostLink(link) && /^\/(?:[^/]+|i\/web)\/status\/\d+(?:\/photo\/(?:[1-9]|1\d|20))?\/?$/u.test(url.pathname)
  } catch { return false }
}

/** The whole post for a `/photo/n` link, so every photo is imported. */
export function wholeXPost(link: string): string | undefined {
  if (!xPhotoPost(link)) return
  const url = new URL(link)
  url.pathname = url.pathname.replace(/\/photo\/(?:[1-9]|1\d|20)\/?$/u, '')
  return url.href
}

/** Whether a link is on x.com or twitter.com; the desktop side checks the exact post form. */
export function xPostLink(link: string): boolean {
  try { return /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/u.test(new URL(link).hostname) } catch { return false }
}

const youTubeHost = /^(?:(?:www|m|music)\.)?youtube\.com$/u

/** A single YouTube video, not a channel or a playlist. */
export function youTubeVideo(link: string): boolean {
  try {
    const url = new URL(link)
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1)
      : !youTubeHost.test(url.hostname) ? '' : url.pathname === '/watch' ? url.searchParams.get('v') ?? ''
        : /^\/(?:shorts|live|embed)\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? ''
    return /^[\w-]{11}$/u.test(id)
  } catch { return false }
}

/** A standalone status opens the article picker. Keep explicit photo/video URLs in their own pickers. */
export function pastedArticleLink(text: string): string | undefined {
  const value = text.trim()
  if (!/^https:\/\/[^\s<>"]+$/iu.test(value) || !xPostLink(value)) return
  const url = new URL(value)
  if (url.username || url.password || url.port || !/^\/(?:\w+|i\/web)\/status\/\d{1,20}\/?$/u.test(url.pathname)) return
  return url.href
}

/** Only explicit photo URLs open the image picker automatically for X. */
export function pastedImageLink(text: string): string | undefined {
  const link = sharedHttpsLink(text)
  if (!link || !/^https:\/\/[^\s<>"]+$/iu.test(text.trim())) return
  const url = new URL(link)
  if (/\.(?:jpe?g|a?png|webp|gif|bmp|ico|avif)$/iu.test(url.pathname) ||
      (url.hostname === 'pbs.twimg.com' && url.pathname.startsWith('/media/')) ||
      explicitXMedia(url) === 'photo') return link
}
