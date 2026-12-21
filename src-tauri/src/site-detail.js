// Read only the target post or answer. Never import the comments, sidebar or forms.
(() => {
  const path = location.pathname
  let body, root, publishedAt
  if (location.origin === 'https://x.com') {
    const id = path.match(/^\/\w+\/status\/(\d+)$/)?.[1]
    if (!id) return null
    const cards = [...document.querySelectorAll('[role="article"], article')]
    const card = cards.find(node => [...node.querySelectorAll('a[href*="/status/"]')].some(link =>
      link.origin === location.origin && link.pathname.endsWith('/status/' + id)
      && link.closest('[role="article"], article') === node))
    root = card
    publishedAt = card?.querySelector('a[href$="/status/' + id + '"] time[datetime]')?.getAttribute('datetime')
    if (card?.querySelector('[data-testid="tweet-text-show-more-link"]')) return null
    body = card?.querySelector('[data-testid="tweetText"]') || card?.querySelector('[lang][dir]')
  } else if (location.origin === 'https://zhuanlan.zhihu.com' && /^\/p\/\d+$/.test(path)) {
    publishedAt = document.querySelector('meta[property="article:published_time"], meta[itemprop="datePublished"]')?.content
    body = document.querySelector('.Post-RichTextContainer .RichText, .Post-RichText, .Post-RichTextContainer')
  } else if (location.origin === 'https://www.zhihu.com') {
    if (/^\/zvideo\/\d+$/.test(path)) {
      const video = document.querySelector('main video, .ZVideo video, .ZVideoItem video')
      if (!video) return null
      const media = mediaFor(video.parentElement, false)
      return media.some(item => item.stream) ? JSON.stringify({ excerpt: '', media }) : null
    }
    const id = path.match(/^\/question\/\d+\/answer\/(\d+)$/)?.[1]
    if (!id) return null
    const answer = [...document.querySelectorAll('.AnswerItem')].find(node =>
      node.getAttribute('data-zop')?.includes('"itemId":' + id + ',') ||
      [...node.querySelectorAll('meta[itemprop="url"], a[href*="/answer/"]')].some(link =>
        (link.content || link.href || '').split('?')[0].endsWith('/answer/' + id)))
    publishedAt = answer?.querySelector('meta[itemprop="datePublished"], meta[itemprop="dateCreated"]')?.content
    body = answer?.querySelector('.RichContent-inner .RichText, .RichContent-inner')
  }
  const text = (body?.innerText || body?.textContent || '').trim()
  if (!body && !root) return null
  const media = mediaFor(root || body, !!root)
  if ((!text && !media.length) || text.length > 250000 || /(?:显示更多|展开阅读全文|Show more|Read more)$/i.test(text)) return null
  return JSON.stringify({ excerpt: text, publishedAt, media })
})()
