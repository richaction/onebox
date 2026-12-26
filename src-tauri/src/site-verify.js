// Installed only in the window for Zhihu's human check, on every page it goes through. The window
// opens a question. A flagged visitor is sent on from there to the check, and back once it is done.
(() => {
  if (location.origin !== 'https://www.zhihu.com') return
  const key = 'onebox-human-check'
  const checking = () => location.pathname.startsWith('/account/unhuman')
  const passed = () => {
    if (checking() || /^\/(signin|login)\/?$/.test(location.pathname)) return false
    // The address alone proves nothing: it is also there just before the visitor is sent to the check.
    if (document.querySelector('.AnswerItem')) return true
    return sessionStorage.getItem(key) === 'seen' && document.readyState === 'complete'
      && !!document.querySelector('.QuestionHeader-title, .AppHeader-profile, .AppHeader-userInfo .Avatar')
  }
  let since = 0
  const timer = setInterval(() => {
    if (checking()) sessionStorage.setItem(key, 'seen')
    if (!passed()) { since = 0; return }
    since ||= Date.now()
    // Stay a moment, in case the page is about to be replaced by the check after all.
    if (Date.now() - since < 1500) return
    clearInterval(timer)
    sessionStorage.removeItem(key)
    document.documentElement.setAttribute('data-onebox-resume', '')
  }, 250)
})()
