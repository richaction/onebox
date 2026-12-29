import MarkdownIt from 'markdown-it'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { CellSelection, tableEditingKey } from '@tiptap/pm/tables'
import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterUiEvent } from './uiEvents'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { blockEditCommands, chartCommands, insertCommands, slashTrigger } from '../src/core/blockCommands'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { enableButtonClickTolerance } from '../src/core/buttonClickTolerance'
import { insertSourceClip } from '../src/core/sourceClips'
import { sourceBlocks } from '../src/core/sourceNotes'
import { findInDocument, findResults } from '../src/core/documentFind'
import { visibilityKey } from '../src/core/viewport/visibility'
import EditorShell from '../src/ui/EditorShell'

const SAMPLE = '# 标题\n\n段落 **粗体**\n\n- 甲\n- 乙\n'
let scrollRoot: HTMLElement | undefined
let handle: EditorHandle | undefined

function mount(onUpdate = vi.fn(), openResource?: (href: string) => void) {
  scrollRoot = document.createElement('div')
  const element = document.createElement('div')
  scrollRoot.appendChild(element)
  document.body.appendChild(scrollRoot)
  handle = createEditor({ element, scrollRoot, markdown: SAMPLE, onUpdate, openResource })
  return { handle, element, onUpdate }
}

it('finds literal text across marks, wraps between matches and leaves the document unchanged', () => {
  const { handle, element, onUpdate } = mount()
  handle.loadMarkdown('**Ab**c.+ 中文\n\nAbcxyz\n\nABC.+')
  const { view } = handle.editor
  const original = handle.toMarkdown()
  findInDocument(view, 'abc.+')
  expect(findResults(view).hits.length).toBe(2)
  expect(element.querySelector('.md-hit-current')).toBeTruthy()
  findInDocument(view, 'abc.+', -1)
  expect(findResults(view).index).toBe(1)
  expect(element.querySelector('.md-hit-current')?.textContent).toBe('ABC.+')
  findInDocument(view, 'abc.+', 1)
  expect(findResults(view).index).toBe(0)
  findInDocument(view, '中文')
  expect(findResults(view).hits.length).toBe(1)
  findInDocument(view, 'never')
  expect(findResults(view).hits.length).toBe(0)
  findInDocument(view, '')
  expect(element.querySelector('.md-hit')).toBeNull()
  expect(handle.toMarkdown()).toBe(original)
  expect(onUpdate).not.toHaveBeenCalled()
})

it('folds dated updates without hiding an untitled original note', () => {
  const { handle, element } = mount()
  handle.loadMarkdown('## 2026-06-01 · 学习更新\n\n- 更新 [文档](https://example.org "Source text")\n\n---\n\n手写原文')
  const original = handle.toMarkdown()
  element.querySelector<HTMLButtonElement>('h2 .md-fold')!.click()
  expect(element.querySelectorAll('.md-heading-hidden').length).toBe(2)
  expect(element.querySelector('.ProseMirror')?.lastElementChild?.classList.contains('md-heading-hidden')).toBe(false)
  expect(handle.toMarkdown()).toBe(original)
  expect(original).toContain('Source text')
})

it('folds heading hierarchies, keeps inner folds and reveals search matches without editing Markdown', () => {
  const { handle, element, onUpdate } = mount()
  handle.loadMarkdown('# Topic\n\n## 来源：[@u](https://x.com/u/status/5)\n\n第一篇\n\n### Details\n\n![图片](assets/demo.jpg)\n\n第二段\n\n## Next\n\n下一篇\n\n# Notes\n\n我的笔记')
  const original = handle.toMarkdown()
  const { view } = handle.editor
  const visible = new Set<number>()
  view.state.doc.forEach((_, pos) => visible.add(pos))
  view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
  const toggle = (selector: string) => element.querySelector<HTMLButtonElement>(selector + ' .md-fold')!.click()
  const hidden = () => element.querySelectorAll('.md-heading-hidden').length
  expect(element.querySelector('.md-fold-all')).toBeNull()
  toggle('h3')
  expect(hidden()).toBe(2)
  toggle('h2')
  expect(hidden()).toBe(4)
  toggle('h1')
  expect(hidden()).toBe(7)
  toggle('h1')
  expect(hidden()).toBe(4)
  toggle('h2')
  expect(hidden()).toBe(2)
  toggle('h1')
  findInDocument(view, '第二段')
  expect(hidden()).toBe(0)
  expect(element.querySelector('.md-hit-current')?.textContent).toBe('第二段')
  expect(handle.toMarkdown()).toBe(original)
  expect(onUpdate).not.toHaveBeenCalled()
})

it('folds across virtual groups without hiding a peer heading and reveals a deeply nested match', () => {
  const { handle, element } = mount()
  const heading = { type: 'heading', attrs: { level: 6 }, content: [{ type: 'text', text: '子标题' }] }
  const paragraphs = Array.from({ length: 145 }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: '正文-' + i }] }))
  handle.loadBlocks([heading, ...paragraphs, heading, paragraphs[0]], true)
  const { view } = handle.editor
  const visible = new Set<number>()
  view.state.doc.forEach((_, pos) => visible.add(pos))
  view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
  element.querySelector<HTMLButtonElement>('h6 .md-fold')!.click()
  expect(element.querySelectorAll('.onebox-block.md-heading-hidden').length).toBe(1)
  expect(element.querySelectorAll('h6:not(.md-heading-hidden)').length).toBe(2)
  findInDocument(view, '正文-112')
  expect(element.querySelector('.md-heading-hidden')).toBeNull()
  expect(element.querySelector('.md-hit-current')?.textContent).toBe('正文-112')
})

it('merges partial clips by permalink in source order across notes, overlaps and reopens', () => {
  const { handle } = mount()
  handle.loadMarkdown('')
  const text = '第一段\n\n第二段中间文字\n\n第三段'
  const clip = (excerpt: string, href = 'https://x.com/user/status/555') => {
    const item = { site: 'x' as const, href, keyword: 'test', title: 'Demo', excerpt, passage: { text, from: text.indexOf(excerpt) } }
    insertSourceClip(handle.editor, item, sourceBlocks([item]))
  }
  clip('第三段')
  clip('第一段', 'https://x.com/user/status/666')
  handle.loadMarkdown(handle.toMarkdown())
  clip('中间文字', 'https://twitter.com/user/status/555?s=20')
  clip('第一段')
  clip('第二段中间')
  const merged = handle.toMarkdown()
  expect(merged.match(/^## /gm)).toHaveLength(2)
  expect(merged).toContain('第一段\n\n第二段中间文字\n\n第三段\n\n## ')
  clip('中间')
  expect(handle.toMarkdown()).toBe(merged)
  clip(text)
  expect(handle.toMarkdown()).toBe(merged)
})

it('keeps gaps between separate snippets and preserves manual edits, media and other answers', () => {
  const { handle } = mount()
  const href = 'https://www.zhihu.com/question/12/answer/34'
  handle.loadMarkdown('## 来源：[问题](' + href + ')\n\nlast\n\n**批注**\n\n![图](assets/img.jpg)\n\n## 来源：[问题](https://www.zhihu.com/question/12/answer/56)\n\n另一回答')
  const text = 'first middle last'
  const item = { site: 'zhihu' as const, href, keyword: '问题', title: '问题', excerpt: 'first', passage: { text, from: 0 } }
  insertSourceClip(handle.editor, item, sourceBlocks([item]))
  expect(handle.toMarkdown()).toContain('first\n\nlast\n\n**批注**\n\n![图](assets/img.jpg)')
  const before = handle.toMarkdown()
  const full = { ...item, excerpt: text, passage: undefined }
  insertSourceClip(handle.editor, full, sourceBlocks([full]))
  const merged = handle.toMarkdown()
  expect(merged).toContain('first middle last\n\n**批注**\n\n![图](assets/img.jpg)')
  expect(merged).toContain('另一回答')
  expect(merged.match(/^## /gm)).toHaveLength(2)
  expect(handle.editor.commands.undo()).toBe(true)
  expect(handle.toMarkdown()).toBe(before)
})

function clickEditorGutter(clientX: number, clientY: number) {
  for (const type of ['mousedown', 'mouseup']) {
    afterUiEvent(() => scrollRoot!.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true })))
  }
}

afterEach(() => {
  handle?.destroy()
  scrollRoot?.remove()
})

it.each(['Backspace', 'Delete'])('selects a divider on click and removes it with %s', async (key) => {
  const { handle, element } = mount()
  handle.loadMarkdown('前文\n\n---\n\n后文')
  const { view } = handle.editor
  await vi.waitFor(() => expect(element.querySelector('hr')).toBeTruthy())
  const divider = element.querySelector('hr')!
  divider.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }))
  const { selection } = view.state
  expect(selection).toBeInstanceOf(NodeSelection)
  expect((selection as NodeSelection).node.type.name).toBe('horizontalRule')
  expect(divider.closest('.ProseMirror-selectednode')).toBeTruthy()
  const scrollRequests = vi.fn(() => true)
  view.setProps({ handleScrollToSelection: scrollRequests })
  view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  expect(scrollRequests).not.toHaveBeenCalled()
  expect(view.state.doc.childCount).toBe(2)
  expect(view.state.doc.textContent).toBe('前文后文')
  expect(handle.editor.commands.undo()).toBe(true)
  expect(view.state.doc.child(1).type.name).toBe('horizontalRule')
})

it('does not select a divider when the click hits its surrounding whitespace', () => {
  const { handle, element } = mount()
  handle.loadMarkdown('前文\n\n---\n\n后文')
  const { view } = handle.editor
  const pos = view.state.doc.firstChild!.nodeSize
  view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0, pos, pos + 1]) }))
  const divider = element.querySelector('hr')!
  const gutter = divider.parentElement!
  const point = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos, inside: pos, affinity: 0 })
  try {
    for (const type of ['mousedown', 'mouseup', 'click']) {
      afterUiEvent(() => gutter.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 })))
    }
    expect(view.state.selection).toBeInstanceOf(TextSelection)
    divider.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    gutter.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerType: 'mouse' }))
    expect(view.state.selection).toBeInstanceOf(TextSelection)
  } finally { point.mockRestore() }
})

it('follows web and document links on Command-click while ordinary clicks edit text', () => {
  const openResource = vi.fn()
  const { handle, element } = mount(vi.fn(), openResource)
  handle.loadMarkdown('[清单](../00%20开始测试.md) · [PDF](assets/test.pdf) · [网页](https://example.org/)')
  const links = Array.from(element.querySelectorAll('a'))
  expect(links).toHaveLength(3)
  for (const link of links) {
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }))
    expect(scrollRoot!.hasAttribute('data-follow-link')).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }))
    expect(scrollRoot!.hasAttribute('data-follow-link')).toBe(false)
    const click = (metaKey: boolean) => afterUiEvent(() => link.dispatchEvent(new MouseEvent('click',
      { button: 0, bubbles: true, cancelable: true, metaKey })))
    click(false)
    expect(openResource).not.toHaveBeenCalled()
    click(true)
    expect(openResource).toHaveBeenCalledExactlyOnceWith(link.getAttribute('href'), expect.not.objectContaining({ external: true }))
    openResource.mockClear()
  }
})

it.each(['![山雾](assets/mountain.jpg)', '[![山雾](assets/mountain.jpg)](elsewhere.md)'])(
  'opens the image source with Command-click on %s', (markdown) => {
    const openResource = vi.fn()
    const { handle, element } = mount(vi.fn(), openResource)
    handle.loadMarkdown(markdown)
    const image = element.querySelector('.editor-image img')!
    image.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(scrollRoot!.hasAttribute('data-follow-link')).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }))
    expect(scrollRoot!.hasAttribute('data-follow-link')).toBe(true)
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', {
      button: 0, bubbles: true, cancelable: true, detail: 1, metaKey: true,
    })))
    expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/mountain.jpg', expect.not.objectContaining({ external: true }))
    expect(element.querySelector('.editor-image.ProseMirror-selectednode')).toBeNull()
  },
)

it.each([
  { markdown: '[![图](assets/image.png)](elsewhere.md)', target: '.editor-image img',
    kind: 'image', href: 'assets/image.png', editable: true },
  { markdown: '![图](https://example.org/image.jpg)', target: '.editor-image img',
    kind: 'image', href: 'https://example.org/image.jpg', editable: false },
  { markdown: '[![封面](assets/cover.png)](assets/video.mp4 "onebox-video")', target: '.video-cover',
    kind: 'video', href: 'assets/video.mp4', editable: false },
])('offers media actions for $href and keeps the document selection', async (media) => {
  const host = document.body.appendChild(document.createElement('div'))
  const openResource = vi.fn()
  const onCopyMedia = vi.fn()
  const onUpdate = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: media.markdown, onReady: (value) => { mounted = value }, onUpdate, openResource, onCopyMedia,
    resolveVideo: () => new Promise(() => {}),
  }), host)
  try {
    mounted.editor.setEditable(media.editable, false)
    const { view } = mounted.editor
    const selection = view.state.selection
    const target = await vi.waitFor(() => {
      const element = view.dom.querySelector(media.target)
      expect(element).toBeTruthy()
      return element!
    })
    const rightClick = () => afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60,
    })))
    const options = () => [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]

    rightClick()
    expect(options().map((button) => button.textContent?.trim())).toEqual([
      '↗打开', '复制', ...(media.editable ? ['剪切', '删除'] : []),
    ])
    afterUiEvent(() => options()[0].click())
    expect(openResource).toHaveBeenCalledExactlyOnceWith(media.href)
    expect(options()).toHaveLength(0)

    rightClick()
    const press = (key: string) => afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true,
    })))
    press('ArrowDown')
    press('Enter')
    expect(onCopyMedia.mock.calls.map(call => call[0])).toEqual([{ kind: media.kind, href: media.href }])
    expect(options()).toHaveLength(0)
    expect(view.state.selection.eq(selection)).toBe(true)
    expect(onUpdate).not.toHaveBeenCalled()
  } finally {
    dispose()
    host.remove()
  }
})

it('keeps the image menu command when WebKit retargets a release inside it', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const openResource = vi.fn()
  const stopTolerance = enableButtonClickTolerance(document)
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '![Image](assets/image.png)', onReady: vi.fn(), onUpdate: vi.fn(), openResource,
  }), host)
  const hit = vi.spyOn(document, 'elementFromPoint')
  try {
    const image = host.querySelector('.editor-image img')!
    const point = { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }
    // 「画廊模式」 leads the menu; the image's own commands follow it.
    const menu = () => document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')[1] ?? null
    const rightClick = () => afterUiEvent(() => image.dispatchEvent(new MouseEvent('contextmenu', { ...point, button: 2 })))
    const tap = (type: string, target: EventTarget) => afterUiEvent(() => target.dispatchEvent(new PointerEvent(type, {
      ...point, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    })))

    rightClick()
    const open = menu()!
    vi.spyOn(open, 'setPointerCapture').mockImplementation(() => { throw new DOMException('', 'NotFoundError') })
    hit.mockReturnValue(open)
    tap('pointerdown', open)
    tap('pointerup', image)
    expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/image.png')
    expect(menu()).toBeNull()

    rightClick()
    hit.mockReturnValue(image)
    tap('pointerdown', menu()!)
    tap('pointerup', image)
    expect(menu()).toBeNull()
    expect(openResource).toHaveBeenCalledOnce()
  } finally {
    hit.mockRestore()
    stopTolerance()
    dispose()
    host.remove()
  }
})

it.each([
  { markdown: 'Mass: $E=mc^2$.', source: 'E=mc^2', editable: true },
  { markdown: '$$\n\\frac{1}{x}\n$$', source: '\\frac{1}{x}', editable: false },
])('copies a formula from its context menu (editable: $editable)', ({ markdown, source, editable }) => {
  const host = document.body.appendChild(document.createElement('div'))
  const onCopyPreview = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown, onReady: (editor) => { mounted = editor }, onUpdate: vi.fn(), onCopyPreview,
  }), host)
  try {
    mounted.editor.setEditable(editable, false)
    const { selection } = mounted.editor.state
    const formula = host.querySelector('.math-preview')!
    afterUiEvent(() => formula.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60,
    })))
    const options = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]
    expect(options.map((button) => button.textContent)).toEqual(['复制'])
    afterUiEvent(() => options[0].click())
    expect(onCopyPreview).toHaveBeenCalledExactlyOnceWith('math', expect.any(Function))
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      host.querySelector<HTMLButtonElement>('.code-copy')!.click()
      expect(writeText).toHaveBeenCalledExactlyOnceWith(source)
      expect(onCopyPreview).toHaveBeenCalledOnce()
    } finally {
      writeText.mockRestore()
    }
    expect(mounted.editor.state.selection.eq(selection)).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

it.each([
  { source: '前文\n\n[![图](assets/image.png)](elsewhere.md)\n\n[保留](assets/image.png)',
    selector: '.editor-image img', remaining: '前文\n\n[保留](assets/image.png)' },
  { source: '[开头 ![图](assets/image.png) 结尾](elsewhere.md)',
    selector: '.editor-image img', remaining: '[开头  结尾](elsewhere.md)' },
  { source: '前文\n\n[![封面](assets/cover.png)](assets/video.mp4 "onebox-video")\n\n[保留](assets/video.mp4)',
    selector: '.video-frame', remaining: '前文\n\n[保留](assets/video.mp4)' },
  { source: '前文\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n后文',
    selector: '[data-engine="mermaid"]', remaining: '前文\n\n后文' },
  { source: '前文\n\n```echarts\n{"series":[]}\n```\n\n后文',
    selector: '[data-engine="echarts"]', remaining: '前文\n\n后文' },
])('removes only the clicked media reference and supports undo for $selector in $source', async ({ source, selector, remaining }) => {
  const host = document.body.appendChild(document.createElement('div'))
  const onUpdate = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: source, onReady: (value) => { mounted = value }, onUpdate,
    resolveVideo: () => new Promise(() => {}),
  }), host)
  try {
    const target = await vi.waitFor(() => {
      const element = mounted.editor.view.dom.querySelector(selector)
      expect(element).toBeTruthy()
      return element!
    })
    const original = mounted.toMarkdown()
    afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60,
    })))
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]
      .find((option) => option.textContent === '删除')
    expect(menu).toBeDefined()
    afterUiEvent(() => menu!.click())
    expect(mounted.toMarkdown().trim()).toBe(remaining)
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(mounted.editor.commands.undo()).toBe(true)
    expect(mounted.toMarkdown()).toBe(original)
  } finally {
    dispose()
    host.remove()
  }
})

