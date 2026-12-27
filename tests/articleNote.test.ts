import { afterEach, expect, it, vi } from 'vitest'
import { articleNote, noteFile, noteMarkdown, noteTitle } from '../src/core/articleNote'
import type { Post } from '../src/core/reader'
import { saveArticle } from '../src/io/articleNotes'
import { readerSource, readerStore } from '../src/io/reader'
import { ChangedOnDisk, desktopAttachments, desktopDocuments, desktopWorkspace } from '../src/io/tauri'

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
  expect(noteFile('Dav1d 1.6.0 Concorde')).toBe('Dav1d 1.6.0 Concorde.md')
  expect(noteFile('a/b: "c"?\n', 2)).toBe('a b c 2.md')
  expect(noteFile('..')).toBe('note.md')
  expect(noteFile('长'.repeat(90))).toBe('长'.repeat(60) + '.md')
  expect(noteTitle(post({ title: '', text: 'https://t.co/x' }), 'Name')).toBe('Name')
})

it('saves the text first and the pictures after, never over an existing note or an edit', async () => {
  vi.spyOn(readerStore, 'html').mockResolvedValue('')
  vi.spyOn(readerSource, 'article').mockResolvedValue({ text: '', html: '<p>The text itself</p><img src="/a.png"><img src="/gone.png">' })
  vi.spyOn(desktopDocuments, 'version').mockImplementation(async path => path.endsWith('Notes 1.6.md') ? 'old' : null)
  const create = vi.spyOn(desktopWorkspace, 'create').mockImplementation(async (_root, folder, name, directory) => {
    if (directory) throw '这里已有同名文件或文件夹'
    return { path: folder + '/' + name } as never
  })
  const save = vi.spyOn(desktopDocuments, 'write').mockResolvedValueOnce('v1').mockResolvedValueOnce('v2')
  vi.spyOn(desktopAttachments, 'downloadImages').mockImplementation(async (_path, url) => {
    if (url.includes('gone')) throw 'no'
    return [{ href: 'assets/a.png', name: 'a.png' }] as never
  })
  const { path, pictures } = await saveArticle(post(), blog as never, '/notes/inbox')
  expect(path).toBe('/notes/inbox/收藏文章/Notes 1.6 2.md')
  expect(create).toHaveBeenLastCalledWith('/notes/inbox', '/notes/inbox/收藏文章', 'Notes 1.6 2.md', false)
  await pictures
  expect(save.mock.calls[0][1]).toContain('![](https://blog.example/a.png)')
  expect(save.mock.calls[1]).toEqual([path, expect.stringContaining('![](assets/a.png)'), 'v1'])
  expect(save.mock.calls[1][1]).toContain('![](https://blog.example/gone.png)')
  // Someone is already writing in it.
  save.mockResolvedValueOnce('v1').mockRejectedValueOnce(new ChangedOnDisk())
  await (await saveArticle(post(), blog as never, '/notes')).pictures
})
