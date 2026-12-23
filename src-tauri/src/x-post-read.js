// Reads the media of the one X post this view was opened for. X keeps it in the
// page's Relay store. Older pages request it, see x-post-capture.js. Return
// nothing about the account, the replies or the timeline.
(() => {
  const captured = window.__oneboxPost
  const whole = window.__oneboxArticle === true
  if (captured?.post && !whole) return JSON.stringify(captured)
  const [, author, id] = location.pathname.match(/^\/(\w+)\/status\/(\d+)/) ?? []
  if (location.origin !== 'https://x.com') return null
  if (/^\/(login|i\/flow\/login|i\/jf\/onboarding\/web)(\/|$)/.test(location.pathname)
    || document.querySelector('[data-testid="loginButton"], a[href="/login"], a[href="/i/flow/login"]')) return '{"login":true}'
  if (!id) return null
  const settled = document.readyState === 'complete' && performance.now() > 5000
  const usable = value => typeof value?.getStore === 'function' ? value : undefined
  const environment = () => {
    for (const root of document.querySelectorAll('article, main, #react-root')) {
      const key = Object.keys(root).find(name => name.startsWith('__reactFiber'))
      for (let fiber = root[key], depth = 0; fiber && depth < 200; fiber = fiber.return, depth++) {
        const provided = usable(fiber.memoizedProps?.value?.environment)
        if (provided) return provided
        // A Relay hook keeps its environment in the component's own state.
        for (let hook = fiber.memoizedState, n = 0; hook && typeof hook === 'object' && n < 40; hook = hook.next, n++) {
          const own = usable(hook.memoizedState?.environment)
          if (own) return own
        }
      }
    }
  }
  const source = environment()?.getStore().getSource()
  if (!source) return settled && captured?.missing ? '{"missing":true}' : null
  const follow = value => value?.__refs ? value.__refs.map(ref => ref && source.get(ref)).filter(Boolean)
    : value?.__ref ? source.get(value.__ref) : value
  const tweet = source.get(btoa('Tweet:' + id))
  if (!tweet) return settled ? '{"missing":true}' : null
  const field = Object.keys(tweet).find(name => /^media_entities/.test(name) && tweet[name]?.__refs?.length)
  // An empty list is an answer. No list at all means the post is still loading.
  if (!settled && !Object.keys(tweet).some(name => /^media_entities/.test(name))) return null
  const media = (field ? follow(tweet[field]) : []).slice(0, 20).map(item => {
    const info = follow(item.video_info)
    const variants = follow(info?.variants)
    return { type: item.type, media_url_https: item.media_url_https,
      video_info: info && { duration_millis: info.duration_millis, variants: (Array.isArray(variants) ? variants : [])
        .map(({ content_type, bitrate, url }) => ({ content_type, bitrate, url })) } }
  })
  // Articles and long posts, in the shape of X's own API.
  const camel = name => name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())
  const plain = (value, rename, depth = 0) => {
    const item = follow(value)
    if (item === null || typeof item !== 'object' || depth > 24) return item
    if (Array.isArray(item)) return item.map(child => plain(child, rename, depth + 1))
    return Object.fromEntries(Object.entries(item).filter(([name]) => !/^(__|\$)/.test(name))
      .map(([name, child]) => [rename ? camel(name) : name, plain(child, rename, depth + 1)]))
  }
  let result
  if (whole) {
    const story = follow(follow(follow(tweet.article)?.article_results)?.result)
    const note = follow(follow(follow(tweet.note_tweet)?.note_tweet_results)?.result)
    if (tweet.article && !follow(story?.content_state)?.blocks && !settled) return null
    result = { rest_id: id, core: { user_results: { result: { core: { screen_name: author } } } },
      article: story ? { article_results: { result: {
        title: story.title, content_state: plain(story.content_state, true), media_entities: plain(story.media_entities),
        cover_media: plain(follow(story.cover_media_results)?.result), metadata: plain(story.metadata),
      } } } : null,
      note_tweet: note ? { note_tweet_results: { result: { text: note.text } } } : null,
      legacy: { extended_entities: { media } } }
  }
  const text = document.querySelector('article [data-testid="tweetText"], article [lang][dir]')?.innerText ?? ''
  return JSON.stringify({ post: { id_str: id, user: { screen_name: author }, text: text.trim().slice(0, 1000), mediaDetails: media, result } })
})()
