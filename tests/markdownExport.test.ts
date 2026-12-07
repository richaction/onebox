import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import MarkdownExport from '../src/ui/MarkdownExport'
import { enableButtonClickTolerance } from '../src/core/buttonClickTolerance'
import { afterUiEvent } from './uiEvents'
import { expect, it } from 'vitest'
import { parseMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { prepareExport } from '../src/export/document'

it('retains ordered list starts and numbers each nested list independently', async () => {
  const doc = parseMarkdown('9. 九\n   1. 子项 A\n   2. 子项 B\n10. 十', schema)
  const { body } = await prepareExport(doc, '序号', async () => { throw Error('unexpected image') })
  expect(body.style.getPropertyValue('--md-marker-chars')).toBe('3') // reserve room for 10.
  expect(body.querySelector('ol')?.start).toBe(9)
  expect(body.querySelector('ol ol')?.children.length).toBe(2)
})

it('exports grouped model content with static tasks, a repeating table header and footnotes', async () => {
  const original = parseMarkdown('# 中文标题\n\n- [x] done\n\n| 表头 |\n|---|\n| 数据 |\n\n见脚注[^n]。\n\n[^n]: 注释', schema)
  const grouped = schema.topNodeType.create(null, schema.nodes.viewportGroup.create(null, original.content))
  const { body } = await prepareExport(grouped, '文档', async () => { throw Error('unexpected image') })
  expect(body.querySelector('h1')?.textContent).toBe('中文标题')
  expect(body.querySelector('.viewport-group,button')).toBeNull()
  expect(body.querySelector('li')?.textContent).toBe('done')
  expect(body.querySelector('li > input[type="checkbox"][checked][disabled]')).not.toBeNull()
  expect(body.querySelector('thead th')?.textContent).toBe('表头')
  expect(body.querySelector('tbody td')?.textContent).toBe('数据')
  expect(body.querySelector('[role="doc-noteref"]')?.getAttribute('href')).toBe('#fn-n')
  expect(body.querySelector('#fn-n')?.textContent).toContain('注释')
})

it('opens export once for a reordered mouse tap and accepts the next tap without a native click', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(MarkdownExport, {
    path: '/sample.md', snapshot: () => undefined, disabled: false, status: () => {}, onWechat: () => {},
  }), host)
  const stop = enableButtonClickTolerance(document)
  const trigger = host.querySelector<HTMLElement>('[aria-label="导出 Markdown"]')!
  Object.assign(trigger, { hasPointerCapture: () => false, setPointerCapture: () => {} })
  function send(type: string, timeStamp: number) {
    const event = new PointerEvent(type, { bubbles: true, cancelable: true, detail: 1,
      pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 })
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    afterUiEvent(() => trigger.dispatchEvent(event))
  }
  const isOpen = () => trigger.getAttribute('aria-expanded') === 'true'
  try {
    send('pointerup', 101)
    send('pointerdown', 100)
    expect(isOpen()).toBe(true)
    send('click', 101)
    expect(isOpen()).toBe(true)
    send('pointerdown', 110)
    send('pointerup', 111)
    expect(isOpen()).toBe(false)
  } finally {
    stop()
    dispose()
    host.remove()
  }
})

it('groups only consecutive uncaptioned Markdown photos in the WeChat copy', async () => {
  const { prepareWechat, renderWechat, wechatThemes } = await import('../src/export/wechat')
  const { readFileSync } = await import('node:fs')
  const photo = (i: number) => `![图${i}](https://example.org/${i}.jpg)`
  const md = [[1, 2, 3, 4].map(photo).join('\n'), '图注', photo(5) + ' ' + photo(6), '段落含图 ' + photo(7), photo(8)].join('\n\n')
  const doc = parseMarkdown(md, schema)
  const read = async () => { throw Error('remote images should keep their URLs') }
  const normal = await prepareExport(doc, '样张', read, { keepRemoteImages: true })
  expect(normal.body.querySelectorAll('p')).toHaveLength(5)
  const body = await prepareWechat(doc, '样张', read, async () => undefined)
  const theme = wechatThemes[0]
  const library = readFileSync('public/gzh-design/references/theme-' + theme.id + '.md', 'utf8')
  const preview = document.createElement('div')
  preview.innerHTML = renderWechat(body, theme, {library, index: ''})
  const blocks = [...preview.firstElementChild!.children]
  expect(blocks.map(el => el.querySelectorAll('img').length)).toEqual([4, 0, 2, 1, 1])
  expect([...blocks[0].children].map(el => el.children.length)).toEqual([2, 2])
  expect([...preview.querySelectorAll('img')].map(img => img.alt)).toEqual(Array.from({length: 8}, (_, i) => '图' + (i + 1)))
})

