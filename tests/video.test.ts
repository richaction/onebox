import { describe, expect, it } from 'vitest'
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
    const restored = parseMarkdown(serializeMarkdown(doc), schema)
    expect(markedVideo(restored.firstChild!)).toMatchObject({ href: asset.href, name: asset.name, ...(poster && { poster }) })
    expect(relativeReferences(restored).map(ref => ref.href)).toEqual(poster ? [asset.href, poster] : [asset.href])
    expect(markedVideo(parseMarkdown('[普通附件](assets/video.mp4)', schema).firstChild!)).toBeUndefined()
  })
})

it('maps a pending import through edits and keeps completion out of a different document', async () => {
  const { vi } = await import('vitest')
  const { createEditor } = await import('../src/core/editor')
  const { videoInsertion } = await import('../src/ui/videoInsertion')
  const { desktopAttachments } = await import('../src/io/tauri')
  const mount = document.body.appendChild(document.createElement('div'))
  const tray = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: mount, scrollRoot: mount, markdown: '开始\n\n原位', onUpdate() {} })
  const { editor } = handle
  let path = '/vault/原文.md'
  let resolve!: (asset: { href: string; name: string }) => void
  const download = vi.spyOn(desktopAttachments, 'downloadVideo').mockImplementation(() => new Promise(done => { resolve = done }))
  vi.spyOn(desktopAttachments, 'cancelVideo').mockResolvedValue(undefined)
  vi.spyOn(editor.view.dom, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  const controller = videoInsertion(editor, () => path, tray)
  const url = 'https://example.org/video.mp4'
  const asset = { href: 'assets/file.mp4', name: '样片' }
  try {
    expect(controller.begin({ from: 5, to: 7 }, url)).toBe(true)
    editor.view.dispatch(editor.state.tr.insertText('新', 1))
    resolve(asset)
    await vi.waitFor(() => expect(serializeMarkdown(editor.state.doc)).toContain('onebox-video'))
    expect(editor.state.doc.textContent).toBe('新开始样片')
    handle.loadMarkdown('原文')
    controller.begin({ from: 1, to: 1 }, url)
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
