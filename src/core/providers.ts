// Capabilities are independent: a platform may expose search without a news board.
// Keys are persisted in SQLite and preferences. Never use a localized label as an ID.
export function postLink(text: string) {
  if (!URL.canParse(text)) return
  const url = new URL(text)
  if (!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.origin) || url.username || url.password) return
  const match = /^\/(?:\w+|i\/web)\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname)
  if (match) return 'https://x.com/i/status/' + match[1]
}

type SearchProvider = {
  loginHost: string
  result: (url: URL) => boolean
  canonical: (link: string) => string | undefined
  media: (url: URL, video: boolean) => boolean
  quote: RegExp
}

const status = /^https:\/\/x\.com\/(?:\w+|i\/web)\/status\/(\d+)\/?$/
export const searchProviders = {
  x: {
    loginHost: 'x.com',
    result: url => url.origin === 'https://x.com' && /^\/\w+\/status\/\d+$/.test(url.pathname),
    canonical: postLink,
    media: (url, video) => video ? url.hostname === 'video.twimg.com'
      : url.hostname === 'pbs.twimg.com' && /^\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|card_img)\//.test(url.pathname),
    quote: status,
  },
  zhihu: {
    loginHost: 'www.zhihu.com',
    result: url => (url.origin === 'https://www.zhihu.com' && /^\/(?:question\/\d+(?:\/answer\/\d+)?|zvideo\/\d+)$/.test(url.pathname))
      || (url.origin === 'https://zhuanlan.zhihu.com' && /^\/p\/\d+$/.test(url.pathname)),
    canonical: link => link,
    media: (url, video) => url.hostname.endsWith('.zhimg.com') || (video && url.hostname.endsWith('.zhihu.com')),
    quote: /^https:\/\/(?:www\.zhihu\.com\/question\/\d+\/answer|zhuanlan\.zhihu\.com\/p)\/\d+\/?$/,
  },
} satisfies Record<string, SearchProvider>

export type Site = keyof typeof searchProviders
export const SITES = Object.keys(searchProviders) as readonly Site[]

// Extract opaque, platform-scoped IDs from allowlisted permalinks only.
// Never convert large numeric IDs to JS numbers.
// X only appears in briefs saved before it became a search-only source.
export const newsProviders = {
  x: (link: string) => status.exec(link)?.[1],
  zhihu: (link: string) => /^https:\/\/www\.zhihu\.com\/question\/(\d+)\/?(?:[?#].*)?$/.exec(link)?.[1],
  // A trending search has no permalink of its own. Its query is the identity.
  zhihu_search: (link: string) => /^https:\/\/www\.zhihu\.com\/search\?type=content&q=[^&#]+$/.test(link)
    ? new URL(link).searchParams.get('q')?.trim() || undefined : undefined,
}
export type Feed = keyof typeof newsProviders
export const feeds = ['zhihu', 'zhihu_search'] as const satisfies readonly Feed[]
export type Board = typeof feeds[number]
export const isBoard = (feed: Feed): feed is Board => feed !== 'x'
export const knownFeed = (feed: string): feed is Feed => Object.hasOwn(newsProviders, feed)
