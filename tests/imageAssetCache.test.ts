import { expect, it, vi } from 'vitest'
import { createEditor } from '../src/core/editor'
import { ImageAssetCache } from '../src/core/imageAssetCache'
import { visibilityKey } from '../src/core/viewport/visibility'

it('reuses images and video posters on a document return and replaces changed files', async () => {
  const root = document.body.appendChild(document.createElement('div'))
  const href = 'assets/cover.png'
  const markdown = `![图](${href})\n\n[![封面](${href})](assets/clip.mp4 "onebox-video")`
  let activeDocument = '/a/note.md'
  let revision = '1'
  const readImage = vi.fn(async () => new Blob(['image'], { type: 'image/png' }))
  const imageVersion = vi.fn(async () => revision)
  const resolveVideo = vi.fn(async (src: string) => src)
  let nextUrl = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:https://example.test/${++nextUrl}`)
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  const handle = createEditor({
    element: root, scrollRoot: root, markdown, onUpdate() {}, imageContext: () => activeDocument,
    readImage, imageVersion, resolveVideo,
  })
  const { view } = handle.editor
  const load = (path: string) => {
    activeDocument = path
    handle.loadMarkdown(markdown)
    view.dispatch(view.state.tr.setMeta(visibilityKey, { visible: new Set([0, view.state.doc.firstChild!.nodeSize]) }))
  }
  const image = () => root.querySelector<HTMLImageElement>('.editor-image img')
  const cover = () => root.querySelector<HTMLImageElement>('.video-cover img')
  try {
    load('/a/note.md')
    await vi.waitFor(() => expect(cover()?.src).toContain('/1'))
    expect(image()?.src).toBe(cover()?.src)
    expect(readImage.mock.calls).toEqual([[href, '/a/note.md']])
    expect(resolveVideo).toHaveBeenCalledWith('assets/clip.mp4')
    expect(resolveVideo).not.toHaveBeenCalledWith(href)
    Object.defineProperties(image()!, {
      naturalWidth: { value: 1200 }, naturalHeight: { value: 680 },
    })
    image()!.dispatchEvent(new Event('load'))
    const firstVideo = root.querySelector('video')

    load('/b/note.md')
    await vi.waitFor(() => expect(cover()?.src).toContain('/2'))
    load('/a/note.md')
    expect(image()?.getAttribute('src'), root.innerHTML).toBe('blob:https://example.test/1')
    expect(image()?.getAttribute('width')).toBe('1200')
    expect(cover()?.src).toBe(image()?.src)
    await vi.waitFor(() => expect(root.querySelector('video')).toBeTruthy())
    expect(root.querySelector('video')).not.toBe(firstVideo)
    expect(readImage.mock.calls).toEqual([[href, '/a/note.md'], [href, '/b/note.md']])

    revision = '2'
    handle.refreshImages()
    await vi.waitFor(() => expect(cover()?.src).toContain('/3'))
    expect(image()?.src).toBe(cover()?.src)
    expect(revoke).toHaveBeenCalledWith('blob:https://example.test/1')
    expect(readImage.mock.calls).toHaveLength(3)
  } finally {
    handle.destroy()
    root.remove()
    vi.restoreAllMocks()
  }
})

it('discards a pending read from the old document path after a rename', async () => {
  const first = Promise.withResolvers<Blob>()
  const read = vi.fn(async (_href: string, path?: string | null) =>
    path === '/a/old.md' ? first.promise : new Blob(['new']))
  const cache = new ImageAssetCache(read)
  const listener = vi.fn()
  try {
    const old = cache.watch('assets/a.jpg', '/a/old.md', () => {})
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    const current = cache.watch('assets/a.jpg', '/a/new.md', listener)
    old.release()
    first.resolve(new Blob(['stale']))
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ bytes: 3 })))
    expect(listener).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith('assets/a.jpg', '/a/new.md')
    current.release()
  } finally {
    cache.clear()
  }
})

it('evicts idle images under memory pressure without revoking a visible image', async () => {
  let nextUrl = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:https://example.test/${++nextUrl}`)
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  const cache = new ImageAssetCache(async () => new Blob(['ab']), undefined, 3)
  try {
    const first = { url: undefined as string | undefined }
    const a = cache.watch('a.png', '/a/note.md', asset => { first.url = asset?.url })
    await vi.waitFor(() => expect(first.url).toBeTruthy())
    const b = cache.watch('b.png', '/a/note.md', () => {})
    await vi.waitFor(() => expect(nextUrl).toBe(2))
    expect(revoke).not.toHaveBeenCalled()
    a.release()
    expect(revoke).toHaveBeenCalledExactlyOnceWith(first.url)
    b.release()
    expect(revoke).toHaveBeenCalledOnce()
  } finally {
    cache.clear()
    vi.restoreAllMocks()
  }
})
