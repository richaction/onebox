import { expect, it } from 'vitest'
import { fromOpml, toOpml } from '../src/core/opml'
import { sourcesOf, type SourceRow } from '../src/core/reader'

const row = (id: string, url: string, more: Partial<SourceRow> = {}): SourceRow => ({ id, url, added: 1, checked: 1, failed: 0, visits: 0, keep: false, total: 0, unread: 0, ...more })

it('takes a list to another computer in its order and with its names', () => {
  const text = toOpml(sourcesOf([row('x:dotey', 'https://x.com/dotey', { title: '宝玉', position: 1 }),
    row('rsshub://cls/depth/1000', 'rsshub://cls/depth/1000', { title: '财联社 - 头条', alias: '财联社 <"&">', site: 'https://www.cls.cn/a?b=1&c=2', position: 0 })], 1), new Date(0))
  expect(fromOpml(text)).toEqual([{ url: 'rsshub://cls/depth/1000', title: '财联社 <"&">', site: 'https://www.cls.cn/a?b=1&c=2' }, { url: 'https://x.com/dotey', title: '宝玉' }])
})

it('reads the lists of other readers, and nothing that is no address', () => {
  expect(fromOpml(`<opml version="1.0"><body><outline text="News"><outline text="A" xmlUrl="https://a.example/feed" htmlUrl="javascript:x"/>
    <outline text="Again" xmlUrl="https://A.example/feed"/><outline text="H" xmlUrl="https://rsshub.app/36kr/hot-list/24"/><outline text="Bad" xmlUrl="file:///etc/passwd"/></outline></body></opml>`))
    .toEqual([{ url: 'https://a.example/feed', title: 'A' }, { url: 'rsshub://36kr/hot-list/24', title: 'H' }])
  expect(fromOpml('not xml')).toBeUndefined()
  expect(fromOpml('<html><body/></html>')).toBeUndefined()
})