it.each(['mermaid', 'echarts'])('opens and copies the %s preview from the chart context menu', (kind) => {
  const host = document.body.appendChild(document.createElement('div'))
  const onCopyPreview = vi.fn()
  const source = kind === 'mermaid' ? 'flowchart LR\nA --> B' : '{"series":[]}'
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: ['```' + kind, source, '```'].join('\n'), onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onCopyPreview,
  }), host)
  try {
    const preview = host.querySelector('.rich-preview')!
    const rightClick = () => afterUiEvent(() => preview.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60,
    })))
    const options = () => [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')]
    rightClick()
    expect(options().map((item) => item.textContent)).toEqual(['↗打开', '复制', '删除'])
    afterUiEvent(() => options()[0].click())
    expect(mounted.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(options()).toHaveLength(0)
    rightClick()
    afterUiEvent(() => options()[1].click())
    expect(onCopyPreview).toHaveBeenCalledExactlyOnceWith(kind, expect.any(Function))
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      host.querySelector<HTMLButtonElement>('.code-copy')!.click()
      expect(writeText).toHaveBeenCalledExactlyOnceWith(source)
      expect(onCopyPreview).toHaveBeenCalledOnce()
    } finally {
      writeText.mockRestore()
    }
    expect(document.querySelector('.block-menu-popup')).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

it('opens a video menu without moving focus or scrolling to the editor selection', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const previousFocus = host.appendChild(document.createElement('button'))
  const onCopyMedia = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '前文\n\n[视频](assets/video.mp4 "onebox-video")\n\n后文',
    onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onCopyMedia,
    resolveVideo: () => new Promise(() => {}),
  }), host)
  try {
    const { view } = mounted.editor
    const scroller = host.querySelector<HTMLElement>('.editor-scroll')!
    const frame = await vi.waitFor(() => {
      const target = view.dom.querySelector('.video-frame')
      expect(target).toBeTruthy()
      return target!
    })
    previousFocus.focus()
    scroller.scrollTop = 200
    const focus = vi.spyOn(view, 'focus').mockImplementation(() => { scroller.scrollTop = 260 })
    const point = { button: 2, clientX: 50, clientY: 100, bubbles: true, cancelable: true }
    const down = new PointerEvent('pointerdown', { ...point, pointerType: 'mouse', isPrimary: true })
    afterUiEvent(() => frame.dispatchEvent(down))
    expect(down.defaultPrevented).toBe(true)
    expect(focus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(previousFocus)
    expect(scroller.scrollTop).toBe(200)

    // A native event can follow the pointer press with the editor rather than the player as its target.
    const context = new MouseEvent('contextmenu', point)
    afterUiEvent(() => view.dom.dispatchEvent(context))
    expect(context.defaultPrevented).toBe(true)
    expect(document.querySelector('.block-menu-popup')?.textContent).toContain('复制')

    // Late scroll notifications from the player or a previous scroll must not dismiss the menu.
    afterUiEvent(() => frame.dispatchEvent(new Event('scroll')))
    afterUiEvent(() => scroller.dispatchEvent(new Event('scroll')))
    expect(document.querySelector('.block-menu-popup')?.textContent).toContain('复制')
    scroller.scrollTop += 30
    afterUiEvent(() => scroller.dispatchEvent(new Event('scroll')))
    expect(document.querySelector('.block-menu-popup')).toBeNull()
    afterUiEvent(() => frame.dispatchEvent(new MouseEvent('contextmenu', point)))

    const end = view.state.doc.content.size - 1
    afterUiEvent(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end))))
    expect(document.querySelector('.block-menu-popup')?.textContent).toContain('复制')
    // Past 「画廊模式」, which leads the menu.
    for (const key of ['ArrowDown', 'Enter']) {
      afterUiEvent(() => previousFocus.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
    }
    expect(onCopyMedia.mock.calls.map(call => call[0])).toEqual([{ kind: 'video', href: 'assets/video.mp4' }])
  } finally {
    dispose()
    host.remove()
  }
})

it.each(['ordered', 'release first', 'click only'])('dismisses the video menu from the right gutter with %s input', async (order) => {
  const host = document.body.appendChild(document.createElement('div'))
  const onCopyMedia = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '前文\n\n[视频](assets/video.mp4 "onebox-video")\n\n后文',
    onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onCopyMedia,
    resolveVideo: () => new Promise(() => {}),
  }), host)
  try {
    const { view } = mounted.editor
    const scroller = host.querySelector<HTMLElement>('.editor-scroll')!
    const row = await vi.waitFor(() => {
      const target = view.dom.querySelector('.document-video')
      expect(target).toBeTruthy()
      return target!
    })
    view.focus()
    scroller.scrollTop = 120
    const card = row.querySelector('.video-card')!
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 60, 200, 140))
    afterUiEvent(() => card.dispatchEvent(new MouseEvent('contextmenu', {
      button: 2, clientX: 150, clientY: 100, bubbles: true, cancelable: true,
    })))
    const menu = () => document.querySelector('.block-menu-popup')
    expect(menu()?.textContent).toContain('复制')

    const gutter = { clientX: 325, clientY: 100, button: 0, bubbles: true, cancelable: true }
    const tap = (type: string, timeStamp: number) => {
      const event = new PointerEvent(type, { ...gutter, pointerId: 1, pointerType: 'mouse', isPrimary: true })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      afterUiEvent(() => row.dispatchEvent(event))
      return event
    }
    if (order === 'click only') {
      afterUiEvent(() => row.dispatchEvent(new MouseEvent('click', { ...gutter, detail: 1 })))
    } else if (order === 'release first') {
      tap('pointerup', 120)
      expect(tap('pointerdown', 100).defaultPrevented).toBe(true)
    } else {
      tap('pointerdown', 100)
      tap('pointerup', 120)
    }
    expect(menu()).toBeNull()
    expect(view.hasFocus()).toBe(true)
    expect(view.dom.querySelector('.video-end-caret')).toBeTruthy()
    expect(scroller.scrollTop).toBe(120)
    expect(onCopyMedia).not.toHaveBeenCalled()
  } finally {
    dispose()
    host.remove()
  }
})

it('turns a typed footnote into a superscript, then lets the author write its definition', () => {
  const { handle, element } = mount()
  handle.loadMarkdown('正文')
  const { view } = handle.editor
  handle.editor.commands.focus('end')
  function type(text: string) {
    for (const char of text) {
      const { from, to } = view.state.selection
      const insert = () => view.state.tr.insertText(char, from, to)
      if (!view.someProp('handleTextInput', input => input(view, from, to, char, insert))) view.dispatch(insert())
    }
  }
  type('[^出处]')
  expect(element.querySelector('sup')?.textContent).toBe('[出处]')
  const pending = handle.toMarkdown()
  handle.loadMarkdown(pending)
  expect(element.querySelector('sup')?.textContent).toBe('[出处]')
  handle.editor.commands.focus('end')
  handle.editor.commands.splitBlock()
  type('[^出处]: 原文')
  expect(element.querySelector('[data-footnote-content]')?.textContent).toBe('原文')
  expect(handle.toMarkdown().trim()).toBe('正文[^出处]\n\n[^出处]: 原文')
})

it('previews a virtualized footnote on hover without moving the editor selection', async () => {
  const { handle, element } = mount()
  handle.loadMarkdown(['正文[^n]', ...Array<string>(80).fill('正文'), '[^n]: 第一段\n\n    第二段'].join('\n\n'))
  const original = handle.editor.state.selection
  const ref = element.querySelector('[data-footnote-ref]')!
  const preview = () => document.querySelector<HTMLElement>('.link-hover-preview')
  vi.useFakeTimers()
  try {
    ref.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(preview()).toBeNull()
    await vi.advanceTimersByTimeAsync(400)
    expect(preview()?.querySelector('.link-hover-body')?.textContent).toBe('第一段\n\n第二段')
    ref.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: preview() }))
    preview()!.dispatchEvent(new MouseEvent('mouseenter'))
    preview()!.lastElementChild!.dispatchEvent(new Event('scroll'))
    await vi.advanceTimersByTimeAsync(250)
    expect(preview()).toBeTruthy()
    expect(handle.editor.state.selection.eq(original)).toBe(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(preview()).toBeNull()
  } finally { vi.useRealTimers() }
})

it.each([true, false])('navigates a footnote across virtual groups and returns to the clicked reference (editable=%s)', (editable) => {
  const { handle, element, onUpdate } = mount()
  const { view } = handle.editor
  handle.editor.setEditable(editable)
  const ref = { type: 'footnoteReference', attrs: { label: 'note' } }
  const paragraph = { type: 'paragraph', content: [{ type: 'text', text: '中间段落' }] }
  handle.loadBlocks([
    { type: 'paragraph', content: [ref, { type: 'text', text: ' 和 ' }, ref] },
    ...Array.from({ length: 70 }, () => paragraph),
    { type: 'footnoteDefinition', attrs: { label: 'note' }, content: [paragraph] },
  ], true)
  const markdown = handle.toMarkdown()
  const marker = element.querySelectorAll<HTMLElement>('[data-footnote-ref]')[1]
  const at = view.posAtDOM(marker, 0)
  expect(element.querySelector('[data-footnote-back]')).toBeNull()
  const click = (target: Element, metaKey: boolean) => afterUiEvent(() => target.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey }),
  ))
  if (editable) {
    click(marker, false)
    expect(element.querySelector('[data-footnote-back]')).toBeNull()
  }
  click(marker, editable)
  const back = element.querySelector('[data-footnote-back]')!
  expect(back).toBeTruthy()
  expect(view.state.selection.$from.node(-1).type.name).toBe('footnoteDefinition')
  click(back, editable)
  expect(view.state.selection.from).toBe(at)
  expect(handle.toMarkdown()).toBe(markdown)
  expect(onUpdate).not.toHaveBeenCalled()
})

it.each([false, true])('follows a Command tap once even without click (reordered=%s)', (reordered) => {
  const openResource = vi.fn()
  const { handle, element } = mount(vi.fn(), openResource)
  handle.loadMarkdown('[打开 PDF 预览样例](../files/demo.pdf) · [返回人工测试清单](../guide.md)')
  const links = [...element.querySelectorAll('a')]
  for (const [index, link] of links.entries()) {
    const pointer = (type: string, time: number) => {
      const event = new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, isPrimary: true,
        button: 0, metaKey: true, clientX: 40, bubbles: true, cancelable: true })
      Object.defineProperty(event, 'timeStamp', { value: time + index * 100 })
      afterUiEvent(() => link.dispatchEvent(event))
    }
    if (reordered) pointer('pointerup', 75)
    pointer('pointerdown', 50)
    if (!reordered) pointer('pointerup', 75)
    expect(openResource).toHaveBeenCalledExactlyOnceWith(link.getAttribute('href'), expect.not.objectContaining({ external: true }))
    const click = new MouseEvent('click', {
      bubbles: true, cancelable: true, detail: 1, metaKey: true, clientX: 40,
    })
    Object.defineProperty(click, 'timeStamp', { value: 75 + index * 100 })
    afterUiEvent(() => link.dispatchEvent(click))
    expect(openResource).toHaveBeenCalledOnce()
    openResource.mockClear()
  }
})

it('follows distinct Command taps on the same image and only opens each release once', () => {
  const openResource = vi.fn()
  const { handle, element } = mount(vi.fn(), openResource)
  handle.loadMarkdown('![图](assets/demo.png)')
  const image = element.querySelector('.editor-image img')!
  const tap = (type: string, timeStamp: number, metaKey = true) => {
    const init = { bubbles: true, cancelable: true, detail: 1, metaKey }
    const event = type === 'click' ? new MouseEvent(type, init)
      : new PointerEvent(type, { ...init, isPrimary: true, pointerType: 'mouse', pointerId: 1 })
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    afterUiEvent(() => image.dispatchEvent(event))
  }

  tap('pointerdown', 50)
  tap('pointerup', 60)
  tap('click', 60)
  expect(openResource).toHaveBeenCalledExactlyOnceWith('assets/demo.png', expect.not.objectContaining({ external: true }))

  tap('pointerup', 80)
  tap('click', 80)
  expect(openResource).toHaveBeenCalledTimes(2)
  tap('pointerdown', 70)
  expect(openResource).toHaveBeenCalledTimes(2)

  tap('pointerup', 100, false)
  tap('pointerdown', 90)
  expect(openResource).toHaveBeenCalledTimes(3)
  tap('click', 100, false)
  expect(openResource).toHaveBeenCalledTimes(3)
  expect(handle.editor.state.selection).not.toBeInstanceOf(NodeSelection)
})

it('shows the selection toolbar over selected text, but not during a drag', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'onebox sample text', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), showSelectionToolbar: true,
  }), host)
  try {
    const view = mounted.editor.view
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 7)))
    const paragraph = view.dom.querySelector('p')!
    const text = paragraph.firstChild!
    const rects = vi.fn(() => [new DOMRect(20, 60, 60, 20)])
    const native = vi.spyOn(window, 'getSelection').mockReturnValue({
      anchorNode: text, focusNode: text, rangeCount: 1, isCollapsed: false, getRangeAt: () => ({ getClientRects: rects }),
    } as unknown as globalThis.Selection)
    const focus = vi.spyOn(view, 'hasFocus').mockReturnValue(true)
    const hover = (x: number, buttons = 0) => afterUiEvent(() => paragraph.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerType: 'mouse', clientX: x, clientY: 70, buttons,
    })))
    const menu = () => document.querySelector<HTMLElement>('.editor-selection-menu')
    try {
      hover(40, 1)
      hover(100)
      expect(menu()).toBeNull()
      hover(40)
      expect(menu()).not.toBeNull()
      expect(rects).toHaveBeenCalledOnce()
      const scroll = host.querySelector('.editor-scroll')!
      vi.useFakeTimers()
      try {
        afterUiEvent(() => scroll.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })))
        vi.advanceTimersByTime(400)
        expect(menu()).not.toBeNull()
      } finally { vi.useRealTimers() }
    } finally {
      native.mockRestore()
      focus.mockRestore()
    }
  } finally {
    dispose()
    host.remove()
  }
})

it('keeps a block-menu item mounted and applies it to the block where the menu opened', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'paragraph\n\nsecond', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0, affinity: 0 })
    afterUiEvent(() => view.dom.querySelector('p')!.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const item = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-item')]
      .find((button) => button.textContent?.includes('一级标题'))!
    afterUiEvent(() => item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    const scroll = host.querySelector('.editor-scroll')!
    afterUiEvent(() => scroll.dispatchEvent(new Event('scroll')))
    expect(item.isConnected).toBe(true)
    afterUiEvent(() => item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => scroll.dispatchEvent(new Event('scroll')))
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.doc.firstChild!.nodeSize + 1)))
    expect(item.isConnected).toBe(true)
    afterUiEvent(() => item.click())
    expect(mounted.toMarkdown()).toBe('# paragraph\n\nsecond')
  } finally {
    dispose()
    host.remove()
  }
})

it('identifies the current heading independently of right-click menu navigation', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '### 标题', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    afterUiEvent(() => view.dom.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const headings = Array.from(document.querySelectorAll('[role="option"]'))
      .filter((option) => /^H[1-6]/u.test(option.textContent ?? ''))
    expect(headings.map((option) => option.querySelector('.block-menu-icon')?.textContent)).toEqual(['H1', 'H2', 'H3', 'H4'])
    expect(headings.map((option) => option.querySelector('kbd')?.textContent)).toEqual(['#', '##', '###', '####'])
    const current = document.querySelector('[role="option"][aria-current="true"]')!
    expect(current.textContent).toContain('三级标题')
    expect(current.querySelector('.block-menu-check')?.textContent).toBe('✓')
    expect(current.getAttribute('aria-selected')).toBe('true')
    afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(current.getAttribute('aria-selected')).toBe('false')
    mounted.loadMarkdown('##### 已有标题')
    expect(view.dom.querySelector('h5')?.textContent).toBe('已有标题')
    expect(mounted.toMarkdown()).toBe('##### 已有标题')
  } finally {
    dispose()
    host.remove()
  }
})

it('has one AI item in the context menu, which hands over the selection', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const onQuoteSelection = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'example paragraph', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onQuoteSelection,
  }), host)
  try {
    const { view } = mounted.editor
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 8)))
    afterUiEvent(() => view.dom.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const menu = document.querySelector('.block-menu-compact')!
    expect(menu.textContent).not.toMatch(/区块操作|复制区块|删除区块/)
    const items = menu.querySelectorAll<HTMLButtonElement>('[aria-label="AI"] [role="option"]')
    expect([...items].map(item => item.textContent)).toEqual(['发送到 AI 侧栏'])
    afterUiEvent(() => items[0].click())
    expect(document.querySelector('.block-menu-popup')).toBeNull()
    expect(onQuoteSelection).toHaveBeenCalledExactlyOnceWith({ from: 1, to: 8 }, 'selection')
  } finally {
    dispose()
    host.remove()
  }
})

it('applies inline formats to selected text from the context menu', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'before example after', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onQuoteSelection: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    vi.spyOn(host.querySelector('.editor-scroll')!, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 700, 240))
    const point = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    const rightClick = () => afterUiEvent(() => view.dom.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 90, clientY: 60,
    })))
    const group = () => document.querySelector('[role="group"][aria-label="行内格式"]')
    const buttons = () => Array.from(group()!.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    rightClick()
    expect(group()).toBeNull()
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 8, 15)))
    point.mockReturnValue({ pos: 9, inside: 0, affinity: 0 })
    expect(document.querySelector('.editor-selection-menu')).toBeNull()
    rightClick()
    // 「插入 ›」 leads the context menu, above the AI actions; neither shows a section heading.
    expect(Array.from(document.querySelectorAll('.block-menu-results [role="group"]'), (el) => el.getAttribute('aria-label')).slice(0, 4))
      .toEqual(['插入', 'AI', '行内格式', '链接'])
    expect(Array.from(document.querySelectorAll('.block-menu-results .block-menu-section'), (el) => el.textContent).slice(0, 2))
      .toEqual(['行内格式', '链接'])
    expect(buttons().map((button) => button.title.split(' ')[0])).toEqual(['高亮', '粗体', '斜体', '下划线', '删除线'])
    expect(buttons()[1].title).toMatch(/^粗体 (⌘B|Ctrl\+B)$/)
    afterUiEvent(() => buttons()[1].click())
    expect(mounted.toMarkdown()).toBe('before **example** after')
    expect(buttons()[1].getAttribute('aria-label')).toBe('粗体，已应用')
    afterUiEvent(() => buttons()[1].click())
    expect(mounted.toMarkdown()).toBe('before example after')
    afterUiEvent(() => buttons()[0].click())
    expect(mounted.toMarkdown()).toBe('before <mark>example</mark> after')
    afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' })))
    expect(group()).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

