// Installed only in the login view, before the first paint. Catch both a new
// document and a single-page transition without waiting for images to load.
(() => {
  const x = location.origin === 'https://x.com'
  if (!x && location.origin !== 'https://www.zhihu.com') return
  const update = () => {
    const root = document.documentElement
    if (!root) return
    const home = x ? /^\/(home|search)\/?$/.test(location.pathname)
      : /^\/(follow|hot|search)?\/?$/.test(location.pathname)
    const signedIn = document.querySelector(x
      ? '[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="SideNav_NewTweet_Button"], [data-testid="AppTabBar_Profile_Link"], a[href="/compose/post"], a[href="/notifications"]'
      : '.AppHeader-profile, .AppHeader-userInfo .Avatar')
    if (home || signedIn) {
      // Resume the original search to verify the session. Never show the feed.
      root.style.setProperty('display', 'none', 'important')
      root.setAttribute('data-onebox-resume', '')
      observer.disconnect()
      return
    }
    // Keep X's own form and verification steps, including delayed renders.
    if (x && /^\/(login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)) {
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
  }
  const observer = new MutationObserver(update)
  observer.observe(document, { childList: true, subtree: true })
  update()
})()
