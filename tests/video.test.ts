import { describe, expect, it } from 'vitest'
import MarkdownIt from 'markdown-it'
import { markedVideo, sharedVideoLink, videoParagraph } from '../src/core/video'
import { parseMarkdown, serializeMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { relativeReferences } from '../src/core/attachmentLinks'

describe('video attachments', () => {
  it('accepts a shared Douyin work without taking over ordinary clipboard content', () => {
    expect(sharedVideoLink(String.raw`1.20 复制打开抖音，看看【武汉脱口秀 解师傅的作品】 https\://v.douyin.com/PuaX1GYmd2o/ l@p.Dh :9pm`, true)).toBe('https://v.douyin.com/PuaX1GYmd2o/')
    for (const text of ['https://example.org/page', '文字 https://example.org/video.mp4', 'https://example.org/1.mp4 https://example.org/2.mp4']) {
      expect(sharedVideoLink(text, true)).toBeUndefined()
    }
  })
  it.each([null, 'assets/cover.png'])('round trips the local link and cover (%s)', poster => {
    const asset = { name: '武汉 [现场]', href: 'assets/video.mp4', poster }
    const doc = schema.nodeFromJSON({ type: 'doc', content: [videoParagraph(asset)] })
    const markdown = serializeMarkdown(doc)
    const standard = document.createElement('div')
    standard.innerHTML = new MarkdownIt('commonmark').render(markdown)
    const link = standard.querySelector('p > a')!
    expect(link.getAttribute('href')).toBe(asset.href)
    if (poster) expect(link.querySelector('img')?.getAttribute('src')).toBe(poster)
    else expect(link.textContent).toBe(asset.name)
    expect(markdown).not.toContain('onebox-subtitles')
    const restored = parseMarkdown(markdown, schema)
    expect(markedVideo(restored.firstChild!)).toMatchObject({ href: asset.href, name: asset.name, ...(poster && { poster }) })
    expect(relativeReferences(restored).map(ref => ref.href)).toEqual(poster ? [asset.href, poster] : [asset.href])
    expect(markedVideo(parseMarkdown('[普通附件](assets/video.mp4)', schema).firstChild!)).toBeUndefined()
  })
})

it('maps a pending import through edits and keeps completion out of a different document', async () => {
  const { vi } = await import('vitest')
  const { createEditor } = await import('../src/core/editor')
  const { mediaInsertion } = await import('../src/ui/mediaInsertion')
  const { desktopAttachments } = await import('../src/io/tauri')
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '开始\n\n原位', onUpdate() {} })
  const { editor } = handle
  let path = '/vault/原文.md'
  let resolve!: (asset: { href: string; name: string }) => void
  const download = vi.spyOn(desktopAttachments, 'downloadVideo').mockImplementation(() => new Promise(done => { resolve = done }))
  vi.spyOn(desktopAttachments, 'cancelMediaImport').mockResolvedValue(undefined)
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const controller = mediaInsertion('video', editor, () => path, tray)
  const url = 'https://example.org/video.mp4'
  const asset = { href: 'assets/file.mp4', name: '样片' }
  try {
    expect(controller.begin({ from: 5, to: 7 }, url)).toBe(true)
    document.querySelector<HTMLButtonElement>('dialog.video-picker[open] .ob-button-primary')!.click()
    editor.view.dispatch(editor.state.tr.insertText('新', 1))
    resolve(asset)
    await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('onebox-video'))
    expect(editor.state.doc.textContent).toBe('新开始样片')
    handle.loadMarkdown('原文')
    controller.begin({ from: 1, to: 1 }, url)
    document.querySelector<HTMLButtonElement>('dialog.video-picker[open] .ob-button-primary')!.click()
    path = '/vault/另一份.md'
    handle.loadMarkdown('不能写入这里')
    resolve(asset)
    await vi.waitFor(() => expect(tray.textContent).toContain('待插入'))
    expect(editor.state.doc.textContent).toBe('不能写入这里')
    expect(download).toHaveBeenCalledTimes(2)
  } finally {
    controller.destroy()
    handle.destroy()
    vi.restoreAllMocks()
    mount.remove()
    tray.remove()
  }
})

it('auto-imports explicit image links and preserves ordinary X links pasted into prose', async () => {
  const { pastedImageLink } = await import('../src/core/mediaLinks')
  for (const url of ['https://pbs.twimg.com/media/sample?format=png&name=large', 'https://example.org/a.JPG?q=1',
    'https://twitter.com/example/status/42/photo/2']) expect(pastedImageLink(url)).toBe(url)
  for (const text of ['https://x.com/example/status/42', 'a photo https://example.org/a.jpg',
    'https://example.org/a.jpg https://example.org/b.jpg']) expect(pastedImageLink(text)).toBeUndefined()
})

it('accepts X posts in the video picker and recognizes video-specific links on an empty line', () => {
  const post = 'https://x.com/example/status/12345'
  expect(sharedVideoLink(post)).toBe(post)
  expect(sharedVideoLink(post, true)).toBeUndefined()
  expect(sharedVideoLink(post + '/photo/1', true)).toBeUndefined()
  for (const url of [post + '/video/2?s=20', 'https://video.twimg.com/media/example.mp4?tag=1']) {
    expect(sharedVideoLink(url, true)).toBe(url)
  }
})

it('recognizes a single YouTube video pasted on its own', () => {
  for (const url of ['https://youtu.be/WqsgEsKzm00', 'https://youtu.be/WqsgEsKzm00?si=abc', 'https://www.youtube.com/watch?v=WqsgEsKzm00&t=9s',
    'https://m.youtube.com/watch?v=WqsgEsKzm00', 'https://www.youtube.com/shorts/WqsgEsKzm00', 'https://www.youtube.com/live/WqsgEsKzm00?feature=share']) {
    expect(sharedVideoLink(' ' + url + '\n', true)).toBe(url)
  }
  for (const text of ['https://www.youtube.com/@Johnny_vlog', 'https://www.youtube.com/playlist?list=PL1', 'https://www.youtube.com/',
    'https://youtube.com.evil.org/watch?v=WqsgEsKzm00', '看看 https://youtu.be/WqsgEsKzm00']) expect(sharedVideoLink(text, true)).toBeUndefined()
})

it('recognizes standalone X status URLs for articles without taking over text or media links', async () => {
  const { pastedArticleLink } = await import('../src/core/mediaLinks')
  for (const link of ['https://x.com/wfg8888/status/2134605481348092103', 'https://mobile.twitter.com/a/status/42?s=20',
    'https://x.com/i/web/status/42/']) expect(pastedArticleLink('  ' + link + '  ')).toBe(link)
  for (const link of ['https://x.com/a/status/42/video/1', 'https://x.com/a/status/42/photo/1', 'https://x.com/a',
    'http://x.com/a/status/42', 'https://x.com.invalid/a/status/42', 'https://user@x.com/a/status/42',
    'Read https://x.com/a/status/42', 'https://x.com/a/status/42 https://x.com/b/status/43']) {
    expect(pastedArticleLink(link)).toBeUndefined()
  }
})
