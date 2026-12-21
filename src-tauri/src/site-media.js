// Supplied to both readers. The app validates every CDN URL before using it.
(root, x) => {
  const media = []
  const seen = new Set()
  const selector = x
    ? '[data-testid="tweetPhoto"] img, a[href*="/photo/"] img, [data-testid="videoPlayer"], video, a[href*="/video/"]'
    : '.RichContent-inner img, .RichText img, figure img, video, .VideoCard, .ZVideoItem, .VideoAnswerPlayer, .ContentItem-image img'
  for (const el of root.querySelectorAll(selector)) {
    if (x && el.closest('article, [role="article"]') !== root) continue
    if (el.closest('[data-testid="quoteTweet"], .Avatar, .AuthorInfo, .ContentItem-meta, .CommentList')) continue
    const video = el.matches('video') ? el : el.querySelector('video')
    const image = el.matches('img') ? el : el.querySelector('img')
    const group = el.closest('a[href*="/video/"], .VideoCard, .VideoAnswerPlayer, .ZVideoItem') || el.closest('[data-testid="videoPlayer"]')
    const isVideo = !!video || !!group
    const url = image?.getAttribute('data-original') || image?.getAttribute('data-actualsrc') || image?.src
    const key = group || video || url
    if (seen.has(key)) continue
    seen.add(key)
    const caption = el.closest('figure')?.querySelector('figcaption')?.textContent ||
      video?.title || image?.alt || group?.getAttribute('aria-label')
    const title = caption?.trim().slice(0, 120)
    if (isVideo) {
      const index = Number(group?.href?.match(/\/video\/(\d+)/)?.[1]) || media.length + 1
      const stream = [video?.currentSrc, video?.src, video?.querySelector('source')?.src].find(src => src?.startsWith('https://'))
      media.push({ kind: 'video', poster: video?.poster || video?.getAttribute('poster') || url, index, stream, title })
    } else if (url) media.push({ kind: 'image', url, title })
    if (media.length === 20) break
  }
  return media
}
