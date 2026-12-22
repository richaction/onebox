// Dedicated X search only. Do not collect home, protected posts, ads or quoted cards.
(() => {
  if (location.origin !== 'https://x.com') return null
  if (location.pathname.startsWith('/i/flow/login') || document.querySelector('[data-testid="loginButton"]'))
    return JSON.stringify({ status: 'login' })
  if (location.pathname !== '/search') return null
  const posts = []
  for (const card of document.querySelectorAll('article, [role="article"]')) {
    if (card.parentElement?.closest('article, [role="article"]')) continue
    if (card.querySelector('[data-testid="icon-lock"], [data-testid="placementTracking"], [aria-label*="Protected"], [aria-label*="受保护"]')) continue
    const links = [...card.querySelectorAll('a[href*="/status/"]')].filter(node =>
      node.origin === location.origin && /^\/\w+\/status\/\d+\/?$/.test(node.pathname) &&
      node.closest('article, [role="article"]') === card && !node.closest('[data-testid="quoteTweet"]'))
    const link = links.find(node => node.querySelector('time')) || links[0]
    const match = link?.origin === location.origin && link.pathname.match(/^\/(\w{1,15})\/status\/(\d+)\/?$/)
    const body = card.querySelector('[data-testid="tweetText"]') || card.querySelector('[lang][dir]')
    if (!match || !body || body.closest('[data-testid="quoteTweet"]')) continue
    const count = selector => {
      const label = card.querySelector(selector)?.getAttribute('aria-label') || ''
      const number = label.match(/^[\d,.]+\s*[KMB万亿]?/i)?.[0].trim().replaceAll(',', '')
      if (!number) return 0
      const unit = { K: 1e3, M: 1e6, B: 1e9, 万: 1e4, 亿: 1e8 }[number.slice(-1).toUpperCase()]
      return Math.round(parseFloat(number) * (unit || 1)) || 0
    }
    const text = (body.innerText || body.textContent).trim()
    posts.push({ id_str: match[2], user: { screen_name: match[1] }, full_text: text.slice(0, 1600),
      truncated: !!card.querySelector('[data-testid="tweet-text-show-more-link"]') || text.endsWith('…'),
      favorite_count: count('[data-testid="like"],[data-testid="unlike"],button[aria-label*="Like" i],button[aria-label*="喜欢"],button[aria-label*="赞"]'),
      retweet_count: count('[data-testid="retweet"],[data-testid="unretweet"],button[aria-label*="repost" i],button[aria-label*="转帖"],button[aria-label*="转发"]'),
      reply_count: count('[data-testid="reply"]') })
  }
  if (posts.length) return JSON.stringify({ posts })
  return document.querySelector('[data-testid="emptyState"], [data-testid="retry"]') ? '{"status":"empty"}' : null
})()