it('keeps AI commands out of slash search and sends only the active selection from the context menu', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const onQuoteSelection = vi.fn()
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '测试内容', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onQuoteSelection,
  }), host)
  try {
    const { view } = mounted.editor
    const end = view.state.doc.firstChild!.content.size + 1
    const point = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: end, inside: 0, affinity: 0 })
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.block-menu-results [role="option"]'))
    const quote = () => buttons().find(button => button.textContent?.includes('发送到 AI 侧栏'))!
    const rightClick = () => afterUiEvent(() => view.dom.dispatchEvent(new MouseEvent('contextmenu', {
      button: 2, bubbles: true, cancelable: true,
    })))
    rightClick()
    // AI is context-menu only; a text document is not offered the gallery.
    expect(buttons().some(button => button.textContent?.includes('画廊模式'))).toBe(false)
    const entries = buttons().filter(button => button !== quote())
      .map(button => button.textContent)
    afterUiEvent(() => quote().click())
    expect(onQuoteSelection).toHaveBeenLastCalledWith(undefined, undefined)

    view.dispatch(view.state.tr.insertText(' '))
    const from = view.state.selection.from
    afterUiEvent(() => view.someProp('handleTextInput', (input) =>
      input(view, from, from, '/', () => view.state.tr.insertText('/'))))
    expect(buttons().map(button => button.textContent)).toEqual(entries)
    afterUiEvent(() => view.dispatch(view.state.tr.insertText('标题')))
    expect(buttons().map(button => button.querySelector('kbd')?.textContent)).toEqual(['#', '##', '###', '####'])
    afterUiEvent(() => document.querySelector<HTMLButtonElement>('.block-menu-footer button')!.click())
    expect(buttons()).toHaveLength(0)

    view.dispatch(view.state.tr.delete(end, view.state.selection.from))
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 3)))
    point.mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    rightClick()
    afterUiEvent(() => quote().click())
    expect(onQuoteSelection).toHaveBeenLastCalledWith({ from: 1, to: 3 }, 'selection')

    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)))
    rightClick()
    afterUiEvent(() => quote().click())
    expect(onQuoteSelection).toHaveBeenLastCalledWith({ from: 0, to: end + 1 }, 'block')

  } finally {
    dispose()
    host.remove()
  }
})

it('keeps the sidebar action on blank-line right click and leaves the line unselected', () => {
  const host = document.body.appendChild(document.createElement('div'))
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onQuoteSelection: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    const blank = view.dom.querySelector('p')!
    const rightPress = new PointerEvent('pointerdown', {
      clientX: 37, clientY: 99, button: 2, pointerType: 'mouse', bubbles: true, cancelable: true,
    })
    afterUiEvent(() => blank.dispatchEvent(rightPress))
    const menu = document.querySelector<HTMLElement>('.block-menu-popup')!
    expect(rightPress.defaultPrevented).toBe(true)
    expect(menu.style.left).toBe('37px')
    expect(view.state.selection.empty).toBe(true)
    expect(menu.textContent).toContain('发送到 AI 侧栏')
    expect(view.dom.querySelector('[data-slash-hint]')).toBeTruthy()
    const rightClick = new MouseEvent('contextmenu', { clientX: 37, clientY: 99, button: 2, bubbles: true, cancelable: true })
    afterUiEvent(() => blank.dispatchEvent(rightClick))
    expect(rightClick.defaultPrevented).toBe(true)
    expect(document.querySelector('.block-menu-popup')).toBe(menu)
  } finally {
    dispose()
    host.remove()
  }
})

it('opens slash commands for typed slash and never from a caret placed beside existing text', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'Existing `/`，example\n\nNew ', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    view.focus()
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    const menu = () => document.querySelector('.block-menu-popup')
    const setCaret = (pos: number) => afterUiEvent(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos))))
    // Place the caret both after the existing slash and at the end of its surrounding text.
    setCaret('Existing /'.length + 1)
    setCaret(view.state.doc.firstChild!.nodeSize - 1)
    expect(menu()).toBeNull()
    setCaret(view.state.doc.content.size - 1)
    view.dispatch(view.state.tr.insertText(' '))
    const from = view.state.selection.from
    view.dispatch(view.state.tr.insertText('/table'))
    expect(menu()).toBeNull()
    view.dispatch(view.state.tr.delete(from, view.state.selection.from))
    afterUiEvent(() => view.someProp('handleTextInput', (input) => input(view, from, from, '/', () => view.state.tr.insertText('/'))))
    expect(menu()).not.toBeNull()
    expect(document.querySelector('.editor-slash-search-hint')?.textContent).toBe('输入以搜索')
    expect(view.state.doc.lastChild?.textContent).toBe('New /')
    afterUiEvent(() => view.dispatch(view.state.tr.insertText('table grid')))
    expect(document.querySelector('.editor-slash-search-hint')).toBeNull()
    expect(menu()?.querySelector('.block-menu-section')?.textContent).toBe('筛选结果')
    expect(menu()?.querySelector('[role="option"]')?.textContent).toContain('表格')
    afterUiEvent(() => view.dispatch(view.state.tr.delete(from + 1, view.state.selection.from)))
    expect(document.querySelector('.editor-slash-search-hint')).not.toBeNull()
    setCaret(1)
    expect(menu()).toBeNull()
    expect(document.querySelector('.editor-slash-search-hint')).toBeNull()
    setCaret(from + 1)
    expect(menu()).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

it.each(['keydown', 'text input'])('keeps one literal slash when the second slash arrives by %s', (source) => {
  const host = document.body.appendChild(document.createElement('div'))
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    view.focus()
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    const typeSlash = () => {
      const { from, to } = view.state.selection
      return afterUiEvent(() => view.someProp('handleTextInput', (input) =>
        input(view, from, to, '/', () => view.state.tr.insertText('/'))))
    }
    const menu = () => document.querySelector('.block-menu-popup')
    expect(typeSlash()).toBe(true)
    expect(menu()).not.toBeNull()

    if (source === 'keydown') {
      const key = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
      afterUiEvent(() => view.dom.dispatchEvent(key))
      expect(key.defaultPrevented).toBe(true)
    } else expect(typeSlash()).toBe(true)

    expect(view.state.doc.textContent).toBe('/')
    expect(menu()).toBeNull()
    expect(document.querySelector('.editor-slash-search-hint')).toBeNull()
    expect(view.state.selection.from).toBe(2)
    afterUiEvent(() => view.dispatch(view.state.tr.insertText('普通文字')))
    expect(view.state.doc.textContent).toBe('/普通文字')
    expect(menu()).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

it('keeps the slash menu open while browsing and selecting a chart', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    view.focus()
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    afterUiEvent(() => view.someProp('handleTextInput', (input) => input(view, 1, 1, '/', () => view.state.tr.insertText('/'))))
    const parent = document.querySelector('[aria-label="区块命令"]')!
    const openGroup = () => afterUiEvent(() => Array.from(parent.querySelectorAll<HTMLButtonElement>('[aria-haspopup="listbox"]'))
      .find(item => item.textContent?.includes('ECharts'))!.click())
    const menu = () => document.querySelector('[role="listbox"][aria-label="ECharts 图表"]')
    const press = (key: string) => afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
    openGroup()
    const icons = Array.from(menu()!.querySelectorAll('.block-menu-icon svg path'), (icon) => icon.getAttribute('d'))
    expect(icons).toHaveLength(chartCommands.length)
    expect(new Set(icons).size).toBe(chartCommands.length)
    expect(parent.textContent).toContain('Mermaid 图')
    expect(menu()?.textContent).not.toMatch(/Mermaid|流程图/)
    press('Escape')
    afterUiEvent(() => view.dispatch(view.state.tr.insertText('折线图')))
    openGroup()
    expect(parent.isConnected).toBe(true)
    expect(menu()?.querySelectorAll('[role="option"]')).toHaveLength(1)
    press('Escape')
    expect(parent.isConnected).toBe(true)
    expect(menu()).toBeNull()
    press('ArrowRight')
    press('Enter')
    const draft = document.querySelector<HTMLDialogElement>('dialog.rich-source-editor')!
    expect(draft.open).toBe(true)
    expect(draft.querySelector('textarea')?.value).toContain('"type": "line"')
    expect(mounted.toMarkdown()).toContain('/折线图')
    afterUiEvent(() => draft.querySelector<HTMLButtonElement>('.math-source-done')!.click())
    expect(mounted.toMarkdown()).toContain('echarts')
    expect(mounted.toMarkdown()).not.toContain('/折线图')
    expect(parent.isConnected).toBe(false)
  } finally {
    dispose()
    host.remove()
  }
})

it.each([
  ['mermaid', 'Mermaid 源码', 'flowchart LR\nA --> B', '```mermaid\nflowchart LR\nA --> B\n```'],
  ['公式', 'LaTeX 源码', 'x^2 + y^2', '$$x^2 + y^2$$'],
])('inserts %s from its source dialog and leaves the document alone on cancel', (query, label, source, result) => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  try {
    const { view } = mounted.editor
    view.focus()
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    const open = () => {
      afterUiEvent(() => view.someProp('handleTextInput', (input) =>
        input(view, 1, 1, '/', () => view.state.tr.insertText('/'))))
      afterUiEvent(() => view.dispatch(view.state.tr.insertText(query)))
      afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
      return document.querySelector<HTMLDialogElement>('dialog.math-source-editor[open]')!
    }
    const cancel = open()
    expect(cancel.getAttribute('aria-label')).toBe(label)
    cancel.querySelector('textarea')!.value = source
    afterUiEvent(() => cancel.querySelector<HTMLButtonElement>('footer button')!.click())
    expect(mounted.toMarkdown()).toBe(`/${query}`)
    afterUiEvent(() => view.dispatch(view.state.tr.delete(1, query.length + 2)))

    const dialog = open()
    dialog.querySelector('textarea')!.value = source
    afterUiEvent(() => dialog.querySelector<HTMLButtonElement>('.math-source-done')!.click())
    expect(mounted.toMarkdown()).toBe(result)
  } finally {
    dispose()
    host.remove()
  }
})

it('reads pasted image files from clipboard items and captures the insertion range', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const onInsertFiles = vi.fn()
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'text', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), onInsertFiles,
  }), host)
  try {
    const { view } = mounted.editor
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 4)))
    const file = new File(['bytes'], 'clipboard', { type: 'image/png' })
    const event = {
      clipboardData: { files: [], items: [{ kind: 'file', getAsFile: () => file }] },
    } as unknown as ClipboardEvent
    expect(view.someProp('handlePaste', (paste) => paste(view, event, view.state.selection.content()))).toBe(true)
    expect(onInsertFiles).toHaveBeenCalledWith([file], { from: 2, to: 4 })
  } finally {
    dispose()
    host.remove()
  }
})

it.each([
  ['hides the floating toolbar by default', undefined],
  ['keeps the enabled toolbar open across formatting and block conversion', true],
] as const)('%s', async (_label, showSelectionToolbar) => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: 'example', onReady: (value) => { mounted = value }, onUpdate: vi.fn(), showSelectionToolbar,
  }), host)
  const { view } = mounted.editor
  const stopMouse = enableButtonClickTolerance(document)
  const focus = vi.spyOn(view, 'hasFocus').mockReturnValue(true)
  vi.spyOn(view, 'coordsAtPos').mockImplementation((pos) =>
    pos === 1 ? { left: 20, right: 20, top: 60, bottom: 80 } : { left: 100, right: 100, top: 104, bottom: 124 })
  const menu = () => document.querySelector<HTMLElement>('.editor-selection-menu')!
  const open = () => {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 8, 1)))
    const paragraph = view.dom.querySelector('p')!
    const text = paragraph.querySelector('u')?.firstChild ?? paragraph.firstChild
    const native = vi.spyOn(window, 'getSelection').mockReturnValue({ anchorNode: text, focusNode: text, rangeCount: 1, isCollapsed: false,
      getRangeAt: () => ({ getClientRects: () => [new DOMRect(20, 60, 80, 20)] }),
    } as unknown as globalThis.Selection)
    try {
      afterUiEvent(() => paragraph.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 40, clientY: 70 })))
    } finally { native.mockRestore() }
  }
  try {
    open()
    if (!showSelectionToolbar) {
      expect(menu()).toBeNull()
      expect(view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)).toBe('example')
      return
    }
    expect(menu().textContent).not.toContain('使用 AI 编辑')
    expect(menu().textContent).not.toMatch(/评论|技能/)
    const toolbar = menu()
    vi.spyOn(host.querySelector('.editor-scroll')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 40, 650, 400))
    const underline = toolbar.querySelector<HTMLButtonElement>('[aria-label="下划线"]')!
    afterUiEvent(() => underline.click())
    expect(mounted.toMarkdown()).toBe('<u>example</u>')
    expect(menu()).toBe(toolbar)
    expect(underline.getAttribute('aria-pressed')).toBe('true')

    const bold = toolbar.querySelector<HTMLButtonElement>('[aria-label="粗体"]')!
    afterUiEvent(() => bold.click())
    expect(menu()).toBe(toolbar)
    expect(bold.getAttribute('aria-pressed')).toBe('true')
    const italic = toolbar.querySelector<HTMLButtonElement>('[aria-label="斜体"]')!
    for (const button of [italic, bold, italic, bold]) afterUiEvent(() => button.click())
    expect(bold.getAttribute('aria-pressed')).toBe('true')
    expect(italic.getAttribute('aria-pressed')).toBe('false')
    expect(mounted.editor.state.selection.anchor).toBe(8)
    expect(mounted.editor.state.selection.head).toBe(1)
    const mouse = (target: HTMLElement, type: string, x: number, y: number, timeStamp: number) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1,
        pointerType: 'mouse', button: 0, clientX: x, clientY: y, detail: type === 'click' ? 1 : 0 })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      return afterUiEvent(() => target.dispatchEvent(event))
    }
    mouse(italic, 'pointerup', 74, 93, 101)
    mouse(italic, 'click', 74, 93, 101)
    mouse(italic, 'pointerdown', 70, 90, 100)
    expect(italic.getAttribute('aria-pressed')).toBe('true')
    expect(view.dom.querySelector('em')?.textContent).toBe('example')

    open()
    afterUiEvent(() => menu().querySelector<HTMLButtonElement>('[aria-label="斜体"]')!.click())
    afterUiEvent(() => menu().querySelector<HTMLButtonElement>('[aria-label="粗体"]')!.click())
    expect(mounted.toMarkdown()).toBe('<u>example</u>')
    afterUiEvent(() => menu().querySelector<HTMLButtonElement>('[aria-label="转换区块"]')!.click())
    const blocks = menu().querySelector('[aria-label="区块类型"]')!
    expect(blocks.textContent).not.toContain('折叠')
    const heading = [...blocks.querySelectorAll('button')].find((button) => button.textContent?.includes('二级标题'))!
    afterUiEvent(() => heading.click())
    expect(view.dom.querySelector('h2')?.textContent).toBe('example')
    expect(mounted.toMarkdown()).toContain('## <u>example</u>')
  } finally {
    stopMouse()
    focus.mockRestore()
    dispose()
    host.remove()
  }
})

it('opens the explicit context menu without selecting the block or showing a drag handle', () => {
  const host = document.createElement('div')
  document.body.append(host)
  let mounted!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    showSelectionToolbar: true,
    markdown: 'first\n\nsecond', onReady: (value) => { mounted = value }, onUpdate: vi.fn(),
  }), host)
  vi.useFakeTimers()
  try {
    const { view } = mounted.editor
    const scroll = host.querySelector('.editor-scroll')!
    const toolbar = () => document.querySelector('.editor-selection-menu')
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 280, 220))
    vi.spyOn(view, 'hasFocus').mockReturnValue(true)
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    afterUiEvent(() => scroll.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 15, clientY: 35 })))
    expect(view.state.selection.empty).toBe(true)
    afterUiEvent(() => view.dom.querySelector('p')!.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerType: 'mouse', clientX: 50, clientY: 35,
    })))
    afterUiEvent(() => scroll.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 15, clientY: 35 })))
    vi.advanceTimersByTime(40)
    expect(toolbar()).toBeNull()
    afterUiEvent(() => view.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 50, clientY: 35 })))
    expect(document.querySelector('.block-menu-popup')).not.toBeNull()
    expect(view.state.selection.empty).toBe(true)
    expect(document.querySelector('.editor-block-grip')).toBeNull()
    expect(toolbar()).toBeNull()
    const escape = () => afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    escape()
    expect(document.querySelector('.block-menu-popup')).toBeNull()
    expect(view.state.selection.empty).toBe(true)
  } finally {
    vi.useRealTimers()
    dispose()
    host.remove()
  }
})

