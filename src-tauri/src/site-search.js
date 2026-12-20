// Run only inside the dedicated search view. Return plain text and permalinks,
// never page HTML, input values, authentication data or third-party frames.
(() => {
  const x = location.origin === 'https://x.com'
  if (!x && location.origin !== 'https://www.zhihu.com') return null
  const state = status => JSON.stringify({ status })
  const find = selector => document.querySelector(selector)
  if (/^\/(signin|login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)) {
    // X's Google and Apple buttons open an external OAuth popup. The scoped
    // login view cannot complete those flows. Recheck on each poll as X
    // mounts the provider buttons asynchronously. Leave X's own form intact.
    if (x) {
      for (const button of document.querySelectorAll('button, [role="button"]')) {
        const label = button.getAttribute('aria-label') || button.textContent || ''
        if (/Google|Apple/i.test(label) && !button.querySelector('input')) {
          button.style.setProperty('display', 'none', 'important')
        }
      }
      for (const frame of document.querySelectorAll('iframe[src^="https://accounts.google.com/gsi/"]')) {
        frame.style.setProperty('display', 'none', 'important')
      }
    }
    return state('login')
  }
  if (location.pathname !== '/search') {
    if (x ? find('[data-testid="SideNav_AccountSwitcher_Button"]') : find('.AppHeader-profile, .AppHeader-userInfo .Avatar'))
      return state('connected')
    return null
  }
  const text = node => (node?.textContent ?? '').trim().slice(0, 1600)
  const items = []
  const nodes = document.querySelectorAll(x ? 'article[data-testid="tweet"]' : '.SearchResult-Card .ContentItem, .List-item .ContentItem')
  for (const node of nodes) {
    const link = node.querySelector(x ? 'a[href*="/status/"]:has(time)' : 'h2 a[href], .ContentItem-title a[href]')
    if (!link) continue
    const title = text(node.querySelector(x ? '[data-testid="User-Name"]' : '.ContentItem-title, h2'))
    const excerpt = text(node.querySelector(x ? '[data-testid="tweetText"]' : '.RichText, .RichContent-inner'))
    if (title || excerpt) items.push({ title, excerpt, href: link.href })
    if (items.length >= 20) break
  }
  if (items.length) return JSON.stringify({ status: 'ready', items })
  if (find('[data-testid="loginButton"], input[autocomplete="username"], .SignFlow, .SignContainer, .AppHeader-login, img[alt="二维码"]'))
    return state('login')
  if (find('[data-testid="emptyState"], .EmptyState') && /未搜索到|没有找到|暂无搜索结果|No results|未找到|没有结果/i.test(document.body.innerText))
    return state('empty')
  return null
})()
