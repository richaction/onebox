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
    // Zhihu can show a static frame while keeping the GIF in data-actualsrc.
    const actual = image?.getAttribute('data-actualsrc')
    const original = image?.getAttribute('data-original')
    const url = [actual, original, image?.src].find(src => src && /\.gif(?:[?#]|$)/i.test(src)) || original || actual || image?.src
    const isVideo = !!video || !!group || (x && url?.startsWith('https://pbs.twimg.com/tweet_video_thumb/'))
    const animated = el.closest('.GifPlayer, .GifPlayer-wrapper, [data-animated="true"], [data-type="gif"]') ||
      group?.querySelector('[aria-label="GIF"], [data-testid="gifIndicator"]')
    const motion = animated ? { animated: true } : {}
    const key = group || video || url
    if (seen.has(key)) continue
    seen.add(key)
    const caption = el.closest('figure')?.querySelector('figcaption')?.textContent ||
      video?.title || image?.alt || group?.getAttribute('aria-label')
    const title = caption?.trim().slice(0, 120)
    if (isVideo) {
      const index = Number(group?.href?.match(/\/video\/(\d+)/)?.[1]) || media.length + 1
      const stream = [video?.currentSrc, video?.src, video?.querySelector('source')?.src].find(src => src?.startsWith('https://'))
      media.push({ kind: 'video', poster: video?.poster || video?.getAttribute('poster') || url, index, stream, title, ...motion })
    } else if (url) media.push({ kind: 'image', url, title, ...motion })
    if (media.length === 20) break
  }
  return media
}