describe('createEditor', () => {
  it('selects an image once when its native click arrives before the delayed press', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('![图](assets/mountain.jpg)')
    const image = element.querySelector<HTMLImageElement>('.editor-image img')!
    Object.defineProperties(image, {
      naturalWidth: { value: 400 }, naturalHeight: { value: 200 },
    })
    image.src = 'blob:https://example.test/image'
    const tap = (type: string, timeStamp: number, detail = 1) => {
      const init = { bubbles: true, cancelable: true, detail }
      const event = type === 'click' ? new MouseEvent(type, init)
        : new PointerEvent(type, { ...init, isPrimary: true, pointerType: 'mouse', pointerId: 1 })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      afterUiEvent(() => image.dispatchEvent(event))
    }

    // The system can carry a click count across targets, even on the first click on this image.
    tap('pointerup', 120, 2)
    tap('click', 120, 2)
    image.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
    expect(handle.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(document.querySelector('dialog[open]')).toBeNull()
    tap('pointerdown', 100, 2)
    expect(document.querySelector('dialog[open]')).toBeNull()
    tap('pointerdown', 220)
    tap('pointerup', 240)
    expect(document.querySelector('dialog[open]')).toBeTruthy()
  })

  it('selects the entire image on a single click and keeps its Markdown intact', () => {
    const { handle, element, onUpdate } = mount()
    handle.loadMarkdown('![山雾](assets/mountain.jpg)')
    const image = element.querySelector('.editor-image img')!
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    expect(handle.editor.state.selection).not.toBeInstanceOf(NodeSelection)
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(handle.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(element.querySelector('.editor-image')?.classList.contains('ProseMirror-selectednode')).toBe(true)
    expect(document.querySelector('dialog')).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('leaves an image unselected from the side gutter and clears an existing selection', () => {
    const { handle, element, onUpdate } = mount()
    const source = '前文\n\n![山雾](assets/mountain.jpg)\n\n后文'
    handle.loadMarkdown(source)
    const { view } = handle.editor
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([view.state.doc.firstChild!.nodeSize]) }))
    const row = () => element.querySelector('p[data-standalone-image]')!
    const clickGutter = () => {
      for (const type of ['pointerdown', 'pointerup']) {
        afterUiEvent(() => row().dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, button: 0,
        })))
      }
    }

    clickGutter()
    expect(view.state.selection).toBeInstanceOf(TextSelection)

    afterUiEvent(() => row().querySelector('.editor-image img')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(row().querySelector('.editor-image.ProseMirror-selectednode')).toBeTruthy()

    clickGutter()
    expect(view.state.selection).toBeInstanceOf(TextSelection)
    expect(row().querySelector('.editor-image.ProseMirror-selectednode')).toBeNull()
    expect(handle.toMarkdown().trim()).toBe(source)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('reserves the image dimensions before a resized block remounts', () => {
    const { handle, element, onUpdate } = mount()
    handle.loadMarkdown('![山雾](assets/mountain.jpg)\n\n下一段')
    const { view } = handle.editor
    const original = element.querySelector('.editor-image img')!
    Object.defineProperties(original, {
      naturalWidth: { value: 1200 },
      naturalHeight: { value: 680 },
    })
    original.dispatchEvent(new Event('load'))
    const grip = element.querySelector('[data-side="right"]')!
    grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    const imageBlock = view.state.doc.firstChild!
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, imageBlock.nodeSize + 1)))
    expect(element.querySelector('.editor-image img')).toBeNull()
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0]) }))
    const next = element.querySelector('.editor-image img')!
    expect(next).not.toBe(original)
    expect(next.getAttribute('width')).toBe('1200')
    expect(next.getAttribute('height')).toBe('680')
    expect(handle.toMarkdown()).toContain('<!--onebox-image-width:85-->')
    expect(onUpdate).toHaveBeenCalledOnce()
  })

  it('keeps the selected image at its original width when dragging its body', () => {
    const { handle, element, onUpdate } = mount()
    const markdown = '![山雾](assets/mountain.jpg)\n\n后面的段落'
    handle.loadMarkdown(markdown)
    const { view } = handle.editor
    const picture = element.querySelector<HTMLElement>('.editor-image')!
    const image = picture.querySelector('img')!
    vi.spyOn(image.closest('p')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 200))
    const capture = vi.fn()
    Object.defineProperty(image, 'setPointerCapture', { value: capture })
    const pointer = (type: string, clientX: number) => image.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX,
    }))
    image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    pointer('pointerdown', 200)
    expect(image.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }))).toBe(false)
    pointer('pointermove', 250)
    expect(picture.hasAttribute('data-resizing')).toBe(false)
    expect(picture.querySelector('.editor-image-controls')?.textContent).toBe('80%')
    pointer('pointerup', 250)
    expect(capture).not.toHaveBeenCalled()
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    expect(handle.toMarkdown()).toBe(markdown)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('opens a loaded image in the expanded preview without changing its saved width', () => {
    const { handle, element, onUpdate } = mount()
    const markdown = '![山雾](assets/mountain.jpg)'
    handle.loadMarkdown(markdown)
    const wrapper = element.querySelector<HTMLElement>('.editor-image')!
    const image = wrapper.querySelector('img')!
    Object.defineProperties(image, { naturalWidth: { value: 1200 }, naturalHeight: { value: 680 } })
    image.src = 'http://localhost/assets/mountain.jpg'
    image.dispatchEvent(new Event('load'))

    expect(afterUiEvent(() => image.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, button: 0,
    })))).toBe(false)
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(handle.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(document.querySelector('dialog[open]')).toBeNull()
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    const preview = document.querySelector('dialog')!
    expect(preview.querySelector('img')?.alt).toBe('山雾')
    expect(preview.open).toBe(true)
    preview.querySelector<HTMLButtonElement>('[aria-label="关闭放大预览"]')!.click()

    expect(document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(handle.editor.view.dom)
    expect(handle.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(wrapper.classList.contains('ProseMirror-selectednode')).toBe(true)
    expect(wrapper.style.getPropertyValue('--editor-image-width')).toBe('80%')
    expect(handle.toMarkdown()).toBe(markdown)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('displays a read-only image width that follows handle adjustments', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('![山雾](assets/mountain.jpg)<!--onebox-image-width:47-->')
    const wrapper = element.querySelector<HTMLElement>('.editor-image')!
    afterUiEvent(() => wrapper.querySelector('img')!.click())
    const badge = wrapper.querySelector<HTMLElement>('.editor-image-controls')!
    expect(badge.textContent).toBe('47%')
    afterUiEvent(() => badge.click())
    expect(badge.querySelector('input, button')).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()
    afterUiEvent(() => wrapper.querySelector('[data-side="right"]')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })))
    expect(badge.textContent).toBe('52%')
  })

  it.each([
    ['mermaid', 'flowchart LR\nA --> B'],
    ['echarts', '{"series":[]}'],
  ])('resizes %s from either edge and saves one undoable scale change', async (kind, source) => {
    const { handle, element, onUpdate } = mount()
    const fence = (scale = '') => `~~~${kind}${scale}\n${source}\n~~~`
    handle.loadMarkdown(fence())
    const { view } = handle.editor
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0]) }))
    const frame = element.querySelector<HTMLElement>('.code-frame')!
    const surface = frame.querySelector<HTMLElement>('.chart-surface')!
    afterUiEvent(() => surface.querySelector('.rich-preview')!.dispatchEvent(new MouseEvent('click', { detail: 1 })))
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    expect(surface.querySelector('.code-toolbar')).not.toBeNull()
    const right = surface.querySelector<HTMLButtonElement>('[data-side="right"]')!
    const left = surface.querySelector<HTMLButtonElement>('[data-side="left"]')!
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 200))
    Object.defineProperty(right, 'setPointerCapture', { value: vi.fn() })
    afterUiEvent(() => right.dispatchEvent(new MouseEvent('mousemove', { clientX: 400, bubbles: true })))
    afterUiEvent(() => right.dispatchEvent(new MouseEvent('mousemove', { clientX: 394, buttons: 1, bubbles: true })))
    await new Promise(requestAnimationFrame)
    expect(frame.style.getPropertyValue('--chart-scale')).toBe('0.97')
    afterUiEvent(() => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 360, buttons: 1 })))
    await new Promise(requestAnimationFrame)
    expect(frame.style.getPropertyValue('--chart-scale')).toBe('0.8')
    expect(onUpdate).not.toHaveBeenCalled()
    afterUiEvent(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: 360 })))
    expect(handle.toMarkdown()).toContain(`${kind} onebox-scale=80`)
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(element.querySelector('.chart-surface')).toBe(surface)

    expect(handle.editor.commands.undo()).toBe(true)
    expect(frame.style.getPropertyValue('--chart-scale')).toBe('1')
    expect(handle.editor.commands.redo()).toBe(true)
    expect(frame.style.getPropertyValue('--chart-scale')).toBe('0.8')
    afterUiEvent(() => left.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })))
    expect(frame.style.getPropertyValue('--chart-scale')).toBe('1')
    expect(handle.toMarkdown()).not.toContain('onebox-scale')
    handle.loadMarkdown(fence(' onebox-scale=80'))
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0]) }))
    expect(element.querySelector<HTMLElement>('.code-frame')?.style.getPropertyValue('--chart-scale')).toBe('0.8')
  })

  it('keeps an inline image in its paragraph when changing or resetting its width', () => {
    const { handle, element } = mount()
    const original = '前 ![图](assets/mountain.jpg) 后'
    handle.loadMarkdown(original)
    const image = element.querySelector('.editor-image img')!
    afterUiEvent(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    const grip = element.querySelector<HTMLButtonElement>('.editor-image-resize[data-side="right"]')!
    afterUiEvent(() => grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })))
    expect(handle.toMarkdown()).toBe('前 ![图](assets/mountain.jpg)<!--onebox-image-width:100--> 后')
    afterUiEvent(() => grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })))
    expect(handle.toMarkdown()).toBe(original)
  })

  it.each([
    ['right', -50, 0], ['left', 50, 0], ['top', 0, 50], ['bottom', 0, -50],
    ['top-left', 50, 50], ['top-right', -50, 50], ['bottom-left', 50, -50], ['bottom-right', -50, -50],
  ] as const)('resizes a standalone image from its %s edge and stores one undoable width change', async (side, dx, dy) => {
    const { handle, element, onUpdate } = mount()
    handle.loadMarkdown('![山雾](assets/mountain.jpg)')
    const paragraph = element.querySelector('p[data-standalone-image]')!
    const image = paragraph.querySelector<HTMLElement>('.editor-image')!
    afterUiEvent(() => image.querySelector<HTMLImageElement>('img')!.click())
    const grip = image.querySelector<HTMLButtonElement>(`[data-side="${side}"]`)!
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 200))
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(25, 0, 450, 225))
    Object.defineProperty(grip, 'setPointerCapture', { value: vi.fn() })
    const drag = (type: string, x: number, y: number) => afterUiEvent(() => grip.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, cancelable: true, bubbles: true,
    })))
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('80%')
    drag('pointerdown', 100, 100)
    drag('pointermove', 100 + dx / 2, 100 + dy / 2)
    drag('pointermove', 100 + dx, 100 + dy)
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('80%')
    await new Promise(requestAnimationFrame)
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('60%')
    expect(image.querySelector('.editor-image-controls')?.textContent).toBe('60%')
    expect(onUpdate).not.toHaveBeenCalled()
    drag('pointerup', 100 + dx, 100 + dy)
    expect(handle.toMarkdown()).toBe('![山雾](assets/mountain.jpg)<!--onebox-image-width:60-->')
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(handle.editor.commands.undo()).toBe(true)
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('80%')
    expect(handle.toMarkdown()).toBe('![山雾](assets/mountain.jpg)')
    expect(handle.editor.commands.redo()).toBe(true)
    const leftGrip = image.querySelector<HTMLButtonElement>('[data-side="left"]')!
    afterUiEvent(() => leftGrip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })))
    expect(handle.toMarkdown()).toBe('![山雾](assets/mountain.jpg)')
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('80%')
    expect(handle.editor.commands.undo()).toBe(true)
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('60%')
  })

  it.each([false, true])('resets a resized image from two trackpad taps without a dblclick (release first=%s)', (releaseFirst) => {
    const disableClickTolerance = enableButtonClickTolerance(document)
    const { handle, element, onUpdate } = mount()
    const markdown = '![山雾](assets/mountain.jpg)'
    handle.loadMarkdown(markdown + '<!--onebox-image-width:55-->')
    const paragraph = element.querySelector('p[data-standalone-image]')!
    const image = paragraph.querySelector<HTMLElement>('.editor-image')!
    const grip = image.querySelector<HTMLButtonElement>('[data-side="right"]')!
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 200))
    const capture = vi.fn()
    Object.defineProperty(grip, 'setPointerCapture', { value: capture })
    const tap = (x: number, time: number) => {
      for (const type of releaseFirst ? ['pointerup', 'pointerdown'] : ['pointerdown', 'pointerup']) {
        const down = type === 'pointerdown'
        const event = new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true,
          pointerType: 'mouse', pointerId: 1, button: 0, buttons: down ? 1 : 0, clientX: x + Number(!down) })
        Object.defineProperty(event, 'timeStamp', { value: time + Number(!down) })
        afterUiEvent(() => grip.dispatchEvent(event))
      }
    }
    try {
      tap(385, 100)
      expect(image.style.getPropertyValue('--editor-image-width')).toBe('55%')
      expect(onUpdate).not.toHaveBeenCalled()
      tap(388, 260)
      expect(handle.toMarkdown()).toBe(markdown)
      expect(image.style.getPropertyValue('--editor-image-width')).toBe('80%')
      expect(image.hasAttribute('data-resizing')).toBe(false)
      expect(capture).toHaveBeenCalledTimes(releaseFirst ? 0 : 2)
      expect(onUpdate).toHaveBeenCalledOnce()
      expect(handle.editor.commands.undo()).toBe(true)
      expect(image.style.getPropertyValue('--editor-image-width')).toBe('55%')
    } finally {
      disableClickTolerance()
    }
  })

  it.each(['missing capture', 'mouse events', 'held move after reversed tap'])('resizes outside the left grip with %s', async (gesture) => {
    const { handle, element, onUpdate } = mount()
    handle.loadMarkdown('![图](image.png)<!--onebox-image-width:50-->')
    const image = element.querySelector<HTMLElement>('.editor-image')!
    const grip = image.querySelector<HTMLButtonElement>('[data-side="left"]')!
    vi.spyOn(image.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 200))
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(25, 0, 450, 225))
    Object.defineProperty(grip, 'setPointerCapture', { value: () => { throw new DOMException('', 'NotFoundError') } })
    const send = (target: EventTarget, type: string, x: number, time: number, buttons: number) => {
      const init = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons, clientX: x, bubbles: true, cancelable: true }
      const event = type.startsWith('pointer') ? new PointerEvent(type, init) : new MouseEvent(type, init)
      Object.defineProperty(event, 'timeStamp', { value: time })
      afterUiEvent(() => target.dispatchEvent(event))
    }
    if (gesture === 'held move after reversed tap') {
      send(grip, 'pointerup', 125, 101, 0)
      send(grip, 'pointerdown', 125, 100, 1)
      send(grip, 'pointermove', 125, 150, 0)
      expect(image.hasAttribute('data-resizing')).toBe(false)
      send(grip, 'pointermove', 125, 200, 1)
    } else {
      send(grip, gesture === 'mouse events' ? 'mousedown' : 'pointerdown', 125, 200, 1)
    }
    send(document.body, 'mousemove', 105, 210, 1)
    await new Promise(requestAnimationFrame)
    expect(image.style.getPropertyValue('--editor-image-width')).toBe('58%')
    send(document.body, 'mouseup', 100, 220, 0)
    expect(handle.toMarkdown()).toContain('onebox-image-width:60')
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(image.hasAttribute('data-resizing')).toBe(false)
  })

  it('renders existing fold markup expanded and preserves it when saving', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('> [!NOTE]-\n>\n> ## 旧标题\n>\n> 旧正文')
    const quote = element.querySelector('blockquote')!
    expect(quote.querySelector('h2')?.textContent).toBe('旧标题')
    expect(quote.querySelector('p')?.textContent).toBe('旧正文')
    expect(element.querySelector('button[aria-expanded]')).toBeNull()
    expect(handle.toMarkdown()).toContain('> [!NOTE]-')
  })

  it('loads markdown and serializes it back', () => {
    const { handle } = mount()
    expect(handle.toMarkdown()).toContain('# 标题')
    expect(handle.toMarkdown()).toContain('**粗体**')
  })

  it('loads a different file without marking it dirty or keeping the former file in undo history', () => {
    const { handle, onUpdate } = mount()
    handle.editor.commands.insertContent('编辑')
    expect(onUpdate).toHaveBeenCalledOnce()

    handle.loadMarkdown('## 换掉了\n')
    expect(handle.toMarkdown()).toBe('## 换掉了')
    expect(handle.editor.commands.undo()).toBe(false)
    expect(onUpdate).toHaveBeenCalledOnce()
  })

  it('renders one wrapper per top-level block', () => {
    const { element } = mount()
    expect(element.querySelectorAll('.onebox-block')).toHaveLength(3)
    expect(element.querySelector('.onebox-block-content')?.tagName).toBe('H1')
  })

  it('places the caret from the right page gutter without changing document content', () => {
    const { handle, onUpdate } = mount()
    const view = handle.editor.view
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 200))
    const posAtCoords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    clickEditorGutter(255, 35)
    expect(posAtCoords).toHaveBeenCalledWith({ left: 239, top: 35 })
    expect(view.state.selection.head).toBe(2)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('selects a short line when a leftward drag runs past its start into the page gutter', () => {
    const { handle } = mount()
    handle.loadMarkdown('https://nsh.dev/')
    const { view } = handle.editor
    const end = view.state.doc.firstChild!.nodeSize - 1
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 600, 200))
    // Text spans x 40–180: left of 110 is the start of the line, right of it the end.
    const posAtCoords = vi.spyOn(view, 'posAtCoords').mockImplementation(({ left }) => ({ pos: left < 110 ? 1 : end, inside: -1, affinity: 0 }))
    const send = (type: string, clientX: number, buttons: number) => {
      const options = { bubbles: true, cancelable: true, button: 0, buttons, clientX, clientY: 35, detail: 1 }
      afterUiEvent(() => scrollRoot!.dispatchEvent(type.startsWith('pointer')
        ? new PointerEvent(type, { ...options, isPrimary: true, pointerType: 'mouse', pointerId: 1 })
        : new MouseEvent(type, options)))
    }
    // The drag starts in the right page margin, beyond the end of the line.
    send('pointerdown', 700, 1)
    send('mousedown', 700, 1)
    // Past the left edge of the page: x = 10.
    send('pointermove', 10, 1)
    send('pointerup', 10, 0)
    send('mouseup', 10, 0)
    expect(posAtCoords).not.toHaveBeenCalledWith(expect.objectContaining({ left: 340 }))
    const { from, to } = view.state.selection
    expect(view.state.doc.textBetween(from, to)).toBe('https://nsh.dev/')
  })

  it('lets a gutter press become a text selection before placing a caret', () => {
    const { handle } = mount()
    handle.loadMarkdown('- [ ] first\n- [ ] second')
    const { view } = handle.editor
    const [first, second] = Array.from(view.dom.querySelectorAll('li p'))
    const gutter = scrollRoot!
    const press = new MouseEvent('mousedown', { clientX: 250, clientY: 80, bubbles: true, cancelable: true })
    expect(afterUiEvent(() => gutter.dispatchEvent(press))).toBe(true)
    const native = document.getSelection()!
    const range = document.createRange()
    range.setStart(first.firstChild!, 0)
    range.setEnd(second.firstChild!, 3)
    native.removeAllRanges()
    native.addRange(range)
    try {
      afterUiEvent(() => gutter.dispatchEvent(new MouseEvent('mouseup', { clientX: 253, clientY: 80, bubbles: true, cancelable: true })))
      expect(native.isCollapsed).toBe(false)
    } finally { native.removeAllRanges() }
  })

  it.each([false, true])('keeps a new task drag active when the preceding tap is late (early pointerup=%s)', (earlyPointerUp) => {
    const { handle } = mount()
    handle.loadMarkdown('- [ ] first\n- [ ] second')
    const { view } = handle.editor
    const [first, second] = Array.from(view.dom.querySelectorAll('li p'))
    const send = (type: string, timeStamp: number, target: Element, clientY = 35) => {
      const options = { bubbles: true, cancelable: true, button: 0, clientX: 90, clientY, detail: 1 }
      const event = type.startsWith('pointer')
        ? new PointerEvent(type, { ...options, isPrimary: true, pointerType: 'mouse', pointerId: 1 })
        : new MouseEvent(type, options)
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      afterUiEvent(() => target.dispatchEvent(event))
      return event
    }
    send('pointerdown', 100, first)
    send('mousedown', 100, first)
    if (earlyPointerUp) send('pointerup', 101, first)
    send('pointerdown', 160, first)
    send('mousedown', 160, first)
    if (!earlyPointerUp) expect(send('pointerup', 101, first).defaultPrevented).toBe(true)
    expect(send('mouseup', 101, first).defaultPrevented).toBe(true)
    expect(send('click', 101, first).defaultPrevented).toBe(true)
    send('pointermove', 170, second, 75)
    const { doc } = view.state
    const range = TextSelection.create(doc, view.posAtDOM(first, 0), view.posAtDOM(second, 0) + 3)
    view.dispatch(view.state.tr.setSelection(range))
    send('pointerup', 180, second, 75)
    send('mouseup', 180, second, 75)
    expect(view.state.selection.eq(range)).toBe(true)
  })

  it('uses the clicked task line end when WebKit maps its right-hand whitespace to the line start', () => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('- [ ] first\n- [ ] second')
    const { view } = handle.editor
    const paragraph = view.dom.querySelectorAll('li p')[1]
    const start = view.posAtDOM(paragraph, 0)
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(paragraph)
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 120, right: 120, top: 70, bottom: 90 })
    try {
      const event = new MouseEvent('mouseup', { clientX: 170, clientY: 80, bubbles: true })
      expect(view.someProp('handleClick', (click) => click(view, start, event))).toBe(true)
      expect(view.state.selection.from).toBe(start + 'second'.length)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally { vi.mocked(document.elementFromPoint).mockRestore() }
  })

  it.each([0, 1])('extends a backward text selection from task line-end whitespace (buttons=%s)', (buttons) => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('- [ ] first\n- [ ] second')
    const { view } = handle.editor
    const [first, last] = Array.from(view.dom.querySelectorAll('li p'))
    const anchor = view.posAtDOM(last, 0) + 'second'.length
    const head = view.posAtDOM(first, 0) + 2
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, head)))
    const hit = vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => y >= 70 ? last : null)
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 120, right: 120, top: 72, bottom: 90 })
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: head, inside: 0, affinity: 0 })
    const send = (type: string, x: number, y: number, target: Element, held: number) =>
      afterUiEvent(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true,
        pointerType: 'mouse', pointerId: 1, button: 0, buttons: held, clientX: x, clientY: y })))
    try {
      send('pointerdown', 160, 80, last, buttons)
      send('pointerup', 160, 80, last, 0)
      expect(view.state.selection.head).toBe(anchor)
      send('pointerdown', 160, 80, last, buttons)
      if (!buttons) afterUiEvent(() => last.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 160, clientY: 80 })))
      send('pointermove', 155, 80, last, buttons)
      expect(view.state.selection.empty).toBe(true)
      send('pointermove', 80, 40, first, buttons)
      expect(view.state.selection.anchor).toBe(anchor)
      expect(view.state.selection.head).toBe(head)
      send('pointerup', 80, 40, first, 0)
      afterUiEvent(() => first.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 80, clientY: 40 })))
      expect(view.state.selection.anchor).toBe(anchor)
      expect(view.state.selection.head).toBe(head)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally { hit.mockRestore() }
  })

  it.each(['mouse movement', 'mouse only', 'pointer only', 'page margin'])('can select again immediately after collapsing a task range (%s)', (stream) => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('- [ ] 第一行待办\n- [ ] 第二行待办')
    const { view } = handle.editor
    const [first, last] = Array.from(view.dom.querySelectorAll('li p'))
    const anchor = view.posAtDOM(last, 0) + last.textContent!.length
    const head = view.posAtDOM(first, 0) + 2
    const margin = stream === 'page margin'
    const start = margin ? scrollRoot! : last
    const x = margin ? 260 : 180
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 120, right: 120, top: 72, bottom: 90 })
    vi.spyOn(view, 'posAtCoords').mockImplementation(({ top }) => ({ pos: top < 70 ? head : anchor, inside: 0, affinity: 0 }))
    const hit = vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => y >= 70 ? start : null)
    const send = (type: string, target: Element, clientX: number, clientY: number) => {
      const init = { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX, clientY, detail: 1 }
      const event = type.startsWith('pointer')
        ? new PointerEvent(type, { ...init, pointerId: 1, isPrimary: true, pointerType: 'mouse' })
        : new MouseEvent(type, init)
      afterUiEvent(() => target.dispatchEvent(event))
    }
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, head, anchor)))
      send('pointerdown', start, x, 80)
      send('pointerup', start, x, 80)
      expect(view.state.selection.empty).toBe(true)
      expect(view.state.selection.head).toBe(anchor)
      if (stream !== 'mouse only') send('pointerdown', start, x, 80)
      if (stream !== 'pointer only') send('mousedown', start, x, 80)
      const move = stream === 'pointer only' ? 'pointermove' : 'mousemove'
      send(move, start, x - 3, 80)
      expect(view.state.selection.empty).toBe(true)
      send(move, first, 80, 40)
      expect(view.state.selection.anchor).toBe(anchor)
      expect(view.state.selection.head).toBe(head)
      if (stream !== 'mouse only') send('pointerup', first, 80, 40)
      send('mouseup', first, 80, 40)
      send('click', first, 80, 40)
      send('mousemove', last, x, 80)
      expect(view.state.selection.anchor).toBe(anchor)
      expect(view.state.selection.head).toBe(head)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally { hit.mockRestore() }
  })

  it.each([false, true])('drags forward from task text after a tap (native selection=%s)', (nativeSelection) => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('- [ ] 打开 Word 或 PowerPoint，验证右侧直接显示分页预览。\n- [ ] 打开多页 PDF\n- [ ] 确认滚动与保存正常。')
    const { view } = handle.editor
    const [first, , last] = Array.from(view.dom.querySelectorAll('li p'))
    const anchorOffset = first.textContent!.indexOf('验证') + 1
    const headOffset = last.textContent!.indexOf('保存') + 1
    const anchor = view.posAtDOM(first, 0) + anchorOffset
    const head = view.posAtDOM(last, 0) + headOffset
    const native = TextSelection.create(view.state.doc, anchor, head - 1)
    const hit = vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => y < 50 ? first : last)
    const rects = vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      return [new DOMRect(30, first.contains(this.startContainer) ? 20 : 70, 200, 20)] as unknown as DOMRectList
    })
    vi.spyOn(view, 'coordsAtPos').mockImplementation((pos) => ({ left: 230, right: 230,
      top: pos < head ? 20 : 70, bottom: pos < head ? 40 : 90 }))
    const previous = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint')
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: (_x: number, y: number) =>
      y < 50 ? { offsetNode: first.firstChild, offset: anchorOffset } : { offsetNode: last.firstChild, offset: headOffset } })
    const send = (type: string, row: Element, clientX: number, clientY: number) =>
      afterUiEvent(() => row.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
        pointerType: 'mouse', isPrimary: true, pointerId: 1, buttons: 0, clientX, clientY })))
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor - 5, head)))
      send('pointerdown', first, 130, 30)
      send('pointerup', first, 130, 30)
      expect(view.state.selection.head).toBe(anchor)
      expect(view.state.selection.empty).toBe(true)

      send('pointerdown', first, 130, 30)
      send('pointermove', first, 133, 30)
      expect(view.state.selection.empty).toBe(true)
      if (nativeSelection) view.dispatch(view.state.tr.setSelection(native))
      send('pointermove', last, 180, 80)
      expect(view.state.selection.anchor).toBe(anchor)
      expect(view.state.selection.head).toBe(nativeSelection ? native.head : head)
      send('pointerup', last, 180, 80)
      expect(view.state.selection.head).toBe(nativeSelection ? native.head : head)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally {
      if (previous) Object.defineProperty(document, 'caretPositionFromPoint', previous)
      else Reflect.deleteProperty(document, 'caretPositionFromPoint')
      hit.mockRestore()
      rects.mockRestore()
    }
  })

  it('starts a new text drag on the first held move following a reversed trackpad tap', () => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('一段正文用于测试反复选择和点击')
    const view = handle.editor.view
    const row = view.dom.querySelector('p')!
    const hit = vi.spyOn(view, 'posAtCoords').mockImplementation(({ left }) => ({ pos: left < 490 ? 3 : left < 700 ? 7 : 12, inside: 0, affinity: 0 }))
    const send = (type: string, x: number, time: number, buttons: number) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse',
        pointerId: 1, isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons, clientX: x, clientY: 40 })
      Object.defineProperty(event, 'timeStamp', { value: time })
      afterUiEvent(() => row.dispatchEvent(event))
    }
    try {
      for (let round = 0; round < 5; round++) {
        const time = round * 3000
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, 12)))
        send('pointerup', 684, time + 619, 0)
        // Compatibility mouseup can collapse the selection before the delayed down.
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7)))
        send('pointerdown', 684, time + 618, 0)
        send('pointermove', 762, time + 955, 0)
        expect(view.state.selection.empty).toBe(true)
        send('pointermove', 762, time + 1152, 1)
        send('pointermove', 760, time + 1160, 1)
        expect(view.state.selection.empty).toBe(true)
        send('pointermove', 484, time + 1600, 1)
        expect([view.state.selection.anchor, view.state.selection.head]).toEqual([12, 3])
        send('pointerup', 484, time + 1800, 0)
        send('pointermove', 684, time + 1900, 0)
        expect([view.state.selection.anchor, view.state.selection.head]).toEqual([12, 3])
      }
      expect(onUpdate).not.toHaveBeenCalled()
    } finally { hit.mockRestore() }
  })

  describe('text of a task', () => {
    const setup = (outside = false) => {
      const { handle, onUpdate } = mount()
      handle.loadMarkdown('- [ ] first\n- [ ] second')
      const { view } = handle.editor
      const box = view.dom.querySelectorAll<HTMLElement>('[data-task-toggle]')[1]
      const text = view.dom.querySelectorAll('li p')[1]
      const from = view.posAtDOM(text, 0)
      // Every 10px from 100 on is a character of the second task.
      const hit = vi.spyOn(view, 'posAtCoords').mockImplementation(({ left }) => ({ pos: from + Math.max(0, Math.min(6, Math.round((left - 100) / 10))), inside: 0, affinity: 0 }))
      const elsewhere = outside ? document.body.appendChild(document.createElement('button')) : box
      let time = 1000
      const send = (type: string, target: Element, x: number, buttons = type === 'pointermove' || type === 'mousemove' ? 1 : 0, at = time += 20) => {
        const options = { bubbles: true, cancelable: true, button: type.endsWith('move') && type.startsWith('pointer') ? -1 : 0, buttons, clientX: x, clientY: 40, detail: 1 }
        const event = type.startsWith('pointer') ? new PointerEvent(type, { ...options, pointerType: 'mouse', pointerId: 1, isPrimary: true }) : new MouseEvent(type, options)
        Object.defineProperty(event, 'timeStamp', { value: at })
        afterUiEvent(() => target.dispatchEvent(event))
        return event
      }
      const selected = () => view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)
      const checked = () => [...view.dom.querySelectorAll('li')].map(item => item.dataset.checked)
      return { view, box, text, elsewhere, send, selected, checked, onUpdate, later: () => { time += 2000 }, clock: () => time, done: () => { hit.mockRestore(); if (outside) elsewhere.remove() } }
    }

    it('is selected by a drag that begins on the checkbox, which a tap still ticks', () => {
      const { box, text, send, selected, checked, done } = setup()
      try {
        send('pointerdown', box, 90); send('mousedown', box, 90)
        send('pointermove', box, 94); send('mousemove', box, 94)
        expect(selected()).toBe('')
        for (const x of [110, 130, 160]) { send('pointermove', text, x); send('mousemove', text, x) }
        expect(selected()).toBe('second')
        send('pointerup', text, 160); send('mouseup', text, 160)
        // WebKit clicks the box although the button was let go elsewhere.
        send('click', box, 160)
        expect([selected(), checked()]).toEqual(['second', ['false', 'false']])
        send('pointerdown', box, 90); send('mousedown', box, 90)
        send('pointerup', box, 90); send('mouseup', box, 90)
        send('click', box, 90)
        expect(checked()).toEqual(['false', 'true'])
      } finally { done() }
    })

    it.each(['never arrives', 'comes during the drag', 'comes after the release'])('is selected by the very first drag when its press %s', when => {
      const { text, send, selected, clock, done } = setup()
      try {
        for (let round = 0; round < 2; round++) {
          send('pointermove', text, 100, 0)
          const press = clock() + 10
          send('pointermove', text, 108)
          send('pointermove', text, 120)
          if (when === 'comes during the drag') expect(send('pointerdown', text, 100, 1, press).defaultPrevented).toBe(true)
          for (const x of [140, 160]) send('pointermove', text, x)
          expect(selected()).toBe('second')
          send('pointerup', text, 160)
          if (when === 'comes after the release') expect(send('pointerdown', text, 100, 1, press).defaultPrevented).toBe(true)
          send('pointermove', text, 110, 0)
          expect(selected()).toBe('second')
        }
      } finally { done() }
    })

    it('begins at the late press when nothing else tells where the pointer was', () => {
      const { text, send, selected, clock, done } = setup()
      try {
        const press = clock() + 5
        for (const x of [115, 130]) send('pointermove', text, x)
        send('pointerdown', text, 100, 1, press)
        send('pointermove', text, 160)
        expect(selected()).toBe('second')
      } finally { done() }
    })

    it('is left alone by what is dragged across it from elsewhere', () => {
      const { text, elsewhere, send, selected, later, done } = setup(true)
      try {
        // Its press was seen outside.
        send('pointerdown', elsewhere, 20)
        for (const x of [100, 130, 160]) send('pointermove', text, x)
        send('pointerup', text, 160)
        expect(selected()).toBe('')
        // It was not, but the pointer rested far away.
        later()
        send('pointermove', elsewhere, 20, 0)
        for (const x of [100, 130, 160]) send('pointermove', text, x)
        send('pointerup', text, 160)
        expect(selected()).toBe('')
      } finally { done() }
    })

    it.each([['the checkbox', false], ['a button outside the editor', true]] as const)('is selected after a reversed trackpad tap on %s', (_name, outside) => {
      const { view, box, text, elsewhere, send, selected, later, clock, done } = setup(outside)
      try {
        for (const start of [{ target: text, x: 100 }, { target: box, x: 90 }]) {
          later()
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)))
          const up = clock() + 20
          send('pointerup', elsewhere, 90, 0, up)
          // A control answers the late press by itself.
          elsewhere.addEventListener('pointerdown', event => event.preventDefault(), { once: true })
          send('pointerdown', elsewhere, 90, 1, up - 15)
          // Moving on without holding selects nothing.
          send('pointermove', text, 130, 0)
          expect(selected()).toBe('')
          later()
          send('pointermove', start.target, start.x, 0)
          // No press arrives for the drag, only movements with the button held.
          send('pointermove', start.target, start.x)
          for (const x of [120, 140, 160]) send('pointermove', text, x)
          send('pointerup', text, 160)
          expect(selected()).toBe('second')
          send('pointermove', text, 110, 0)
          expect(selected()).toBe('second')
        }
      } finally { done() }
    })
  })

  it.each([false, true])('does not select on hover after a trackpad tap on a menu that closed (pointerdown suppresses mousedown: %s)', suppressed => {
    const { handle } = mount()
    handle.loadMarkdown('- first item\n- second item')
    const { view } = handle.editor
    const row = view.dom.querySelector('p')!
    const hit = vi.spyOn(view, 'posAtCoords').mockImplementation(({ left }) => ({ pos: left < 490 ? 3 : left < 700 ? 7 : 12, inside: 0, affinity: 0 }))
    const menu = document.body.appendChild(document.createElement('button'))
    // Recorded in the app: the release closes the menu, and only then the press arrives, on the text below it.
    const send = (target: Element, type: string, x: number, time: number, buttons = 0) => {
      const options = { bubbles: true, cancelable: true, button: type === 'pointermove' ? -1 : 0, buttons, clientX: x, clientY: 40, detail: type.endsWith('move') ? 0 : 1 }
      const event = type.startsWith('pointer') ? new PointerEvent(type, { ...options, pointerType: 'mouse', pointerId: 1, isPrimary: true }) : new MouseEvent(type, options)
      Object.defineProperty(event, 'timeStamp', { value: time })
      afterUiEvent(() => target.dispatchEvent(event))
      return event
    }
    try {
      for (let round = 0; round < 3; round++) {
        const time = 5000 + round * 3000
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)))
        document.body.append(menu)
        send(menu, 'pointerup', 587, time + 169)
        menu.remove()
        expect(send(row, 'pointerdown', 587, time + 168).defaultPrevented).toBe(true)
        if (!suppressed) expect(send(row, 'mousedown', 587, time + 168).defaultPrevented).toBe(true)
        for (const [index, x] of [586, 560, 500, 440, 720].entries()) {
          send(row, 'pointermove', x, time + 976 + index * 10)
          send(row, 'mousemove', x, time + 976 + index * 10)
          expect(view.state.selection.empty).toBe(true)
        }
        // A drag right after it still selects.
        send(row, 'pointerdown', 720, time + 1500, 1)
        send(row, 'mousedown', 720, time + 1500, 1)
        for (const [index, x] of [700, 600, 480].entries()) {
          send(row, 'pointermove', x, time + 1510 + index * 10, 1)
          send(row, 'mousemove', x, time + 1510 + index * 10, 1)
        }
        send(row, 'pointerup', 480, time + 1600)
        send(row, 'mouseup', 480, time + 1600)
        expect([view.state.selection.anchor, view.state.selection.head]).toEqual([12, 3])
      }
    } finally { menu.remove(); hit.mockRestore() }
  })

  it('marks the blocks of lists, whose spacing depends on the list before', () => {
    const { handle } = mount()
    handle.loadMarkdown('- one\n\n1. two\n\n- [ ] three\n\ntext')
    const blocks = [...handle.editor.view.dom.querySelectorAll<HTMLElement>('.onebox-block')]
    expect(blocks.slice(0, 4).map(block => block.dataset.list)).toEqual(['', '', '', undefined])
  })

  it('keeps the horizontal click position when a task padding hit is reported at the line start', () => {
    const { handle } = mount()
    handle.loadMarkdown('- [ ] previous\n- [ ] 播放音视频，重新播放。')
    const { view } = handle.editor
    const paragraph = view.dom.querySelectorAll('li p')[1]
    const start = view.posAtDOM(paragraph, 0)
    const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(paragraph.closest('li'))
    const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(70, 83, 130, 20)] as unknown as DOMRectList)
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 200, right: 200, top: 83, bottom: 103 })
    const native = vi.fn(() => ({ offsetNode: paragraph.firstChild, offset: 7 }))
    const previous = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint')
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: native })
    try {
      const click = new MouseEvent('mouseup', { clientX: 150, clientY: 80, bubbles: true })
      expect(view.someProp('handleClick', (handleClick) => handleClick(view, start, click))).toBe(true)
      expect(native).toHaveBeenCalledWith(150, 93)
      expect(view.state.selection.from).toBe(start + 7)
    } finally {
      if (previous) Object.defineProperty(document, 'caretPositionFromPoint', previous)
      else Reflect.deleteProperty(document, 'caretPositionFromPoint')
      hit.mockRestore()
      rects.mockRestore()
    }
  })

  it.each(['row end', 'page gutter'])('clears a task text selection from a light tap at the %s', (target) => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('- [ ] first\n- [ ] second\n\n## Next heading')
    const { view } = handle.editor
    const [first, second] = Array.from(view.dom.querySelectorAll('li p'))
    const start = view.posAtDOM(first, 0)
    const end = view.posAtDOM(second, 0) + 'second'.length
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start, end - 1)))
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 160))
    const hit = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: end, inside: -1, affinity: 0 })
    const gutter = target === 'page gutter'
    const surface = gutter ? scrollRoot! : second
    const x = gutter ? 260 : 210
    const send = (type: string, timeStamp: number, clientX: number) => {
      const event = new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 0,
        clientX, clientY: 80,
      })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      afterUiEvent(() => surface.dispatchEvent(event))
    }
    send('pointerup', 101, x + 3)
    send('pointerdown', 100, x)
    expect(hit).toHaveBeenCalledWith({ left: gutter ? 239 : 213, top: 80 })
    expect(view.state.selection.empty).toBe(true)
    expect(view.state.selection.from).toBe(end)
    expect(view.dom.hasAttribute('data-list-text-highlights')).toBe(false)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('keeps gutter double-click and drag from selecting entire blocks', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('first\n\nsecond')
    const view = handle.editor.view
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 })
    const gutter = scrollRoot!
    afterUiEvent(() => gutter.dispatchEvent(new MouseEvent('mousedown', { clientX: 15, clientY: 35, bubbles: true, cancelable: true })))
    afterUiEvent(() => gutter.dispatchEvent(new MouseEvent('dblclick', { clientX: 15, clientY: 35, bubbles: true })))
    for (const [type, clientY] of [['pointerdown', 35], ['pointermove', 95], ['pointerup', 95]] as const) {
      afterUiEvent(() => gutter.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        isPrimary: true, pointerId: 1, pointerType: 'mouse', clientX: 15, clientY })))
    }
    expect(view.state.selection).toBeInstanceOf(TextSelection)
    expect(view.state.selection.empty).toBe(true)
    expect(element.querySelector('[data-block-range-selected]')).toBeNull()
  })

  it('requires a held drag across cells and puts the caret back on a single tap', () => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('| header |\n| --- |\n| first |\n| second |')
    const view = handle.editor.view
    const [first, second] = Array.from(view.dom.querySelectorAll('td'))
    const positions = [first, second].map((cell) => view.posAtDOM(cell.querySelector('p')!, 0) + 1)
    vi.spyOn(view, 'posAtCoords').mockImplementation(({ top }) => ({ pos: positions[top < 40 ? 0 : 1], inside: -1, affinity: 0 }))
    const pointer = (type: string, target: Element, y: number, buttons: number) => afterUiEvent(() => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, pointerId: 1,
      clientX: 50, clientY: y, button: 0, buttons,
    })))

    // A delayed compatibility mousedown must not arm a drag after release.
    pointer('pointerup', first, 38, 0)
    afterUiEvent(() => first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 50, clientY: 38 })))
    afterUiEvent(() => second.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 55, buttons: 0 })))
    expect(view.state.selection).not.toBeInstanceOf(CellSelection)

    pointer('pointerdown', first, 38, 1)
    pointer('pointermove', second, 42, 1)
    expect(view.state.selection).not.toBeInstanceOf(CellSelection)
    pointer('pointermove', second, 55, 1)
    expect(view.state.selection).toBeInstanceOf(CellSelection)
    pointer('pointerup', second, 55, 0)
    expect(tableEditingKey.getState(view.state)).toBeNull()
    pointer('pointermove', first, 38, 0)
    expect(view.dom.querySelectorAll('.selectedCell')).toHaveLength(2)
    pointer('pointerdown', second, 55, 1)
    pointer('pointerup', second, 56, 0)
    expect(view.state.selection).toBeInstanceOf(TextSelection)
    expect(view.state.selection.from).toBe(positions[1])
    expect(view.dom.querySelector('.selectedCell')).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('accepts a click with slight movement inside a task checkbox', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('- [ ] first')
    const button = element.querySelector<HTMLButtonElement>('[data-task-toggle]')!
    afterUiEvent(() => button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 40 })))
    afterUiEvent(() => button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 46, buttons: 1 })))
    afterUiEvent(() => button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 46 })))
    afterUiEvent(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 46, detail: 1 })))
    expect(element.querySelector('[data-task-toggle]')?.getAttribute('aria-checked')).toBe('true')
  })

  it('paints text ranges alone when dragging through tasks on the text side', () => {
    const highlight = new Map<string, Set<globalThis.Range>>()
    vi.stubGlobal('Highlight', class extends Set<globalThis.Range> {})
    vi.stubGlobal('CSS', { highlights: highlight })
    try {
      const { handle, element } = mount()
      handle.loadMarkdown('Intro\n\n- [ ] first\n- [x] sec`on`d\n- [ ] third')
      const view = handle.editor.view
      const starts: number[] = []
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'listItem') starts.push(pos + 2)
      })
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, starts[2] + 2)))
      const ranges = Array.from(highlight.values())[0]
      expect(Array.from(ranges, (range) => range.toString())).toEqual(['ntro', 'first', 'sec', 'on', 'd', 'th'])
      expect(Array.from(ranges).every((range) =>
        range.startContainer instanceof Text && range.startContainer === range.endContainer)).toBe(true)
      expect(view.dom.hasAttribute('data-list-text-highlights')).toBe(true)
      expect(element.querySelector('[data-list-row-selected]')).toBeNull()
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, starts[2] + 2, 2)))
      expect(Array.from(highlight.values())[0].size).toBe(ranges.size)
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, starts[0])))
      expect(highlight.size).toBe(0)
      expect(view.dom.hasAttribute('data-list-text-highlights')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses clipped text rectangles when custom highlights are unavailable', async () => {
    vi.stubGlobal('Highlight', undefined)
    const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(34, 20, 24, 15),
    ] as unknown as DOMRectList)
    try {
      const { handle } = mount()
      handle.loadMarkdown('- [ ] first\n- [ ] second')
      const view = handle.editor.view
      vi.spyOn(scrollRoot!, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 0, 200, 80))
      vi.spyOn(scrollRoot!, 'clientWidth', 'get').mockReturnValue(200)
      vi.spyOn(scrollRoot!, 'clientHeight', 'get').mockReturnValue(80)
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4, 16)))
      const layer = scrollRoot!.querySelector('.editor-list-selection-layer')!
      await vi.waitFor(() => expect(layer.children).toHaveLength(2))
      expect(view.dom.hasAttribute('data-list-text-highlights')).toBe(true)
      expect((layer.firstElementChild as HTMLElement).style.left).toBe('40px')
      expect((layer.firstElementChild as HTMLElement).style.width).toBe('18px')
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)))
      expect(layer.children).toHaveLength(0)
      expect(view.dom.hasAttribute('data-list-text-highlights')).toBe(false)
    } finally {
      rects.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('collapses an ordinary click inside selected text to the clicked position', () => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('onebox sample text')
    const view = handle.editor.view
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 14)))
    const click = (position: number, options?: MouseEventInit) =>
      view.someProp('handleClick', (handler) => handler(view, position, new MouseEvent('mouseup', options)))
    expect(click(6, { shiftKey: true })).toBeUndefined()
    expect(click(6, { button: 2 })).toBeUndefined()
    expect(view.state.selection.empty).toBe(false)
    expect(click(6)).toBe(true)
    expect(view.state.selection.from).toBe(6)
    expect(view.state.selection.empty).toBe(true)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('keeps the native text selection when the drag release also fires a click', () => {
    const { handle } = mount()
    handle.loadMarkdown('onebox sample text')
    const view = handle.editor.view
    const paragraph = view.dom.querySelector('p')!
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 7, inside: 0, affinity: 0 })
    afterUiEvent(() => paragraph.dispatchEvent(new MouseEvent('mousedown', { clientX: 50, clientY: 30, bubbles: true })))
    afterUiEvent(() => paragraph.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 30, bubbles: true, buttons: 1 })))
    // Window selection geometry is supplied by the native browser during this gesture.
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 7)))
    afterUiEvent(() => paragraph.dispatchEvent(new MouseEvent('mouseup', { clientX: 80, clientY: 30, bubbles: true })))
    afterUiEvent(() => paragraph.dispatchEvent(new MouseEvent('click', { detail: 1, clientX: 80, clientY: 30, bubbles: true })))
    expect(view.state.selection.from).toBe(1)
    expect(view.state.selection.to).toBe(7)
  })

  it.each(['ordered tap', 'reordered tap', 'drag returning near the press'])('handles %s inside selected text without a click event', (gesture) => {
    const { handle, onUpdate } = mount()
    handle.loadMarkdown('onebox sample text')
    const view = handle.editor.view
    const paragraph = view.dom.querySelector('p')!
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 14)))
    const coords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 7, inside: 0, affinity: 0 })
    const send = (type: string, x: number, timestamp: number) => {
      const event = new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, pointerId: 1,
        clientX: x, clientY: 30,
      })
      Object.defineProperty(event, 'timeStamp', { value: timestamp })
      afterUiEvent(() => paragraph.dispatchEvent(event))
      return event
    }
    if (gesture === 'reordered tap') {
      send('pointerup', 54, 101)
      expect(view.state.selection.empty).toBe(false)
      expect(send('pointerdown', 50, 100).defaultPrevented).toBe(true)
    } else {
      send('pointerdown', 50, 100)
      if (gesture.startsWith('drag')) send('pointermove', 80, 101)
      send('pointerup', 54, 102)
    }
    expect(view.state.selection.to).toBe(gesture.startsWith('drag') ? 14 : 7)
    expect(view.state.selection.from).toBe(gesture.startsWith('drag') ? 1 : 7)
    if (!gesture.startsWith('drag')) expect(coords).toHaveBeenCalledWith({ left: 54, top: 30 })
    expect(onUpdate).not.toHaveBeenCalled()
  })

  describe('drags that the browser gets wrong', () => {
    // Every 10px is one character, so the x of an event is its position in the text.
    function setup() {
      const { handle } = mount()
      handle.loadMarkdown('abcdefghijklmnopqrstuvwxyz')
      const view = handle.editor.view
      const paragraph = view.dom.querySelector('p')!
      vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 100))
      vi.spyOn(view, 'posAtCoords').mockImplementation(({ left }) => ({ pos: Math.max(1, Math.min(27, Math.round(left / 10))), inside: 0, affinity: 0 }))
      const send = (type: string, x: number, timeStamp: number, target: Element = paragraph) => {
        const held = type !== 'pointerup'
        const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true, pointerId: 1,
          button: type === 'pointermove' ? -1 : 0, buttons: held ? 1 : 0, clientX: x, clientY: 30 })
        Object.defineProperty(event, 'timeStamp', { value: timeStamp })
        afterUiEvent(() => target.dispatchEvent(event))
      }
      const native = (from: number, to: number) => document.getSelection()!.setBaseAndExtent(paragraph.firstChild!, from - 1, paragraph.firstChild!, to - 1)
      const selected = () => [view.state.selection.from, view.state.selection.to]
      return { view, paragraph, send, native, selected }
    }

    it('selects by itself when the browser has not begun by the second movement', () => {
      const { view, send, selected } = setup()
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)))
      send('pointerdown', 50, 100)
      send('pointermove', 80, 101)
      expect(selected()).toEqual([3, 3])
      send('pointermove', 120, 102)
      expect(selected()).toEqual([5, 12])
      send('pointerup', 150, 103)
      expect(selected()).toEqual([5, 15])
    })

    it('keeps a selection that begins at the press, and corrects one that begins elsewhere', () => {
      const { view, send, native, selected } = setup()
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 20)))
      send('pointerdown', 50, 100)
      native(5, 9)
      send('pointermove', 90, 101)
      send('pointermove', 100, 102)
      expect(document.getSelection()!.toString()).toBe('efgh')
      send('pointerup', 100, 103)
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 20)))
      send('pointerdown', 50, 200)
      native(11, 14)
      send('pointermove', 140, 201)
      expect(selected()).toEqual([5, 14])
    })

    it('does not drag selected text away', () => {
      const { view, paragraph, send } = setup()
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 20)))
      send('pointerdown', 50, 100)
      expect(paragraph.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }))).toBe(false)
    })

    it('does not start from the previous tap when its release came first', () => {
      const { view, send, selected } = setup()
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)))
      send('pointerup', 200, 101)
      send('pointerdown', 200, 100)
      // The next press shows up as a movement with the button held.
      send('pointermove', 50, 300)
      send('pointermove', 90, 301)
      send('pointermove', 120, 302)
      expect(selected()).toEqual([5, 12])
    })

    it('starts at the beginning of the line in the page margin', () => {
      const { view, send, selected } = setup()
      vi.mocked(view.dom.getBoundingClientRect).mockReturnValue(new DOMRect(10, 0, 400, 100))
      send('pointerdown', 2, 100, scrollRoot!)
      send('pointermove', 120, 101, scrollRoot!)
      expect(selected()).toEqual([1, 12])
    })
  })

  it('continues from the blank space under a final code block without adding a second paragraph on repeat', () => {
    const { handle } = mount()
    const view = handle.editor.view
    handle.loadBlocks([{ type: 'codeBlock', content: [{ type: 'text', text: 'code' }] }], true)
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    const clickBelow = () => clickEditorGutter(110, 175)
    handle.editor.setEditable(false, false)
    clickBelow()
    expect(view.state.doc.firstChild?.childCount).toBe(1)

    handle.editor.setEditable(true, false)
    clickBelow()
    clickBelow()
    expect(view.state.doc.firstChild?.childCount).toBe(2)
    expect(view.state.selection.$head.parent.type.name).toBe('paragraph')
    expect(view.state.doc.firstChild?.firstChild?.textContent).toBe('code')
  })

  it('opens a new paragraph below an isolated display formula', () => {
    const { handle } = mount()
    handle.loadMarkdown('$$a+b$$')
    const view = handle.editor.view
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    clickEditorGutter(110, 175)
    expect(view.state.doc.childCount).toBe(2)
    expect(view.state.selection.$head.parent.textContent).toBe('')
  })

  it('updates display formula paragraph layout when the surrounding text changes', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('$$a+b$$\n\nInline $a+b$')
    const { view } = handle.editor
    const paragraph = element.querySelector('p')!
    expect([...element.querySelectorAll('p[data-display-math]')]).toEqual([paragraph])

    view.dispatch(view.state.tr.insertText('Before ', 1))
    expect(paragraph.hasAttribute('data-display-math')).toBe(false)

    view.dispatch(view.state.tr.delete(1, 8))
    expect(paragraph.hasAttribute('data-display-math')).toBe(true)
  })

  it('keeps the inline formula node mounted while editing and saving its LaTeX', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('before $r^2$ after')
    const formula = element.querySelector<HTMLElement>('.markdown-math')!
    const preview = formula.querySelector('.math-preview')!
    afterUiEvent(() => formula.querySelector<HTMLButtonElement>('.code-edit')!.click())
    const source = document.querySelector<HTMLTextAreaElement>('dialog.math-source-editor textarea')!
    expect(formula.dataset.mathEdit).toBe('source')
    source.value = 'r^3'
    afterUiEvent(() => source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(element.querySelector('.markdown-math > button')).toBe(preview)
    expect(formula.dataset.mathEdit).toBeUndefined()
    expect(handle.toMarkdown()).toBe('before $r^3$ after')
  })

  it('opens a formula source editor from its edit button with explicit Done and Cancel actions', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('$$a+b$$')
    const formula = element.querySelector('.markdown-math')!
    const preview = formula.querySelector('button')!
    const open = () => afterUiEvent(() => formula.querySelector<HTMLButtonElement>('.code-edit')!.click())
    afterUiEvent(() => preview.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })))
    expect(document.querySelector('dialog[open]')).toBeNull()
    open()
    const input = document.querySelector<HTMLTextAreaElement>('dialog.math-source-editor textarea')!
    expect(document.querySelector<HTMLDialogElement>('dialog.math-source-editor')?.open).toBe(true)
    expect(input.value).toBe('a+b')
    input.value = 'a+c'
    expect(handle.toMarkdown()).toContain('a+b')
    const done = document.querySelector<HTMLButtonElement>('.math-source-done')!
    expect(done.textContent).toBe('完成')
    afterUiEvent(() => done.click())
    expect(handle.toMarkdown()).toContain('a+c')
    expect(document.querySelector('dialog.math-source-editor')).toBeNull()
    expect(formula.querySelector('button')).toBe(preview)

    open()
    const draft = document.querySelector<HTMLTextAreaElement>('dialog.math-source-editor textarea')!
    draft.value = 'a+d'
    const cancel = document.querySelector<HTMLButtonElement>('dialog.math-source-editor footer button')!
    expect(cancel.textContent).toBe('取消')
    afterUiEvent(() => cancel.click())
    expect(document.querySelector('dialog.math-source-editor')).toBeNull()
    expect(handle.toMarkdown()).toContain('a+c')

    open()
    const reopened = document.querySelector<HTMLTextAreaElement>('dialog.math-source-editor textarea')!
    expect(reopened.value.trim()).toBe('a+c')
    afterUiEvent(() => reopened.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })))
    expect(document.querySelector('dialog.math-source-editor')).toBeNull()
    expect(handle.toMarkdown()).toContain('a+c')
  })

  it.each([
    ['公式', '$$a+b$$', '.math-preview', 'math'],
    ['图片', '![山雾](assets/mountain.jpg)', '.editor-image img', 'image'],
    ['Mermaid', '```mermaid\nflowchart LR\nA --> B\n```', '[data-engine="mermaid"]', 'codeBlock'],
    ['ECharts', '```echarts\n{"series":[]}\n```', '[data-engine="echarts"]', 'codeBlock'],
  ])('selects %s on the first click and lets Delete remove only that object', (_label, source, selector, type) => {
    const { handle, element, onUpdate } = mount()
    const markdown = `前一段\n\n${source}\n\n后一段`
    handle.loadMarkdown(markdown)
    const { view } = handle.editor
    const visible = new Set<number>()
    view.state.doc.forEach((_, offset) => visible.add(offset))
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
    afterUiEvent(() => element.querySelector(selector)!.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, detail: 1,
    })))
    const selection = view.state.selection
    expect(selection).toBeInstanceOf(NodeSelection)
    expect((selection as NodeSelection).node.type.name).toBe(type)
    expect(element.querySelector('.ProseMirror-selectednode [data-object-preview-surface]')).not.toBeNull()
    expect(element.querySelector('button[aria-label="预览"]')).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(handle.toMarkdown()).toBe(markdown)
    expect(onUpdate).not.toHaveBeenCalled()
    afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })))
    expect(handle.toMarkdown()).toBe('前一段\n\n后一段')
  })

  it.each(['$$a+b$$', 'before $a+b$ after'])('keeps the formula selected without opening a preview for %s', (markdown) => {
    const { handle, element } = mount()
    handle.loadMarkdown(markdown)
    const { view } = handle.editor
    const surface = element.querySelector<HTMLButtonElement>('.math-preview')!
    afterUiEvent(() => surface.click())
    const selection = view.state.selection
    expect(selection).toBeInstanceOf(NodeSelection)
    afterUiEvent(() => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })))
    afterUiEvent(() => surface.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(view.state.selection.eq(selection)).toBe(true)
  })

  it('clears a chart selection when clicking its surrounding whitespace', () => {
    const { handle, element, onUpdate } = mount()
    const source = '前面\n\n~~~mermaid\nflowchart LR\nA --> B\n~~~\n\n后面'
    handle.loadMarkdown(source)
    const { view } = handle.editor
    const visible = new Set<number>()
    view.state.doc.forEach((_, pos) => visible.add(pos))
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
    const preview = element.querySelector('.rich-preview')!
    afterUiEvent(() => preview.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    afterUiEvent(() => element.querySelector('.chart-viewport')!.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, isPrimary: true, pointerType: 'mouse', button: 0,
    })))
    expect(view.state.selection).toBeInstanceOf(TextSelection)
    expect(view.state.selection.$head.parent.textContent).toBe('后面')
    expect(element.querySelector('.ProseMirror-selectednode .chart-surface')).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('lets an outside click cancel formula source editing after the opening click', () => {
    const { handle, element, onUpdate } = mount()
    handle.loadMarkdown('$$a+b$$')
    afterUiEvent(() => element.querySelector<HTMLButtonElement>('.math-preview')!.click())
    const modal = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    try {
      afterUiEvent(() => element.querySelector<HTMLButtonElement>('.math-object-toolbar .code-edit')!.click())
      expect(modal).not.toHaveBeenCalled()
    } finally { modal.mockRestore() }
    const dialog = document.querySelector<HTMLDialogElement>('.math-source-editor')!
    const input = dialog.querySelector('textarea')!
    expect(document.activeElement).toBe(input)
    input.value = 'draft'
    afterUiEvent(() => input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    expect(dialog.open).toBe(true)
    const outside = scrollRoot!.appendChild(document.createElement('button'))
    const clicked = vi.fn()
    outside.onclick = clicked
    afterUiEvent(() => outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })))
    outside.focus()
    outside.click()
    expect(document.activeElement).toBe(outside)
    expect(clicked).toHaveBeenCalledOnce()
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(handle.toMarkdown()).toBe('$$a+b$$')
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['formula', 'before $a+b$ after', '.math-preview'],
    ['image', '![图](assets/mountain.jpg)', '.editor-image img'],
    ['Mermaid', '~~~mermaid\nflowchart LR\nA --> B\n~~~', '.rich-preview'],
    ['ECharts', '~~~echarts\n{"series":[]}\n~~~', '.rich-preview'],
  ])('preserves editor scroll when selecting %s after a reordered tap', (_name, source, selector) => {
    const { handle, element } = mount()
    handle.loadMarkdown(`before\n\n${source}`)
    const { view } = handle.editor
    const visible = new Set<number>()
    view.state.doc.forEach((_, pos) => visible.add(pos))
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible }))
    const surface = element.querySelector<HTMLElement>(selector)!
    const scroller = scrollRoot!
    scroller.className = 'editor-scroll'
    scroller.scrollTop = 460
    const focus = view.focus.bind(view)
    const simulateWebKit = vi.spyOn(view, 'focus').mockImplementation(() => {
      focus()
      scroller.scrollTop = 0
    })
    const tapEvent = (type: string, timestamp: number) => {
      const event = new PointerEvent(type, {
        bubbles: true, cancelable: true, isPrimary: true, pointerType: 'mouse', pointerId: 1, detail: 1,
      })
      Object.defineProperty(event, 'timeStamp', { value: timestamp })
      afterUiEvent(() => surface.dispatchEvent(event))
    }

    tapEvent('pointerup', 120)
    tapEvent('pointerdown', 100)
    expect(simulateWebKit).toHaveBeenCalled()
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    expect(scroller.scrollTop).toBe(460)
    expect(document.querySelector('dialog[open]')).toBeNull()
  })

  it('omits the display formula fence line breaks in the source editor and preserves them when saving', () => {
    const { handle, element, onUpdate } = mount()
    const latex = ['\\begin{aligned}', '  a &= b \\\\', '  c &= d', '\\end{aligned}'].join('\n')
    const markdown = `$$\n${latex}\n$$`
    handle.loadMarkdown(markdown)
    const open = () => {
      afterUiEvent(() => element.querySelector<HTMLButtonElement>('.markdown-math .code-edit')!.click())
      return document.querySelector<HTMLTextAreaElement>('dialog.math-source-editor textarea')!
    }
    const done = () => afterUiEvent(() => document.querySelector<HTMLButtonElement>('.math-source-done')!.click())

    const input = open()
    expect(input.value).toBe(latex)
    expect(input.selectionStart).toBe(latex.length)
    done()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(handle.toMarkdown()).toBe(markdown)

    const draft = open()
    draft.value = latex.replace('c &= d', 'c &= e')
    afterUiEvent(() => draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })))
    expect(handle.toMarkdown()).toBe(markdown.replace('c &= d', 'c &= e'))
  })

  it('opens the line below a code block and reuses a following paragraph across viewport groups', () => {
    const { handle, element, onUpdate } = mount()
    handle.loadBlocks([{ type: 'codeBlock', content: [{ type: 'text', text: 'code' }] }], true)
    handle.appendBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'next' }] }])
    afterUiEvent(() => element.querySelector<HTMLButtonElement>('.code-continue')!.click())

    const { selection, doc } = handle.editor.state
    expect(selection.$head.parent.textContent).toBe('next')
    expect(selection.$head.parentOffset).toBe(0)
    expect(doc.firstChild?.childCount).toBe(1)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('restores an unused gap between code blocks and saves only typed content', () => {
    const { handle, element, onUpdate } = mount()
    const markdown = '```js\na\n```\n\n```js\nb\n```'
    handle.loadMarkdown(markdown)
    const { view } = handle.editor
    expect(view.state.doc.childCount).toBe(2)
    const gap = element.querySelector<HTMLButtonElement>('.code-continue')!
    expect(gap.tabIndex).toBe(-1)
    afterUiEvent(() => gap.click())
    expect(view.state.doc.childCount).toBe(3)
    expect(view.state.doc.child(1).type.name).toBe('paragraph')
    expect(view.state.selection.$head.parent).toBe(view.state.doc.child(1))
    expect(handle.toMarkdown()).toBe(markdown)
    expect(onUpdate).not.toHaveBeenCalled()
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)))
    expect(view.state.doc.childCount).toBe(2)
    expect(onUpdate).not.toHaveBeenCalled()

    afterUiEvent(() => element.querySelector<HTMLButtonElement>('.code-continue')!.click())
    expect(view.state.selection.$head.parent.type.name).toBe('paragraph')
    view.dispatch(view.state.tr.insertText('新的正文'))
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)))
    expect(view.state.doc.childCount).toBe(3)
    expect(handle.toMarkdown()).toBe(markdown.replace('\n\n', '\n\n新的正文\n\n'))
    expect(onUpdate).toHaveBeenCalledOnce()
  })

  it('closes an empty line below a formula when focus leaves the editor', async () => {
    const { handle, onUpdate } = mount()
    const markdown = '$$a+b$$'
    handle.loadMarkdown(markdown)
    const { view } = handle.editor
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 200, 100))
    clickEditorGutter(110, 175)
    expect(view.state.doc.childCount).toBe(2)
    const outside = document.createElement('button')
    document.body.append(outside)
    try {
      outside.focus()
      await Promise.resolve()
      expect(view.state.doc.childCount).toBe(1)
      expect(handle.toMarkdown()).toBe(markdown)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally { outside.remove() }
  })

  it('alternates between heading whitespace and the code gap with reversed trackpad taps', () => {
    const disableClickTolerance = enableButtonClickTolerance(document)
    const { handle, element, onUpdate } = mount()
    const markdown = '## 代码与公式\n\n```\na\n```\n\n```\nb\n```'
    handle.loadBlocks([
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '代码与公式' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'a' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'b' }] },
    ], true)
    const { view } = handle.editor
    const coords = vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 170, right: 170, top: 20, bottom: 45 })
    const tap = (target: Element, x: number, y: number, time: number) => {
      for (const type of ['pointerup', 'pointerdown']) {
        const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse',
          isPrimary: true, pointerId: 1, clientX: x, clientY: y })
        Object.defineProperty(event, 'timeStamp', { value: time + Number(type === 'pointerup') })
        afterUiEvent(() => target.dispatchEvent(event))
      }
    }
    const replayStarted = performance.now() - 3_000
    try {
      for (let i = 0; i < 4; i++) {
        tap(element.querySelector('.code-continue')!, 65, 80, replayStarted + i * 600 + 100)
        expect(view.state.selection.$head.parent.type.name).toBe('paragraph')
        expect(view.state.doc.firstChild?.childCount).toBe(4)
        tap(element.querySelector('h2')!, 350, 32, replayStarted + i * 600 + 400)
        expect(view.state.selection.$head.parent.type.name).toBe('heading')
        expect(view.state.selection.$head.parentOffset).toBe('代码与公式'.length)
        expect(view.state.doc.firstChild?.childCount).toBe(3)
      }
      expect(handle.toMarkdown()).toBe(markdown)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally {
      coords.mockRestore()
      disableClickTolerance()
    }
  })

  it('keeps editor-only code and table controls outside exported content', () => {
    const { handle, element } = mount()
    handle.loadMarkdown('> ```python\n> print("hello")\n> ```')

    const code = element.querySelector('.code-frame')!
    expect(code.querySelector<HTMLButtonElement>('.code-language')?.dataset.languageId).toBe('python')
    expect(code.querySelector('pre > code')?.textContent).toBe('print("hello")')
    expect(code.querySelector('pre > code')?.getAttribute('spellcheck')).toBe('false')
    expect(handle.editor.view.dom.getAttribute('autocorrect')).toBe('off')
    expect(code.querySelector('.code-copy')?.getAttribute('aria-label')).toBe('复制代码')
    expect(code.querySelector('.code-next')).toBeNull()
    expect(handle.editor.getHTML()).not.toMatch(/code-frame|code-toolbar/)

    handle.loadMarkdown('| Name | Count |\n| --- | ---: |\n| A | 42 |')
    const table = element.querySelector('.table-scroll > table')
    expect(table).not.toBeNull()
    expect(table!.querySelector('th')?.getAttribute('scope')).toBe('col')
    expect(table!.querySelector<HTMLElement>('td:last-child')?.style.textAlign).toBe('right')
    expect(handle.editor.getHTML()).not.toContain('table-scroll')
  })

  it.each([
    ['mermaid', 'Mermaid', 'flowchart LR\nA --> B', 'flowchart TD\n  B --> C'],
    ['echarts', 'ECharts', '{"series":[]}', '{"series":[{"type":"bar","data":[1,2]}]}'],
  ])('opens %s source and writes it only when confirmed', (kind, label, original, updated) => {
    const { handle, element, onUpdate } = mount()
    const fence = (source: string) => '```' + kind + '\n' + source + '\n```'
    const markdown = '# Other\n\n' + fence(original)
    handle.loadMarkdown(markdown)
    const { editor } = handle
    editor.view.dispatch(editor.state.tr.setMeta(visibilityKey, {
      visible: new Set([0, editor.state.doc.firstChild!.nodeSize]),
    }))
    const frame = element.querySelector<HTMLElement>(`[data-rich="${kind}"]`)!
    const preview = frame.querySelector('.rich-preview')!
    const source = frame.querySelector<HTMLPreElement>('pre')!
    const edit = frame.querySelector<HTMLButtonElement>('.code-edit')!
    expect([...frame.querySelectorAll('.code-toolbar button')].map(button => button.getAttribute('aria-label')))
      .toEqual(label === 'ECharts' ? ['复制源码', '展开 ECharts 图表', '编辑 ECharts 源码'] : ['复制源码', `编辑 ${label} 源码`])
    expect(preview.querySelector('[role="status"]')?.textContent).toBe('正在渲染图表…')
    const dialog = () => document.querySelector<HTMLDialogElement>('dialog.rich-source-editor')!
    const input = () => dialog().querySelector<HTMLTextAreaElement>('textarea')!
    const open = () => afterUiEvent(() => edit.click())

    expect(source.hidden).toBe(true)
    expect(frame.querySelector('.code-language')).toBeNull()
    open()
    expect(dialog().open).toBe(true)
    expect(dialog().getAttribute('aria-label')).toBe(label + ' 源码')
    expect(input().value).toBe(original)
    expect(document.activeElement).toBe(input())
    expect(source.hidden).toBe(true)
    input().value = updated
    expect(handle.toMarkdown()).toBe(markdown)
    scrollRoot!.className = 'editor-scroll'
    scrollRoot!.scrollTop = 420
    const focus = editor.view.focus.bind(editor.view)
    const simulateWebKit = vi.spyOn(editor.view, 'focus').mockImplementationOnce(() => {
      focus()
      scrollRoot!.scrollTop = 0
    })
    afterUiEvent(() => dialog().querySelector<HTMLButtonElement>('footer button')!.click())
    expect(simulateWebKit).toHaveBeenCalled()
    expect(scrollRoot!.scrollTop).toBe(420)
    expect(dialog()).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()

    open()
    input().value = kind === 'mermaid' ? fence(updated) : updated
    afterUiEvent(() => input().dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', metaKey: true, bubbles: true, cancelable: true,
    })))
    expect(dialog()).toBeNull()
    expect(frame.querySelector('.rich-preview')).toBe(preview)
    expect(source.hidden).toBe(true)
    expect(handle.toMarkdown()).toBe('# Other\n\n' + fence(updated))
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(editor.commands.undo()).toBe(true)
    expect(handle.toMarkdown()).toBe(markdown)

    editor.setEditable(false, false)
    open()
    expect(dialog()).toBeNull()

  })

  it('changes the fence language through the dropdown and preserves its contents and metadata', () => {
    const { handle, element, onUpdate } = mount()
    const input = '> ```custom title=demo\n> fn main() {}\n> ```'
    handle.loadMarkdown(input)
    const select = () => element.querySelector<HTMLButtonElement>('.code-language')!
    const choose = (value: string) => {
      afterUiEvent(() => select().click())
      const search = document.querySelector<HTMLInputElement>('[aria-label="搜索语言"]')
      if (!search) return
      expect(document.activeElement).toBe(search)
      const firstOption = document.querySelector<HTMLButtonElement>('.code-language-options [role="option"]')
      expect(firstOption?.dataset.languageId).toBe(select().dataset.languageId)
      expect(firstOption?.getAttribute('aria-selected')).toBe('true')
      expect(document.querySelector('.code-language-options')?.textContent).not.toMatch(/自动识别|纯文本/)
      search.value = value || 'TXT'
      afterUiEvent(() => search.dispatchEvent(new Event('input', { bubbles: true })))
      const options = document.querySelectorAll<HTMLButtonElement>('.code-language-options [role="option"]')
      expect(options).toHaveLength(1)
      afterUiEvent(() => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    }
    expect(select().dataset.languageId).toBe('custom')
    expect(handle.toMarkdown()).toBe(input)

    handle.editor.setEditable(false, false)
    expect(select().disabled).toBe(true)
    choose('rust')
    expect(handle.toMarkdown()).toBe(input)
    handle.editor.setEditable(true, false)
    expect(select().disabled).toBe(false)

    choose('rust')
    expect(select().dataset.languageId).toBe('rust')
    expect(select().closest('.code-frame')?.getAttribute('data-language')).toBe('rust')
    expect(handle.toMarkdown()).toBe('> ```rust title=demo\n> fn main() {}\n> ```')
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(handle.editor.commands.undo()).toBe(true)
    expect(handle.toMarkdown()).toBe(input)

    choose('')
    expect(select().dataset.languageId).toBe('')
    expect(handle.toMarkdown()).toBe('> ```text title=demo\n> fn main() {}\n> ```')
  })

  it('preserves a pressed language option across search focus loss and editor scrolling', async () => {
    const { handle, element } = mount()
    handle.loadMarkdown('```java\nexample\n```')
    afterUiEvent(() => element.querySelector<HTMLButtonElement>('.code-language')!.click())
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索语言"]')!
    const option = document.querySelector<HTMLButtonElement>('.code-language-options [data-language-id="python"]')!
    afterUiEvent(() => option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    expect(afterUiEvent(() => option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })))).toBe(false)
    search.blur()
    await Promise.resolve()
    afterUiEvent(() => scrollRoot!.dispatchEvent(new Event('scroll')))
    expect(option.isConnected).toBe(true)
    afterUiEvent(() => option.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => scrollRoot!.dispatchEvent(new Event('scroll')))
    expect(option.isConnected).toBe(true)
    afterUiEvent(() => option.click())
    expect(handle.toMarkdown()).toBe('```python\nexample\n```')
    const trigger = element.querySelector<HTMLButtonElement>('.code-language')!
    afterUiEvent(() => trigger.click())
    afterUiEvent(() => trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0 })))
    document.querySelector<HTMLInputElement>('[aria-label="搜索语言"]')!.blur()
    await Promise.resolve()
    afterUiEvent(() => trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, button: 0 })))
    afterUiEvent(() => trigger.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('appends viewport groups and exports the underlying Markdown blocks', () => {
    const { handle, onUpdate, element } = mount()
    handle.loadBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }], true)
    handle.appendBlocks([{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'next' }] }])

    expect(element.querySelectorAll('.onebox-block')).toHaveLength(2)
    expect(handle.editor.state.doc.firstChild?.type.name).toBe('viewportGroup')
    expect(handle.toMarkdown()).toBe('first\n\n### next')
    expect(onUpdate).not.toHaveBeenCalled()
    expect(handle.editor.commands.undo()).toBe(false)
  })

  it('duplicates and deletes a block inside a large-document group', () => {
    const { handle } = mount()
    handle.loadBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }], true)
    const [duplicate, remove] = blockEditCommands

    expect(duplicate.run(handle.editor.chain()).run()).toBe(true)
    expect(handle.toMarkdown()).toBe('first\n\nfirst')
    expect(remove.run(handle.editor.chain()).run()).toBe(true)
    expect(handle.toMarkdown()).toBe('first')
    expect(remove.run(handle.editor.chain()).run()).toBe(true)
    expect(handle.editor.state.doc.childCount).toBeGreaterThan(0)
    expect(handle.toMarkdown()).toBe('')
  })

  it('inserts editable chart and LaTeX templates from slash commands', () => {
    const { handle } = mount()
    handle.loadMarkdown('')
    const { editor } = handle
    const line = chartCommands.find((item) => item.label === '折线图')!
    const formula = insertCommands.find((item) => item.label === '公式')!
    expect(line.run(editor.chain()).run()).toBe(true)
    editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' })
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    expect(formula.run(editor.chain(), String.raw`\displaystyle \sum_{k=1}^{n} k`).run()).toBe(true)
    expect(handle.toMarkdown()).toContain('```echarts')
    expect(handle.toMarkdown()).toContain(String.raw`$$\displaystyle \sum_{k=1}^{n} k`)
    expect(editor.state.doc.firstChild?.attrs.language).toBe('echarts')
    expect(editor.state.doc.lastChild?.firstChild?.type.name).toBe('math')
  })

  it('matches a slash command after a delimiter in a long paragraph', () => {
    const { handle } = mount()
    const command = 'x'.repeat(32)
    const prefix = '文'.repeat(10_000)
    handle.loadMarkdown(`${prefix}/${command}`)
    handle.editor.commands.setTextSelection(handle.editor.state.doc.content.size - 1)
    expect(slashTrigger(handle.editor.state)).toBeNull()
    handle.loadMarkdown(`${prefix} /${command}`)
    handle.editor.commands.setTextSelection(handle.editor.state.doc.content.size - 1)
    expect(slashTrigger(handle.editor.state)?.query).toBe(command)
  })

  it('joins paragraphs across a viewport group with a single Backspace', () => {
    const { handle } = mount()
    handle.loadBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }], true)
    handle.appendBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'next' }] }])
    handle.editor.commands.setTextSelection(handle.editor.state.doc.firstChild!.nodeSize + 2)
    afterUiEvent(() => handle.editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Backspace', bubbles: true, cancelable: true,
    })))

    expect(handle.toMarkdown()).toBe('firstnext')
    expect(handle.editor.commands.undo()).toBe(true)
    expect(handle.toMarkdown()).toBe('first\n\nnext')
  })
})

