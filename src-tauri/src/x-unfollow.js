// Unfollows the one account this view was opened for, by pressing X's own buttons as the reader
// would. Runs only after the reader picked the account and confirmed. `__oneboxUnfollow` is its handle.
// Anything that does not look as expected ends without pressing: never guess at a button here.
(() => {
  if (location.origin !== 'https://x.com') return null
  if (/^\/(login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)
    || document.querySelector('[data-testid="loginButton"], a[href="/login"], a[href="/i/flow/login"]')) return '{"login":true}'
  const handle = String(window.__oneboxUnfollow ?? '').toLowerCase()
  const state = window.__oneboxUnfollowing ??= { step: 'find', same: 0 }
  if (!handle || location.pathname.replace(/\/$/, '').toLowerCase() !== '/' + handle) return null
  const main = document.querySelector('[data-testid="primaryColumn"]') ?? document.querySelector('main')
  if (!main) return null
  // The profile's own button, not one of a suggested account or in a post.
  const names = new RegExp('@' + handle + '(?!\\w)', 'i')
  const buttons = [...main.querySelectorAll('button[aria-label]')]
    .filter(node => names.test(node.getAttribute('aria-label')) && !node.closest('li, article, [data-testid="UserCell"]'))
  const verb = node => node.getAttribute('aria-label').replace(names, '').trim()
  // Labels are in the reader's language. "Follow @a" says Follow. "Unfollow @a" says Following.
  const kind = node => node.dataset.testid?.endsWith('-unfollow') ? 'followed' : node.dataset.testid?.endsWith('-follow') ? 'open'
    : !verb(node) || !node.innerText.trim() ? undefined : verb(node) === node.innerText.trim() ? 'open' : 'followed'
  const followed = buttons.filter(node => kind(node) === 'followed')
  const open = buttons.filter(node => kind(node) === 'open')
  if (state.step === 'find') {
    if (followed.length === 1 && !open.length) {
      // Let the page settle, so that the button is ready to be pressed.
      if (++state.same < 3) return null
      state.verb = verb(followed[0])
      state.step = 'asked'
      state.same = 0
      followed[0].click()
      return null
    }
    if (open.length === 1 && !followed.length) return ++state.same > 6 ? '{"done":true,"already":true}' : null
    if (followed.length + open.length > 1) return '{"failed":true}'
    // The profile is there without any such button: the account is gone, or it blocked the reader.
    return document.readyState === 'complete' && ++state.same > 40 ? '{"missing":true}' : null
  }
  if (state.step === 'asked') {
    if (open.length && !followed.length) { state.step = 'sent'; state.same = 0; return null }
    const dialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid="confirmationSheetDialog"]')].at(-1)
    const confirm = dialog && (dialog.querySelector('[data-testid="confirmationSheetConfirm"]')
      ?? [...dialog.querySelectorAll('button')].find(node => node.innerText.trim() === state.verb))
    if (confirm) {
      confirm.click()
      state.step = 'sent'
      state.same = 0
    } else if (++state.same > 30) return '{"failed":true}'
    return null
  }
  // X shows the change before the server has accepted it, and takes it back when that fails.
  if (open.length === 1 && !followed.length) return ++state.same >= 10 ? '{"done":true}' : null
  state.same = 0
  state.lost = (state.lost ?? 0) + 1
  return state.lost > 40 ? '{"failed":true}' : null
})()
