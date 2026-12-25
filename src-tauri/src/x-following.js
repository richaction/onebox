// Reads the accounts the signed-in reader follows, in a view opened only for that. X has no public
// list of them. Long lists keep only some rows in the page, so collect them while scrolling down.
// Changes nothing on the account, and takes nothing but the rows of the reader's own Following page.
// X has replaced its web app, and labels are in the reader's language: rely on addresses and roles.
(() => {
  if (location.origin !== 'https://x.com') return null
  if (/^\/(login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)
    || document.querySelector('[data-testid="loginButton"], a[href="/login"], a[href="/i/flow/login"]')) return '{"login":true}'
  const plain = /^\/(\w{1,15})$/
  const sections = new Set(['home', 'explore', 'notifications', 'messages', 'jobs', 'communities', 'premium', 'settings', 'search', 'bookmarks', 'lists', 'articles', 'tos', 'privacy'])
  const handleOf = link => { const name = link?.getAttribute('href')?.match(plain)?.[1]; return name && !sections.has(name.toLowerCase()) ? name : undefined }
  const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')
    ?? [...document.querySelectorAll('nav a[href]')].find(handleOf)
  const me = handleOf(profile)
  if (!me) return null
  const state = window.__oneboxFollowing ??= { rows: {}, idle: 0, waits: 0 }
  const path = location.pathname.replace(/\/$/, '').toLowerCase()
  const own = '/' + me.toLowerCase()
  if (path !== own + '/following') {
    if (path !== own) profile.click()
    else {
      const link = [...document.querySelectorAll('a[href]')].find(a => a.getAttribute('href').toLowerCase() === own + '/following')
      if (link) {
        // The profile tells how many there are, which shows whether the list was read to its end.
        // A rounded number such as 1.2K cannot.
        const count = link.textContent.match(/\d[\d.,\s]*(?![\d.,\s]*[KM万千億亿])/)?.[0].replace(/\D/g, '')
        if (count && !/[KM万千億亿]/.test(link.textContent.slice(0, 12))) state.total = Number(count)
        if (count || ++state.waits > 20) link.click()
      }
    }
    return '{"count":0}'
  }
  const main = document.querySelector('[data-testid="primaryColumn"]') ?? document.querySelector('main') ?? document
  const known = () => Object.keys(state.rows).length
  const before = known()
  const cells = [...main.querySelectorAll('[data-testid="UserCell"], li')]
    .filter(cell => [...cell.querySelectorAll('button[aria-label]')].some(button => /@\w/.test(button.getAttribute('aria-label'))))
  for (const cell of cells) {
    const label = [...cell.querySelectorAll('button[aria-label]')].map(button => button.getAttribute('aria-label').match(/@(\w{1,15})/)?.[1]).find(Boolean)
    if (state.rows[label.toLowerCase()]) continue
    const links = [...cell.querySelectorAll('a[href]')].filter(a => handleOf(a)?.toLowerCase() === label.toLowerCase())
    const name = links.map(a => a.innerText.trim()).find(text => text && !text.startsWith('@')) ?? ''
    // The biography is the longest text outside the names and buttons.
    const about = [...cell.querySelectorAll('[dir], p')].filter(node => !node.closest('a, button, [role="button"]')).map(node => node.innerText.trim())
      .filter(text => text && !text.startsWith('@') && text !== name).sort((a, b) => b.length - a.length)[0] ?? ''
    state.rows[label.toLowerCase()] = { handle: label, name: name.split('\n')[0].slice(0, 60), description: about.replace(/\s+/g, ' ').slice(0, 200) }
  }
  const count = known()
  state.idle = count > before ? 0 : state.idle + 1
  // Following nobody shows an empty page. Otherwise wait until nothing new arrives any more.
  if (state.idle >= (count && state.total && count >= state.total ? 2 : 20)) {
    return JSON.stringify({ done: true, me, count, total: state.total, accounts: Object.values(state.rows) })
  }
  cells.at(-1)?.scrollIntoView({ block: 'start' })
  // Resting at the end does not always load more. Come back to it.
  if (state.idle % 4 === 3) {
    const page = document.scrollingElement
    page.scrollTop = Math.max(0, page.scrollTop - 700)
    setTimeout(() => { page.scrollTop = page.scrollHeight }, 200)
  }
  return JSON.stringify({ count, total: state.total })
})()
