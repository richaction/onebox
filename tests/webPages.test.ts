import { expect, it, vi } from 'vitest'
import { linksIn, readLinkedPages, type WebPage } from '../src/io/webPages'

it('finds up to three distinct web links in order, without trailing punctuation or fragments', () => {
  expect(linksIn(['看 https://spacecut.art/。还有 [文档](https://nsh.dev/docs#top), 以及 https://nsh.dev/docs',
    '再看 http://example.org/a?b=1). 最后 https://fourth.example/'])).toEqual([
    'https://spacecut.art/', 'https://nsh.dev/docs', 'http://example.org/a?b=1',
  ])
  expect(linksIn(['没有链接', 'ftp://x.example/'])).toEqual([])
})

it('attaches the pages that could be read and leaves out failures', async () => {
  const read = vi.fn(async (href: string): Promise<WebPage> => {
    if (href.includes('blocked')) throw new Error('网页返回 403')
    return { url: href, title: 'SpaceCut', text: '给视频创作者的剪辑工具' }
  })
  const pages = await readLinkedPages(['总结 https://spacecut.art/ 和 https://blocked.example/'], read)
  expect(read).toHaveBeenCalledTimes(2)
  expect(pages).toEqual([{ url: 'https://spacecut.art/', title: 'SpaceCut', text: '给视频创作者的剪辑工具' }])
})

it('never holds a request back for long: a slow page is dropped after ten seconds', async () => {
  vi.useFakeTimers()
  try {
    const pages = readLinkedPages(['https://slow.example/'], () => new Promise<WebPage>(() => {}))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await pages).toEqual([])
  } finally { vi.useRealTimers() }
})

it('reads nothing outside the desktop app', async () => {
  expect(await readLinkedPages(['https://spacecut.art/'])).toEqual([])
})