it('keeps a Markdown photo group editable and dissolves it when prose is added', () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const source = '![A](a.png) ![B](b.png)\n![C](c.png) ![D](d.png)\n\n![E](e.png)'
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: source, onUpdate() {} })
  try {
    const group = mount.querySelector('p[data-gallery-tail="4"]')!
    expect(group.querySelectorAll('.editor-image')).toHaveLength(4)
    expect(handle.editor.state.doc.lastChild?.firstChild?.attrs.src).toBe('e.png')
    expect(handle.toMarkdown().trim()).toBe(source)
    const { view } = handle.editor
    view.dispatch(view.state.tr.insertText('说明', 1))
    expect(mount.querySelector('p[data-gallery-tail]')).toBeNull()
  } finally { handle.destroy(); mount.remove() }
})

it.each(['text', 'image'])('puts gallery mode first in the context menu on %s of a media document', where => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: Array.from({ length: 6 }, (_, i) => '![A](a' + i + '.png)').join('\n\n') + '\n\n说明', onReady: value => { handle = value }, onUpdate() {}, onQuoteSelection: vi.fn(),
  }), host)
  try {
    const { view } = handle.editor
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: view.state.doc.content.size - 1, inside: -1, affinity: 0 })
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 20, top: 60, bottom: 80 })
    const target = where === 'image' ? host.querySelector('.editor-image img')! : view.dom.lastElementChild!
    afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const options = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-results [role="option"]')]
    expect(options.length).toBeGreaterThan(1)
    expect(options.map(option => option.textContent?.includes('画廊模式'))).toEqual(options.map((_, i) => i === 0))
    afterUiEvent(() => options[0].click())
    expect(handle.toMarkdown().startsWith('<!--onebox:gallery rows-->')).toBe(true)
  } finally { dispose(); host.remove() }
})

