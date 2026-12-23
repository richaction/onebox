// Installed only in the view that opens one X post the user asked for. The page
// plays video through a blob, so take the file addresses from the post data it
// loads. Keep nothing but the media of that post: no timeline, account or token.
(() => {
  const id = location.origin === 'https://x.com' && location.pathname.match(/^\/\w+(?:\/web)?\/status\/(\d+)/)?.[1]
  if (!id) return
  // The page arrives with the post's data in inline scripts, a second or more
  // before X has started up. Find the media list that names this very post.
  let source = ''
  const listIn = text => {
    for (const { index } of text.matchAll(/"media_entities\w*":\[\{/g)) {
      const start = text.indexOf('[', index)
      let depth = 0
      let quoted = false
      for (let i = start; i < text.length && i < start + 200000; i++) {
        const char = text[i]
        if (quoted) { if (char === '\\') i++; else if (char === '"') quoted = false } else if (char === '"') quoted = true
        else if (char === '[' || char === '{') depth++
        else if ((char === ']' || char === '}') && !--depth) {
          try {
            const media = JSON.parse(text.slice(start, i + 1))
            if (media.some(item => String(item.expanded_url).includes('/status/' + id + '/'))) return media
          } catch { /* Not one complete list. */ }
          break
        }
      }
    }
  }
  const listed = () => {
    // The data is a string within a string. Undo one level at a time, or quotes
    // inside the post's own text would come undone as well.
    let text = source
    for (let level = 0; level < 5; level++) {
      const media = listIn(text)
      if (media || !text.includes('\\"')) return media
      text = text.replace(/\\(["\\/])/g, '$1')
    }
  }
  const scan = () => {
    if (window.__oneboxPost?.post || !source.includes(id)) return
    const media = listed()
    if (!media) return
    observer.disconnect()
    keep(media, document.title.match(/[“"]([^]*?)[”"]?\s*\/ X$/)?.[1] ?? '', location.pathname.split('/')[1])
  }
  const observer = new MutationObserver(records => {
    let grown = false
    for (const record of records) for (const node of record.addedNodes) {
      const script = node.nodeName === 'SCRIPT' ? node : node.parentNode?.nodeName === 'SCRIPT' ? node.parentNode : undefined
      const text = script && !script.src && source.length < 4000000 ? script.textContent : ''
      if (text && !source.endsWith(text)) { source += text; grown = true }
    }
    if (grown) scan()
  })
  observer.observe(document, { childList: true, subtree: true })
  const keep = (items, text, screen_name) => {
    window.__oneboxPost = { post: { id_str: id, user: { screen_name }, text: String(text).trim().slice(0, 1000),
      mediaDetails: items.slice(0, 20).map(item => ({
        type: item.type, media_url_https: item.media_url_https,
        video_info: item.video_info && {
          duration_millis: item.video_info.duration_millis,
          variants: (item.video_info.variants ?? []).map(({ content_type, bitrate, url }) => ({ content_type, bitrate, url })),
        },
      })) } }
  }
  const wanted = url => /\/graphql\/[^/]+\/(?:TweetDetail|TweetResultByRestId)\b/.test(String(url))
  const find = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 40) return
    if (node.rest_id === id && node.legacy) return node
    for (const value of Object.values(node)) {
      const found = find(value, depth + 1)
      if (found) return found
    }
  }
  const inspect = data => {
    const post = find(data)
    if (!post) {
      window.__oneboxPost ??= { missing: true }
      return
    }
    const author = post.core?.user_results?.result
    keep(post.legacy.extended_entities?.media ?? [], post.legacy.full_text ?? '', author?.core?.screen_name ?? author?.legacy?.screen_name)
  }
  const read = text => { try { inspect(JSON.parse(text)) } catch { /* Not a post. */ } }
  const request = window.fetch
  window.fetch = async (...args) => {
    const response = await request(...args)
    if (wanted(response.url)) response.clone().text().then(read, () => {})
    return response
  }
  const open = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (wanted(url)) {
      this.addEventListener('load', () => {
        if (this.responseType === 'json') inspect(this.response)
        else if (!this.responseType || this.responseType === 'text') read(this.responseText)
      })
    }
    return open.call(this, method, url, ...rest)
  }
})()