it('localizes embedded clipboard images without changing inline text or image metadata', async () => {
  const { pastedImageSources, replacePastedImageSources } = await import('../src/core/pastedImages')
  const { documentImageReferences } = await import('../src/core/attachmentLinks')
  const uri = 'data:image/png;base64,YQ=='
  const png = schema.nodes.image.create({src: uri, alt: '截图', title: '说明'})
  const para = schema.nodes.paragraph.create(null, [schema.text('参见 '), png, schema.text(' 和 '), png])
  const doc = schema.topNodeType.create(null, para)
  expect(documentImageReferences(doc)).toEqual({hrefs: [], inlineBytes: 1})
  const slice = doc.slice(1, para.nodeSize - 1)
  expect([...pastedImageSources(slice)]).toEqual([[uri, '截图']])
  const replaced = replacePastedImageSources(slice, new Map([[uri, 'assets/image.png']]))
  expect(replaced.content.child(0).text).toBe('参见 ')
  expect(replaced.content.child(1).attrs).toMatchObject({src: 'assets/image.png', alt: '截图', title: '说明'})
  expect(replaced.content.child(3).attrs).toEqual(replaced.content.child(1).attrs)
})

it('prepares each authored gallery as one portable image shared by all themes', async () => {
  const { prepareWechat, renderWechat, wechatThemes } = await import('../src/export/wechat')
  const { readFileSync } = await import('node:fs')
  const a = 'https://example.org/a.png', b = 'https://example.org/b.png'
  const doc = parseMarkdown(`![甲](${a}) ![乙](${b})\n\n![独立图片](${a})`, schema)
  const png = 'data:image/png;base64,YQ=='
  const groups: string[][] = []
  const body = await prepareWechat(doc, '', async () => { throw Error('unexpected local file') },
    async sources => { groups.push(sources); return png })
  expect(groups).toEqual([[a, b]])
  for (const theme of wechatThemes) {
    const library = readFileSync('public/gzh-design/references/theme-' + theme.id + '.md', 'utf8')
    const host = document.createElement('div')
    host.innerHTML = renderWechat(body, theme, { library, index: '' })
    expect([...host.querySelectorAll('img')].map(img => [img.src, img.alt])).toEqual([[png, '甲、乙'], [a, '独立图片']])
  }
})

it('toggles export once per gesture when WebKit gives the native click a later timestamp', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(MarkdownExport, {
    path: '/sample.md', snapshot: () => undefined, disabled: false, status: () => {}, onWechat: () => {},
  }), host)
  const stop = enableButtonClickTolerance(document)
  const button = host.querySelector<HTMLButtonElement>('.markdown-export-trigger')!
  Object.assign(button, { hasPointerCapture: () => false, setPointerCapture() {} })
  const send = (type: string, stamp: number) => {
    const init = { button: 0, detail: 1, clientX: 20, clientY: 10, bubbles: true, cancelable: true }
    const event = type === 'click' ? new MouseEvent(type, init) :
      new PointerEvent(type, { ...init, pointerType: 'mouse', pointerId: 1, isPrimary: true })
    Object.defineProperty(event, 'timeStamp', { value: stamp })
    afterUiEvent(() => button.dispatchEvent(event))
  }
  try {
    send('pointerdown', 100)
    send('pointerup', 110)
    send('click', 114)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    // The next physical tap may start at the same spot only milliseconds later.
    send('pointerup', 123)
    send('click', 125)
    send('pointerdown', 119)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    afterUiEvent(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
  } finally { stop(); dispose(); host.remove() }
})