it('cuts a video only once it is on the clipboard, and undoes the cut', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const source = '前文\n\n[![封面](assets/c.png)](assets/v.mp4 "onebox-video caption width=60")\n\n后文'
  const onCopyMedia = vi.fn<(media: unknown, node?: unknown) => Promise<boolean>>().mockResolvedValueOnce(false)
  const dispose = render(() => createComponent(EditorShell, {
    markdown: source, onReady: value => { handle = value }, onUpdate() {}, onCopyMedia, resolveVideo: () => new Promise(() => {}),
  }), host)
  try {
    const cut = async () => {
      const target = await vi.waitFor(() => { const el = host.querySelector('.video-cover'); expect(el).toBeTruthy(); return el! })
      afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
      const option = [...document.querySelectorAll<HTMLButtonElement>('.block-menu-popup [role="option"]')].find(node => node.textContent?.includes('剪切'))!
      afterUiEvent(() => option.click())
      await Promise.resolve()
      await Promise.resolve()
    }
    await cut()
    expect(handle.toMarkdown().trim()).toBe(source)
    let copied!: (ok: boolean) => void
    onCopyMedia.mockReturnValueOnce(new Promise(resolve => { copied = resolve }))
    await cut()
    // Writing continues while the file is being copied; the right video still goes.
    handle.editor.view.dispatch(handle.editor.state.tr.insertText('新', 1))
    copied(true)
    await vi.waitFor(() => expect(handle.toMarkdown()).not.toContain('v.mp4'))
    expect(handle.toMarkdown().replace(/\n+/g, '|').trim()).toContain('新前文')
    expect(onCopyMedia.mock.calls[1][1]).toMatchObject({ type: 'paragraph' })
    handle.editor.commands.undo()
    expect(handle.toMarkdown()).toContain('onebox-video caption width=60')
  } finally { dispose(); host.remove() }
})

