// Installed only in the login view, before the first paint. Catch both a new
// document and a single-page transition without waiting for images to load.
(() => {
  const x = location.origin === 'https://x.com'
  if (!x && location.origin !== 'https://www.zhihu.com') return
  // Keep the live code and its refresh control on Zhihu's page. Never copy a
  // QR payload or a form value into the editor. The wide view restores the site.
  const compact = () => {
    if (!document.head || document.getElementById('onebox-zhihu-layout')) return
    const style = document.createElement('style')
    style.id = 'onebox-zhihu-layout'
    style.textContent = `
      @media (max-width: 460px) {
        html:has([data-onebox-qr]), html:has([data-onebox-qr]) body {
          overflow: hidden !important; background: white !important; min-width: 0 !important;
        }
        body:has([data-onebox-qr]) * { visibility: hidden !important; }
        body *:has([data-onebox-qr]) {
          transform: none !important; filter: none !important; contain: none !important;
          overflow: visible !important; clip-path: none !important;
        }
        body [data-onebox-qr], body [data-onebox-qr] * { visibility: visible !important; }
        body [data-onebox-qr] {
          position: fixed !important; inset: 0 !important; margin: auto !important;
          width: min(184px, 78vmin) !important; height: min(184px, 78vmin) !important;
          padding: 0 !important; background: white !important; transform: none !important;
          z-index: 2147483647 !important;
        }
        body [data-onebox-qr] :is(img,canvas,svg) {
          width: 100% !important; height: 100% !important; object-fit: contain !important;
        }
      }`
    document.head.append(style)
  }
  const update = () => {
    const root = document.documentElement
    if (!root) return
    const home = x ? /^\/(home|search)\/?$/.test(location.pathname)
      : /^\/(follow|hot|search|question\/\d+)?\/?$/.test(location.pathname)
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
    if (!x && /^\/(signin|login)\/?$/.test(location.pathname)) {
      compact()
      const code = document.querySelector('.Qrcode-img, img[alt*="二维码"], .Qrcode img, .Qrcode canvas, [class*="QRCode"] canvas, [class*="Qrcode"] img')
      if (code) {
        const box = code.closest('.Qrcode, .QRCode') || code
        if (!box.hasAttribute('data-onebox-qr')) box.setAttribute('data-onebox-qr', '')
      }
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
