import { existsSync, readFileSync } from 'node:fs'
import { EditorState } from '@tiptap/pm/state'
import MarkdownIt from 'markdown-it'
import { expect, it, vi } from 'vitest'
import { serializeDocument } from '../src/core/serializeDocument'
import { galleryItems, moveImage, setGallery, setImageAlt, suggestsGallery } from '../src/core/galleryModel'
import { parseMarkdown, serializeMarkdown, serializeMarkdownForFile, splitGalleryMarker } from '../src/core/markdown'
import { schema } from '../src/core/schema'

const doc = (markdown: string) => parseMarkdown(markdown, schema)
const state = (markdown: string) => EditorState.create({ schema, doc: doc(markdown) })
const markdown = (s: EditorState) => serializeMarkdown(s.doc).trim()
const imagePos = (s: EditorState, src: string) => galleryItems(s.doc).find(item => item.kind === 'image' && item.src === src)!.pos

it('preserves document attributes across large saves and clears the previous worker batch', async () => {
  // Run the real worker handler in-process, since happy-dom has no module workers.
  const workerScope = { location, onmessage: (_event: MessageEvent) => {}, postMessage: (_data: unknown) => {} }
  const terminate = vi.fn()
  const worker = {
    onmessage: (_event: MessageEvent) => {},
    postMessage(data: unknown) { workerScope.onmessage(new MessageEvent('message', { data })) },
    terminate,
  }
  workerScope.postMessage = data => worker.onmessage(new MessageEvent('message', { data }))
  const makeWorker = vi.fn(function () { return worker })
  vi.stubGlobal('self', workerScope)
  vi.stubGlobal('Worker', makeWorker)
  vi.useFakeTimers()
  try {
    await import('../src/core/markdownWorker')
    for (const marker of ['<!--onebox:gallery rows-->', '<!--onebox:gallery-->', '']) {
      const source = doc(marker + '\n\n![图](a.png)\n\n' + '文'.repeat(32763))
      expect(source.content.size).toBe(32768)
      expect(await serializeDocument(source)).toBe(serializeMarkdownForFile(source))
    }
    expect(makeWorker).toHaveBeenCalledTimes(1)
    vi.runAllTimers()
    expect(terminate).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('keeps gallery mode in an invisible first-line comment', () => {
  const file = '<!--onebox:gallery-->\n\n# 相册\n\n![a](a.png)'
  const parsed = doc(file)
  expect(parsed.attrs.gallery).toBe('portrait')
  expect(parsed.firstChild!.type.name).toBe('heading')
  expect(serializeMarkdownForFile(parsed)).toBe(file)
  expect(doc('<!--onebox:gallery rows-->\n![a](a.png)').attrs.gallery).toBe('rows')
  // Not a gallery: no marker, or the comment somewhere other than the first line.
  expect(doc('# T\n\n<!--onebox:gallery-->\n').attrs.gallery).toBeNull()
  expect(splitGalleryMarker('<!--onebox:gallery-->x')).toEqual({ gallery: null, body: '<!--onebox:gallery-->x' })
  expect(serializeMarkdown(doc('![a](a.png)'))).toBe('![a](a.png)')
  // Renderers that allow HTML (GitHub, Typora, Obsidian, VS Code) show nothing for the marker
  // line. A renderer with raw HTML switched off prints it as text, as it does for
  // the existing image-width comments.
  const page = document.createElement('div')
  page.innerHTML = new MarkdownIt({ html: true }).render(file)
  expect(page.textContent).not.toContain('onebox')
  expect(page.querySelector('h1')!.textContent).toBe('相册')
})

it('toggles the mode as an undoable change of the document attribute only', () => {
  const before = state('![a](a.png)')
  const on = before.apply(setGallery(before, 'rows'))
  expect(serializeMarkdown(on.doc)).toBe('<!--onebox:gallery rows-->\n\n![a](a.png)')
  expect(on.doc.eq(before.doc)).toBe(false)
  const off = on.apply(setGallery(on, null))
  expect(serializeMarkdown(off.doc)).toBe('![a](a.png)')
})

it('lists only media, in document order, leaving out headings, text and other blocks', () => {
  const items = galleryItems(doc([
    '# 旅行', '', '![海](a.png)', '', '![山](b.png)\n![河](c.png)', '', '一段说明', '', '| a |\n| --- |\n| 1 |', '', '---', '', '![](a.png)',
  ].join('\n')))
  expect(items.map(item => item.kind === 'image' && `${item.src}:${item.alt}`))
    .toEqual(['a.png:海', 'b.png:山', 'c.png:河', 'a.png:'])
  // The same image twice gets distinct keys.
  const keys = items.map(item => item.key)
  expect(new Set(keys).size).toBe(keys.length)
})

it('keeps poster links out of the photo grid and preserves Markdown order and playable links', () => {
  const file = ['<!--onebox:gallery-->', '![A](a.png)', '[![Movie](cover.png)](clip.mp4 "onebox-video")',
    '![B](b.png)', '[Without cover](other.mov "onebox-video")', '<https://example.org/raw.mp4>'].join('\n\n')
  const parsed = doc(file)
  const items = galleryItems(parsed)
  expect(items.map(i => i.kind)).toEqual(['image', 'video', 'image', 'video'])
  expect(items.filter(i => i.kind === 'video').map(i => i.asset.href)).toEqual(['clip.mp4', 'other.mov'])
  const saved = serializeMarkdownForFile(parsed)
  expect(saved).toBe(file)
  const page = document.createElement('div')
  page.innerHTML = new MarkdownIt({ html: true }).render(saved)
  expect(page.querySelector('a[href="clip.mp4"] img')?.getAttribute('src')).toBe('cover.png')
  expect(page.querySelector('a[href="other.mov"]')?.textContent).toBe('Without cover')
})

it('offers gallery mode from a single image, animation or video, whatever else the document holds', () => {
  const image = '![](a.png)', video = '[![](v.png)](v.mp4 "onebox-video")', loop = '[![](l.jpg)](l.mp4 "onebox-animation")'
  const text = Array.from({ length: 20 }, () => '文字').join('\n\n')
  for (const pair of [[image, image], [image, video], [image, loop], [video, loop]]) {
    expect(suggestsGallery(doc(pair.join('\n\n')))).toBe(true)
    expect(suggestsGallery(doc(pair.join('\n\n' + text + '\n\n')))).toBe(true)
  }
  expect(suggestsGallery(doc('![](a.png)\n![](b.png)'))).toBe(true)
  for (const one of [image, video, loop]) expect(suggestsGallery(doc(text + '\n\n' + one))).toBe(true)
  for (const none of [text, '']) expect(suggestsGallery(doc(none))).toBe(false)
})

it('reorders standalone images', () => {
  const s = state('![a](a.png)\n\n![b](b.png)\n\n![c](c.png)')
  const moved = s.apply(moveImage(s, imagePos(s, 'c.png'), imagePos(s, 'a.png'), false)!)
  expect(markdown(moved)).toBe('![c](c.png)\n\n![a](a.png)\n\n![b](b.png)')
  const back = moved.apply(moveImage(moved, imagePos(moved, 'c.png'), imagePos(moved, 'b.png'), true)!)
  expect(markdown(back)).toBe('![a](a.png)\n\n![b](b.png)\n\n![c](c.png)')
})

it('reorders inside a grid and moves images into and out of it', () => {
  const s = state('![a](a.png)\n![b](b.png)\n![c](c.png)\n\n![d](d.png)')
  const inside = s.apply(moveImage(s, imagePos(s, 'a.png'), imagePos(s, 'c.png'), true)!)
  expect(markdown(inside)).toBe('![b](b.png)\n![c](c.png)\n![a](a.png)\n\n![d](d.png)')
  const into = inside.apply(moveImage(inside, imagePos(inside, 'd.png'), imagePos(inside, 'b.png'), false)!)
  expect(markdown(into)).toBe('![d](d.png)\n![b](b.png)\n![c](c.png)\n![a](a.png)')
  const single = state('![a](a.png)\n![b](b.png)\n\n![c](c.png)')
  const out = single.apply(moveImage(single, imagePos(single, 'a.png'), imagePos(single, 'c.png'), true)!)
  expect(markdown(out)).toBe('![b](b.png)\n\n![c](c.png)\n\n![a](a.png)')
})

it('edits an image caption', () => {
  const s = state('![旧](a.png)')
  expect(markdown(s.apply(setImageAlt(s, imagePos(s, 'a.png'), '新说明')!))).toBe('![新说明](a.png)')
})

it('ships a gallery sample whose images all exist', () => {
  const folder = 'examples/manual-testing/01 编辑器/'
  const sample = doc(readFileSync(folder + '画廊模式样张.md', 'utf8'))
  expect(sample.attrs.gallery).toBe('portrait')
  const items = galleryItems(sample)
  const images = items.filter(item => item.kind === 'image')
  expect(images).toHaveLength(9)
  expect(images.every(item => item.kind === 'image' && existsSync(folder + item.src))).toBe(true)
  expect(items).toHaveLength(9)
})