it('groups adjacent selected photos from their context menu and splits them as ordinary Markdown', () => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const pics = ['![A](a.png)', '![B](b.png)']
  const dispose = render(() => createComponent(EditorShell, {
    markdown: pics.join('\n\n'), onReady: value => { handle = value }, onUpdate() {},
  }), host)
  try {
    const view = handle.editor.view
    const clickMenu = (label: string) => {
      const image = host.querySelector('.editor-image img')!
      afterUiEvent(() => image.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
      const entry = [...document.querySelectorAll<HTMLElement>('.block-menu-popup [role="option"]')].find(el => el.textContent.includes(label))
      expect(entry, label).toBeDefined()
      afterUiEvent(() => entry!.click())
    }
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 5)))
    clickMenu('组合为网格')
    expect(handle.toMarkdown().trim()).toBe(pics.join('\n'))
    const portable = document.createElement('div')
    portable.innerHTML = new MarkdownIt('commonmark').render(handle.toMarkdown())
    expect([...portable.querySelectorAll('p > img')].map(img => [img.getAttribute('alt'), img.getAttribute('src')]))
      .toEqual([['A', 'a.png'], ['B', 'b.png']])
    expect(view.dom.querySelector('p[data-gallery-tail="2"]')).toBeTruthy()
    clickMenu('拆分为单图')
    expect(handle.toMarkdown().trim()).toBe(pics.join('\n\n'))
    expect(handle.editor.commands.undo()).toBe(true)
    expect(handle.toMarkdown().trim()).toBe(pics.join('\n'))
  } finally { dispose(); host.remove() }
})

