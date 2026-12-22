// Advance less than a viewport to keep overlapping results for deduplication.
(() => {
  const question = location.origin === 'https://www.zhihu.com' && /^\/question\/\d+\/?$/.test(location.pathname)
  const selector = question ? '.AnswerItem' : location.origin === 'https://x.com' ? 'article, [role="article"]'
    : location.origin === 'https://www.zhihu.com' ? '.SearchResult-Card .ContentItem, .List-item .ContentItem' : null
  if (!selector || (!question && location.pathname !== '/search')) return null
  const nodes = document.querySelectorAll(selector)
  let pane = nodes[nodes.length - 1]?.parentElement
  while (pane && !(pane.scrollHeight > pane.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(pane).overflowY))) {
    pane = pane.parentElement
  }
  pane ||= document.scrollingElement
  if (!pane) return null
  const before = pane.scrollTop
  pane.scrollTop += Math.max(200, pane.clientHeight * 0.85)
  const moved = pane.scrollTop > before
  // Zhihu loads more answers when the end comes into view, not while resting there.
  if (question && !moved) {
    pane.scrollTop = Math.max(0, before - 600)
    setTimeout(() => { pane.scrollTop = pane.scrollHeight }, 250)
  }
  return JSON.stringify({ moved })
})()
