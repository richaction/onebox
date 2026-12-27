import { afterEach, expect, it, vi } from 'vitest'
import { articleNote, noteName, noteMarkdown, noteTitle } from '../src/core/articleNote'
import type { Post } from '../src/core/reader'
import { inbox, saveArticle } from '../src/io/articleNotes'
import { readerSource, readerStore } from '../src/io/reader'
import { ChangedOnDisk, desktopAttachments, desktopDocuments } from '../src/io/tauri'

const post = (more: Partial<Post> = {}): Post => ({ id: 1, source: 'https://blog.example/feed', key: '1', url: 'https://blog.example/one', title: 'Notes 1.6', text: 'Short', at: Date.UTC(2026, 11, 20, 4), data: {}, read: true, ...more })
const blog = { name: 'Blog' }
const write = (value: Post, html?: string, source: { name: string; handle?: string } = blog) =>
  noteMarkdown(articleNote(value, source, '2026-12-20', '原文', html === undefined ? undefined : { url: 'https://blog.example/one', html }))
afterEach(() => { vi.restoreAllMocks() })

it('keeps the structure of an article, and nothing of the page around it', () => {
  const text = write(post(), `<article><h1>Notes 1.6</h1><h2>First <a href="#first">#</a></h2><p>Some <strong>bold</strong> and <a href="/two" onclick="x()">a link</a>, <a href="javascript:x()">not this</a>.</p>
    <p></p><ul><li>One</li><li>Two</li></ul><pre><code>let a = 1</code></pre><p><img src="data:image/gif;base64,x" data-src="/a.png" alt="Chart" style="x"><img src="https://t.example/p.gif" width="1"></p></article>`)
  expect(text).toBe(`# Notes 1.6

> Blog · 2026-12-20 · [原文](https://blog.example/one)

## First

Some **bold** and [a link](https://blog.example/two), not this.

* One

* Two

\`\`\`
let a = 1
\`\`\`

![Chart](https://blog.example/a.png)`)
})

it('uses the text it has when the page shows less', () => {
  const full = '# Part\nThe whole story. '.padEnd(400, 'x')
  expect(write(post({ text: full }), '<p>Please sign in</p>')).toContain('# Part\n\nThe whole story. xxx')
  const text = write(post({ source: 'x:a', title: '', url: 'https://x.com/a/status/1', text: '第一句话。第二句。\n\n*不是* 斜体', data: { media: [{ image: 'https://pbs.twimg.com/media/a.jpg' }], quote: { handle: 'b', text: '引用' } } }), undefined, { name: 'Name', handle: 'a' })
  expect(text).toBe('# 第一句话。\n\n> Name (@a) · 2026-12-20 · [原文](https://x.com/a/status/1)\n\n第一句话。第二句。\n\n\\*不是\\* 斜体\n\n> @b: 引用\n\n![](https://pbs.twimg.com/media/a.jpg)')
})

it('names files so that every disk takes them', () => {
  expect(noteName('Dav1d 1.6.0 Concorde')).toBe('Dav1d 1.6.0 Concorde')
  expect(noteName('a/b: "c"?\n')).toBe('a b c')
  expect(noteName('..')).toBe('')
  expect(noteName('长'.repeat(90))).toBe('长'.repeat(60))
  expect(noteTitle(post({ title: '', text: 'https://t.co/x' }), 'Name')).toBe('Name')
})

it('keeps the originals behind the proxy of WeChat feeds, and not who wrote it twice', () => {
  const text = write(post(), '<p>某某 2026-12-26 23:11 美国</p><p>The text itself</p><img src="https://wechat2rss.xlab.app/img-proxy/?k=1&u=https%3A%2F%2Fmmbiz.qpic.cn%2Fa%2F0%3Fwx_fmt%3Dpng"><p><a href="https://wechat2rss.xlab.app/link-proxy/?k=1&u=https%3A%2F%2Fmp.weixin.qq.com%2Fs">more</a></p>')
  expect(text).toContain('原文](https://blog.example/one)\n\nThe text itself\n\n![](https://mmbiz.qpic.cn/a/0?wx_fmt=png)\n\n[more](https://mp.weixin.qq.com/s)')
})

it('saves the text first and the pictures after, and never over an edit', async () => {
  vi.spyOn(readerStore, 'html').mockResolvedValue('')
  vi.spyOn(readerStore, 'comments').mockResolvedValue({ total: 1, read: 1, rows: [{ number: 2, name: '某人', at: '', likes: 3, html: '<p>说得<strong>对</strong></p>' }] })
  vi.spyOn(readerSource, 'article').mockResolvedValue({ text: '', html: '<p>The text itself</p><img src="/a.png"><img src="/gone.png">' })
  vi.spyOn(desktopDocuments, 'version').mockResolvedValue('v1')
  const create = vi.spyOn(inbox, 'create').mockImplementation(async (root, date, name) => `${root}/${date}/${name}.md`)
  const save = vi.spyOn(desktopDocuments, 'write').mockResolvedValueOnce('v2')
  vi.spyOn(desktopAttachments, 'downloadImages').mockImplementation(async (_path, url) => {
    if (url.includes('gone')) throw 'no'
    return [{ href: 'assets/a.png', name: 'a.png' }] as never
  })
  const day = new Date().toLocaleDateString('sv')
  const { path, pictures } = await saveArticle(post(), blog as never, '/notes/Inbox', '我的名字')
  expect(path).toBe(`/notes/Inbox/${day}/我的名字.md`)
  expect(create.mock.calls[0][3]).toContain('![](https://blog.example/a.png)')
  expect(create.mock.calls[0][3]).toContain('## 评论\n\n**某人** · 👍 3\n\n> 说得**对**')
  expect(await pictures).toBe(1)
  expect(save.mock.calls[0]).toEqual([path, expect.stringContaining('![](assets/a.png)'), 'v1'])
  expect(save.mock.calls[0][1]).toContain('![](https://blog.example/gone.png)')
  // Someone is already writing in it.
  save.mockRejectedValueOnce(new ChangedOnDisk())
  await expect((await saveArticle(post(), blog as never, '/notes', 'x')).pictures).rejects.toBeInstanceOf(ChangedOnDisk)
  expect([inbox.folder('/a/Inbox'), inbox.folder('/a/Reader')]).toEqual([`Inbox/${day}`, `Reader/Inbox/${day}`])
})
