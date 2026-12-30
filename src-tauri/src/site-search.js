// Run only inside the dedicated search view. Return plain text, preview references and permalinks,
// never input values, authentication data or third-party frames. Only for a question that is read as a visitor (`whole`),
// the HTML of its description and answers comes along, which web_page.rs reduces to its structure.
(() => {
  const x = location.origin === 'https://x.com'
  if (!x && location.origin !== 'https://www.zhihu.com') return null
  const state = status => JSON.stringify({ status })
  const find = selector => document.querySelector(selector)
  if (/^\/(signin|login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)) {
    return state('login')
  }
  // A home URL alone does not establish sign-in. Never read the home feed.
  if (/^\/(home|follow|hot)?\/?$/.test(location.pathname)) {
    if (find(x
      ? '[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="AppTabBar_Profile_Link"], a[href="/compose/post"], a[href="/notifications"]'
      : '.AppHeader-profile, .AppHeader-userInfo .Avatar')) return state('connected')
    if (find(x
      ? '[data-testid="loginButton"], a[href="/i/flow/login"], input[autocomplete="username"]'
      : '.SignFlow, .SignContainer, .Modal-signFlow, .AppHeader-login, a[href="/signin"]')) return state('login')
    return null
  }
  const text = node => (node?.innerText || node?.textContent || '').trim()
  const items = []
  const question = !x && location.pathname.match(/^\/question\/(\d+)\/?$/)?.[1]
  if (question) {
    const title = text(find('.QuestionHeader-title, h1')) || document.title
    // What the page was made from. It has the description in full, which the page itself folds.
    let known = {}
    if (whole) try { known = JSON.parse(document.getElementById('js-initialData').textContent).initialState.entities } catch { /* Plain text will do. */ }
    const described = known.questions?.[question]?.detail
    const detail = typeof described === 'string' ? { detail: described } : {}
    for (const node of document.querySelectorAll('.AnswerItem')) {
      if (node.closest('aside, .Question-sideColumn') || node.parentElement?.closest('.AnswerItem')) continue
      // The author block comes first and has a url of its own.
      const permalink = node.querySelector('meta[itemprop="url"][content*="/answer/"]')?.content ||
        node.querySelector('.ContentItem-time a[href*="/answer/"], a.QuestionItem-time[href*="/answer/"], a[itemprop="url"][href*="/answer/"]')?.href
      let id
      if (permalink) {
        let link
        try { link = new URL(permalink, location.origin) } catch { continue }
        if (link.origin !== location.origin || !link.pathname.startsWith('/question/' + question + '/answer/')) continue
        id = link.pathname.match(/\/answer\/(\d+)\/?$/)?.[1]
      }
      if (!id) id = node.getAttribute('data-zop')?.match(/"itemId"\s*:\s*"?(\d+)/)?.[1]
      if (!id) continue
      const excerpt = text(node.querySelector('.RichContent-inner .RichText, .RichContent-inner, .RichText'))
      const media = mediaFor(node, false)
      if (!excerpt && !media.length) continue
      const author = text(node.querySelector('.AuthorInfo-name'))
      const votes = Number(node.querySelector('meta[itemprop="upvoteCount"]')?.content) || 0
      const publishedAt = node.querySelector('meta[itemprop="datePublished"], meta[itemprop="dateCreated"]')?.content
      const truncated = excerpt.length > 250000 || !!node.querySelector('.RichContent.is-collapsed, .ContentItem-expandButton')
      const answer = known.answers?.[id]
      const html = whole ? { html: answer?.content || node.querySelector('.RichContent-inner .RichText, .RichText')?.innerHTML, avatar: answer?.author?.avatarUrl } : {}
      items.push({ ...html, title: [title, author].filter(Boolean).join(' · '), publishedAt, media, ...(votes && { metrics: { votes } }),
        href: location.origin + '/question/' + question + '/answer/' + id, excerpt: excerpt.slice(0, 250000), truncated })
      if (items.length >= 120) break
    }
    // A visitor gets the answers the page was made from, and no others by scrolling.
    const given = Object.entries(known.answers ?? {}).filter(([, answer]) => String(answer?.question?.id ?? question) === question)
    const complete = given.length > 0 && 'detail' in detail && given.every(([id]) => items.some(item => item.href.endsWith('/answer/' + id)))
    if (items.length) return JSON.stringify({ status: 'ready', items, paged: true, ...detail, ...(complete && { complete }) })
    if (find('.SignFlow, .SignContainer, .Modal-signFlow')) return state('login')
    if (find('.EmptyState')) return JSON.stringify({ status: 'empty', ...detail })
    return null
  }
  if (location.pathname !== '/search') return null
  const nodes = document.querySelectorAll(x ? 'article, [role="article"]' : '.SearchResult-Card .ContentItem, .List-item .ContentItem')
  for (const node of nodes) {
    // Zhihu keeps earlier pages mounted. Skip cards far above this viewport.
    if (!x && node.getBoundingClientRect().bottom < -window.innerHeight) continue
    if (x) {
      // X also renders role=article cards without test IDs or a time element.
      // Only use the card's own permalink, never one from a quoted post.
      if (node.parentElement?.closest('article, [role="article"]')) continue
      const links = [...node.querySelectorAll('a[href*="/status/"]')].filter(a =>
        a.closest('article, [role="article"]') === node && a.origin === location.origin && /^\/\w+\/status\/\d+\/?$/.test(a.pathname))
      const link = links.find(a => a.querySelector('time')) || links[0]
      if (!link) continue
      const handle = link.pathname.split('/')[1]
      const publishedAt = link.querySelector('time')?.getAttribute('datetime')
      const author = node.querySelector('[data-testid="User-Name"]')
      const name = text(author?.querySelector('a [dir="auto"]') || author || node.querySelector('a [dir="auto"]:not([lang])'))
      const title = name.includes('@') ? name : [name, '@' + handle].filter(Boolean).join(' ')
      const body = node.querySelector('[data-testid="tweetText"]') || node.querySelector('[lang][dir]')
      const excerpt = text(body)
      const media = mediaFor(node, true)
      const missingMedia = !media.length && [...node.querySelectorAll('[data-testid="tweetPhoto"],[data-testid="videoComponent"],a[href*="/photo/"],a[href*="/video/"]')]
        .some(el => el.closest('article, [role="article"]') === node && !el.closest('[data-testid="quoteTweet"]'))
      const truncated = excerpt.length > 250000 || /(?:…|\.\.\.)$/.test(excerpt) || !!node.querySelector('[data-testid="tweet-text-show-more-link"]') ||
        [...node.querySelectorAll('button, [role="button"]')].some(el => /^(?:显示更多|Show more)$/i.test(text(el)))
      if (name || excerpt || media.length || missingMedia) items.push({ title, publishedAt, media, missingMedia, excerpt: excerpt.slice(0, 250000), truncated, href: link.origin + link.pathname.replace(/\/$/, '') })
    } else {
      const link = node.querySelector('h2 a[href], .ContentItem-title a[href]')
      if (!link) continue
      const title = text(node.querySelector('.ContentItem-title, h2'))
      const publishedAt = node.querySelector('meta[itemprop="datePublished"], meta[itemprop="dateCreated"]')?.content ||
        node.querySelector('time[datetime]')?.getAttribute('datetime')
      const excerpt = text(node.querySelector('.RichText, .RichContent-inner'))
      const media = mediaFor(node, false)
      if (/^\/zvideo\/\d+$/.test(link.pathname) && !media.some(item => item.kind === 'video')) {
        media.push({ kind: 'video', index: 1, poster: node.querySelector('img')?.src })
      }
      const truncated = /\/answer\/|\/p\//.test(link.pathname)
      if (title || excerpt || media.length) items.push({ title, publishedAt, media, excerpt: excerpt.slice(0, 250000), truncated: truncated || excerpt.length > 250000, href: link.href })
    }
    if (items.length >= 120) break
  }
  if (items.length) return JSON.stringify({ status: 'ready', items, paged: true })
  if (find('[data-testid="loginButton"], input[autocomplete="username"], .SignFlow, .SignContainer, .AppHeader-login, img[alt="二维码"]'))
    return state('login')
  if (find('[data-testid="error-detail"], [data-testid="retry"]')) return state('error')
  if (find('[data-testid="emptyState"], .EmptyState') && /未搜索到|没有找到|暂无搜索结果|No results|未找到|没有结果/i.test(document.body.innerText))
    return state('empty')
  return null
})()