it('frames only the selected images and clears the frames when a range gains text', () => {
  const mount = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '![A](a.png) ![B](b.png) ![C](c.png) 尾', onUpdate() {} })
  const view = handle.editor.view
  const select = (to: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, to)))
  try {
    select(4)
    expect(view.dom.hasAttribute('data-image-range')).toBe(true)
    expect([...view.dom.querySelectorAll('.editor-image[data-image-range-selected] > img')].map(img => img.getAttribute('alt'))).toEqual(['A', 'B'])
    select(8)
    expect(view.dom.hasAttribute('data-image-range')).toBe(false)
    expect(view.dom.querySelector('[data-image-range-selected]')).toBeNull()
    // A range around a single image is framed too, instead of showing WebKit's blue tint.
    select(2)
    expect(view.dom.hasAttribute('data-image-range')).toBe(true)
    expect([...view.dom.querySelectorAll('.editor-image[data-image-range-selected] > img')].map(img => img.getAttribute('alt'))).toEqual(['A'])
  } finally { handle.destroy(); mount.remove() }
})

it('extends and shrinks image selections on pointerdown from the original image', () => {
  const mount = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '![A](a.png)\n\n![B](b.png)\n\n![C](c.png)',
    onReady: value => { handle = value }, onUpdate() {},
  }), mount)
  try {
    const view = handle.editor.view
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0, 3, 6]) })
      .setSelection(NodeSelection.create(view.state.doc, 7)))
    const images = view.dom.querySelectorAll('.editor-image img')
    const click = (target: Element, pointer: boolean) => {
      const options = { button: 0, bubbles: true, cancelable: true, shiftKey: true }
      target.dispatchEvent(pointer ? new PointerEvent('pointerdown', { ...options, pointerType: 'mouse', isPrimary: true })
        : new MouseEvent('mousedown', options))
    }
    click(images[0], true)
    expect([view.state.selection.from, view.state.selection.to]).toEqual([0, 9])
    const first = view.state.selection
    click(images[0], false)
    expect(view.state.selection).toBe(first)
    click(images[1], true)
    expect([view.state.selection.from, view.state.selection.to]).toEqual([3, 9])
    click(images[2], false)
    expect(view.state.selection).toBeInstanceOf(NodeSelection)
    expect(view.state.selection.from).toBe(7)
  } finally { dispose(); mount.remove() }
})

it('turns the current line into a heading with ⌘1–⌘6 and back to text with ⌘0 or the same shortcut', () => {
  const { handle } = mount()
  handle.loadMarkdown('平台概览')
  const { editor } = handle
  editor.commands.setTextSelection(3)
  const press = (key: string, alt = false) => afterUiEvent(() => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', {
    key, code: `Digit${key}`, keyCode: 48 + Number(key), altKey: alt, bubbles: true, cancelable: true,
    // "Mod" is ⌘ on a Mac and Ctrl elsewhere, following the platform the test environment reports.
    ...(/Mac|iP(hone|[oa]d)/u.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }),
  })))
  press('1')
  expect(handle.toMarkdown().trim()).toBe('# 平台概览')
  press('3')
  expect(handle.toMarkdown().trim()).toBe('### 平台概览')
  press('3')
  expect(handle.toMarkdown().trim()).toBe('平台概览')
  press('2')
  press('0')
  expect(handle.toMarkdown().trim()).toBe('平台概览')
  // Notion's ⌘⌥ shortcuts still work.
  press('2', true)
  expect(handle.toMarkdown().trim()).toBe('## 平台概览')
})

it('unlinks a link from its context menu, keeping the text', () => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '看 [Native Shell](https://nsh.dev/) 的介绍', onReady: value => { handle = value }, onUpdate() {},
  }), host)
  try {
    const posAtCoords = vi.spyOn(handle.editor.view, 'posAtCoords').mockReturnValue({ pos: 5, inside: -1, affinity: 0 })
    const menuEntries = () => [...document.querySelectorAll<HTMLElement>('.block-menu-popup [role="option"]')].map(el => el.textContent)
    const link = host.querySelector('.ProseMirror a')!
    afterUiEvent(() => link.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })))
    const entry = [...document.querySelectorAll<HTMLElement>('.block-menu-popup [role="option"]')].find(el => el.textContent.includes('取消链接'))
    expect(entry, menuEntries().join(' | ')).toBeDefined()
    afterUiEvent(() => entry!.click())
    expect(handle.toMarkdown().trim()).toBe('看 Native Shell 的介绍')
    // Focus is back in the text, so ⌘Z right away undoes the unlink.
    expect(handle.editor.view.hasFocus()).toBe(true)
    const mod = /Mac|iP(hone|[oa]d)/u.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
    afterUiEvent(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, bubbles: true, cancelable: true, ...mod })))
    expect(handle.toMarkdown().trim()).toBe('看 [Native Shell](https://nsh.dev/) 的介绍')

    // Not on the link itself, but the caret lands in it: still offered, no selection needed.
    const plain = host.querySelector('.ProseMirror p')!
    const rightClick = (clientX: number) => {
      afterUiEvent(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      afterUiEvent(() => plain.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX, clientY: 1 })))
    }
    rightClick(2)
    expect(handle.editor.state.selection.empty).toBe(true)
    expect(menuEntries().some((text) => text.includes('取消链接'))).toBe(true)
    // Plain text offers no such item.
    posAtCoords.mockReturnValue({ pos: 1, inside: -1, affinity: 0 })
    rightClick(1)
    expect(menuEntries().some((text) => text.includes('取消链接'))).toBe(false)
  } finally { dispose(); host.remove() }
})

it('turns a typed web address into a link, and links selected text, from the context menu', () => {
  const host = document.body.appendChild(document.createElement('div'))
  let handle!: EditorHandle
  const dispose = render(() => createComponent(EditorShell, {
    markdown: '## https://nsh.dev/\n\n官网介绍', onReady: value => { handle = value }, onUpdate() {},
  }), host)
  try {
    const view = handle.editor.view
    const posAtCoords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 8, inside: -1, affinity: 0 })
    const entry = (label: string) => [...document.querySelectorAll<HTMLElement>('.block-menu-popup [role="option"]')].find(el => el.textContent.includes(label))
    const rightClick = (target: Element) => {
      afterUiEvent(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      afterUiEvent(() => target.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: 5, clientY: 5 })))
    }
    // The caret in a typed address: one click makes it a link, no selection needed.
    rightClick(host.querySelector('.ProseMirror h2')!)
    expect(entry('添加链接')).toBeUndefined()
    afterUiEvent(() => entry('转为链接')!.click())
    expect(view.dom.querySelector('h2 a')?.getAttribute('href')).toBe('https://nsh.dev/')
    // A link whose text is its address is written in Markdown's short autolink form.
    expect(handle.toMarkdown()).toContain('## <https://nsh.dev/>')
    // Now a link, it offers unlinking instead.
    rightClick(host.querySelector('.ProseMirror h2 a')!)
    expect(entry('取消链接')).toBeDefined()
    expect(entry('转为链接')).toBeUndefined()

    // Selected words: 添加链接… opens the dialog with them as the label.
    const paragraph = view.state.doc.child(1)
    const start = view.state.doc.child(0).nodeSize + 1
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start, start + paragraph.content.size)))
    posAtCoords.mockReturnValue({ pos: start + 1, inside: -1, affinity: 0 })
    rightClick(host.querySelector('.ProseMirror p')!)
    afterUiEvent(() => entry('添加链接')!.click())
    const dialog = document.querySelector<HTMLDialogElement>('dialog.link-dialog')!
    const [address, label] = [...dialog.querySelectorAll('input')]
    expect(label.value).toBe('官网介绍')
    expect(address.value).toBe('')
    dialog.close()
  } finally { dispose(); host.remove() }
})

it('fills the address when the selected text is one', async () => {
  const { insertLinkDialog } = await import('../src/ui/insertLinkDialog')
  const mount = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: 'https://nsh.dev/', onUpdate() {} })
  try {
    const dialog = insertLinkDialog(handle.editor, { from: 1, to: 17 }, 'https://nsh.dev/')
    const [address, label] = [...dialog.querySelectorAll('input')]
    expect(address.value).toBe('https://nsh.dev/')
    expect(label.value).toBe('')
    expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false)
    dialog.close()
  } finally { handle.destroy(); mount.remove() }
})

it('turns a heading into text with ⌘T, and says so on an empty line until something happens', () => {
  const { handle } = mount()
  const { editor } = handle
  const press = (key: string) => {
    const event = new KeyboardEvent('keydown', { key, metaKey: /Mac/.test(navigator.platform), ctrlKey: !/Mac/.test(navigator.platform), bubbles: true, cancelable: true })
    editor.view.someProp('handleKeyDown', handler => handler(editor.view, event))
  }
  const hint = () => editor.view.dom.querySelector('[data-slash-hint]')?.getAttribute('data-slash-hint')
  handle.loadMarkdown('# 标题')
  editor.commands.setTextSelection(2)
  press('t')
  expect(handle.toMarkdown().trim()).toBe('标题')
  expect(hint()).toBeUndefined()
  editor.commands.undo()
  expect(handle.toMarkdown().trim()).toBe('# 标题')

  handle.loadMarkdown('')
  expect(hint()).toBe('')
  press('1')
  expect(editor.state.doc.firstChild!.type.name).toBe('heading')
  press('t')
  expect(editor.state.doc.firstChild!.type.name).toBe('paragraph')
  expect(hint()).toBe('text')
  // Only a hint: nothing is written into the document.
  expect(handle.toMarkdown().trim()).toBe('')
  editor.view.dispatch(editor.state.tr.insertText('a'))
  editor.view.dispatch(editor.state.tr.delete(1, 2))
  expect(hint()).toBe('')
})

it.each([['b', '**'], ['i', '*'], ['u', '<u>'], ['e', '`'], ['d', '~~']])('formats the selection, or what is typed next, with ⌘%s', (key, mark) => {
  const { handle } = mount()
  const { editor } = handle
  const mac = /Mac/.test(navigator.platform)
  const press = () => editor.view.someProp('handleKeyDown', handler =>
    handler(editor.view, new KeyboardEvent('keydown', { key, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true })))
  const end = mark.replace('<', '</')
  handle.loadMarkdown('一二三四')
  editor.commands.setTextSelection({ from: 1, to: 3 })
  expect(press()).toBe(true)
  expect(handle.toMarkdown().trim()).toBe(`${mark}一二${end}三四`)
  press()
  expect(handle.toMarkdown().trim()).toBe('一二三四')
  editor.commands.setTextSelection(3)
  press()
  editor.view.dispatch(editor.state.tr.insertText('新'))
  expect(handle.toMarkdown().trim()).toBe(`一二${mark}新${end}三四`)
  // Save As is left to the app.
  editor.commands.setTextSelection({ from: 1, to: 3 })
  const saveAs = new KeyboardEvent('keydown', { key: 'S', shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true })
  expect(editor.view.someProp('handleKeyDown', handler => handler(editor.view, saveAs))).toBeFalsy()
})
