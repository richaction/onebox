// Read only the target post or answer. Never import the comments, sidebar or forms.
(() => {
  const path = location.pathname
  let body, root, publishedAt
  const paywall = container => container && [...container.querySelectorAll(
    'button, [role="button"], a[href*="/market/"], .RichContent-payButton, .PaidContent'
  )].some(node => /(?:开通|购买|加入|成为|续费)(?:知乎)?(?:盐选)?会员.{0,8}(?:阅读|查看|解锁|继续)|(?:付费|购买|支付).{0,6}(?:阅读全文|查看全文|解锁全文)|(?:会员专享|试读结束).{0,8}(?:开通|购买)/.test(
    (node.innerText || node.textContent || '').replace(/\s+/g, '')
  ))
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
    if (paywall(document.querySelector('.Post-RichTextContainer, .Post-Main, article'))) return JSON.stringify({ status: 'paid' })
    publishedAt = document.querySelector('meta[property="article:published_time"], meta[itemprop="datePublished"]')?.content
    body = document.querySelector('.Post-RichTextContainer .RichText, .Post-RichText, .Post-RichTextContainer')
  } else if (location.origin === 'https://www.zhihu.com') {
    if (/^\/zvideo\/\d+$/.test(path)) {
      const video = document.querySelector('main video, .ZVideo video, .ZVideoItem video')
      if (!video) return null
      const media = mediaFor(video.parentElement, false)
      return media.some(item => item.stream) ? JSON.stringify({ excerpt: '', media }) : null
    }
    const id = path.match(/^\/question\/\d+\/answer\/(\d+)\/?$/)?.[1]
    if (!id) return null
    const answer = [...document.querySelectorAll('.AnswerItem')].find(node => {
      if (node.closest('aside, .Question-sideColumn') || node.parentElement?.closest('.AnswerItem')) return false
      // IDs can exceed JS integer precision. Do not match links quoted within another answer.
      const own = node.getAttribute('data-zop')?.match(/"itemId"\s*:\s*"?(\d+)"?\s*[,}]/)?.[1]
      if (own) return own === id
      const url = node.querySelector('meta[itemprop="url"]')?.content ||
        node.querySelector('.ContentItem-time a[href], a.QuestionItem-time, a[itemprop="url"]')?.href
      if (!url) return false
      try {
        const link = new URL(url, location.origin)
        return link.origin === location.origin && link.pathname.replace(/\/$/, '') === path.replace(/\/$/, '')
      } catch { return false }
    })
    if (paywall(answer)) return JSON.stringify({ status: 'paid' })
    const expand = answer?.querySelector('.RichContent.is-collapsed .ContentItem-expandButton, .RichContent.is-collapsed .RichContent-expandButton')
    if (expand && !expand.hasAttribute('data-onebox-expanded')) {
      expand.setAttribute('data-onebox-expanded', '')
      expand.click()
      return null
    }
    if ((!answer || expand) && document.querySelector('.SignFlow, .SignContainer, .Modal-signFlow')) return JSON.stringify({ status: 'login' })
    if (expand) return null
    publishedAt = answer?.querySelector('meta[itemprop="datePublished"], meta[itemprop="dateCreated"]')?.content
    body = answer?.querySelector('.RichContent-inner .RichText') || answer?.querySelector('.RichContent-inner, .RichText.ztext')
  }
  const text = (body?.innerText || body?.textContent || '').trim()
  if (!body && !root) return null
  const media = mediaFor(root || body, !!root)
  if ((!text && !media.length) || text.length > 250000 || /(?:显示更多|(?:展开)?阅读全文|Show more|Read more)$/i.test(text)) return null
  return JSON.stringify({ excerpt: text, publishedAt, media })
})()
