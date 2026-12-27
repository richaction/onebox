// Finds who wrote the one X article this view was opened for. Returns nothing but the handle.
(() => {
  if (location.origin !== 'https://x.com') return null
  if (/^\/(login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)) return '{"login":true}'
  // X may lead on to the address with the name in it.
  let author = location.pathname.match(/^\/(?!i\/)(\w{1,15})\/(?:article|status)\/\d+/)?.[1]
  // Otherwise the name stands above the text, before anyone the article mentions.
  if (!author) for (const link of document.querySelectorAll('main a[href^="/"]')) {
    const handle = link.getAttribute('href').match(/^\/(\w{1,15})$/)?.[1]
    if (handle && link.textContent.trim().toLowerCase() === '@' + handle.toLowerCase()) { author = handle; break }
  }
  return author ? JSON.stringify({ author }) : null
})()
