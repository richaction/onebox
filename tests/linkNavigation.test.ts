import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import type { Window as HappyWindow } from 'happy-dom'
import { beforeAll, expect, it, vi } from 'vitest'
import App from '../src/App'
import { createEditor } from '../src/core/editor'
import { desktopAttachments, desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
  convertFileSrc: (path: string) => 'asset://localhost/' + encodeURIComponent(path),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))

// Navigation exercises the frame boundary, without running the external viewer.
beforeAll(() => {
  const { settings } = (window as unknown as HappyWindow).happyDOM
  const { enableIframePageLoading, fetch } = settings
  const previous = fetch.interceptor
  settings.enableIframePageLoading = true
  fetch.interceptor = {
    async beforeAsyncRequest({ request, window }) {
      if (request.url === new URL('/preview-frame.html', location.href).href) {
        return new window.Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
      }
    },
  }
  return () => {
    settings.enableIframePageLoading = enableIframePageLoading
    fetch.interceptor = previous
  }
})

it.each(['chart.pdf', 'photo.png', 'drawing.psd', 'LICENSE'])('keeps the return path through a renamed Markdown document and %s attachment', async (name) => {
  const root = '/notes'
  const source = { name: 'source.md', path: root + '/source.md', markdown: true, directory: false }
  const folder = { name: 'nested', path: root + '/nested', markdown: false, directory: true }
  const target = { ...source, name: 'target.md', path: folder.path + '/target.md' }
  const attachment = { ...source, name, path: root + '/' + name, markdown: false }
  vi.spyOn(desktopWorkspace, 'fileApplications').mockResolvedValue({})
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [source, folder, attachment] })
  let files = [source, folder, target, attachment]
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async (_root, directory) =>
    files.filter((file) => file.path.slice(0, file.path.lastIndexOf('/')) === directory))
  vi.spyOn(desktopWorkspace, 'rename').mockImplementation(async (_root, old, stem, active) => {
    const file = files.find((file) => file.path === old)!
    const suffix = file.name.match(/\.[^.]+$/u)?.[0] ?? ''
    const name = stem + suffix
    const destination = old.slice(0, old.lastIndexOf('/') + 1) + name
    files = files.map((item) => item === file ? { ...file, path: destination, name } : item)
    return { destination, activeDocument: old === active ? destination : active, activeDocumentChanged: false }
  })
  vi.spyOn(desktopDocuments, 'open').mockImplementation(async (file) => ({
    id: 1, total: 1, readonly: false, version: 'v1', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: file,
      marks: [{ type: 'link', attrs: { href: file === source.path ? 'nested/target.md' : '../' + name } }] }] }],
  }))
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(desktopAttachments, 'open').mockImplementation(async (file) => file === source.path ? target.path : attachment.path)
  const previewTarget = vi.spyOn(desktopAttachments, 'previewTarget').mockResolvedValue(attachment.path)
  const preparePreview = vi.spyOn(desktopWorkspace, 'preparePreview').mockResolvedValue(attachment.path)
  const host = document.body.appendChild(document.createElement('div'))
  const row = (path: string) => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${path}"] .workspace-row-button`)
  const back = () => host.querySelector<HTMLButtonElement>('[aria-label="返回原文"]')
  const renameTitle = async (header: string, stem: string, destination: string) => {
    const input = host.querySelector<HTMLInputElement>(header + ' .filename-title input')!
    input.focus()
    afterUiEvent(() => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    input.value = '学习'
    afterUiEvent(() => input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true })))
    expect(input.parentElement?.querySelector('[aria-hidden]')?.textContent).toBe('学习')
    input.value = stem
    afterUiEvent(() => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => input.blur())
    await vi.waitFor(() => expect(row(destination)?.getAttribute('aria-current')).toBe('page'))
  }
  const dispose = render(() => createComponent(App, {}), host)
  try {
    await vi.waitFor(() => expect(row(source.path)).toBeTruthy())
    afterUiEvent(() => row(source.path)!.click())
    const link = await vi.waitFor(() => {
      const link = host.querySelector<HTMLAnchorElement>('.ProseMirror a')
      expect(link).toBeTruthy()
      return link!
    })
    const scroll = host.querySelector('.editor-scroll')!
    scroll.scrollTop = 320
    afterUiEvent(() => link.dispatchEvent(new MouseEvent('click', { metaKey: true, bubbles: true, cancelable: true })))
    await vi.waitFor(() => expect(row(target.path)?.getAttribute('aria-pressed')).toBe('true'))
    expect(back()?.closest('.editor-document .filename-title')).toBeTruthy()
    expect(back()?.textContent).toContain('返回原文')
    expect(back()?.title).toBe('返回《source.md》')
    expect(row(target.path)?.getAttribute('aria-current')).toBe('page')
    expect(row(source.path)?.getAttribute('aria-pressed')).toBe('false')
    const renamedTarget = folder.path + '/renamed.md'
    await renameTitle('.editor-document', 'renamed', renamedTarget)
    expect(back()?.title).toBe('返回《source.md》')
    const attachmentLink = host.querySelector('.ProseMirror a')!
    attachmentLink.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, metaKey: true }))
    await vi.waitFor(() => {
      if (name.endsWith('.psd')) {
        expect(document.querySelector('.file-hover-preview [role="status"]')?.textContent).toContain('点「打开」')
      } else {
        expect(preparePreview).toHaveBeenCalledWith(root, attachment.path)
        expect(document.querySelector('.file-hover-preview iframe')?.getAttribute('title')).toContain(name)
      }
    })
    expect(previewTarget).toHaveBeenCalledWith(renamedTarget, '../' + name)
    expect(desktopAttachments.open).toHaveBeenCalledTimes(1)
    expect(row(renamedTarget)?.getAttribute('aria-current')).toBe('page')
    afterUiEvent(() => document.querySelector<HTMLButtonElement>('.file-hover-preview header button')!.click())
    await vi.waitFor(() => expect(row(attachment.path)?.getAttribute('aria-current')).toBe('page'))
    expect(back()?.closest('.file-preview .filename-title')).toBeTruthy()
    await renameTitle('.file-preview', 'attachment', root + '/attachment' + (name.match(/\.[^.]+$/u)?.[0] ?? ''))
    expect(back()?.title).toBe('返回《renamed.md》')
    afterUiEvent(() => back()!.click())
    await vi.waitFor(() => expect(row(renamedTarget)?.getAttribute('aria-pressed')).toBe('true'))
    afterUiEvent(() => back()!.click())
    await vi.waitFor(() => expect(row(source.path)?.getAttribute('aria-pressed')).toBe('true'))
    expect(scroll.scrollTop).toBe(320)
    expect(back()).toBeNull()
  } finally {
    dispose()
    host.remove()
    vi.restoreAllMocks()
  }
})

it('keeps gallery thumbnails mounted while renaming the open Markdown file', async () => {
  const root = '/notes'
  let file = { name: 'album.md', path: root + '/album.md', markdown: true, directory: false }
  vi.spyOn(desktopWorkspace, 'fileApplications').mockResolvedValue({})
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [file] })
  vi.spyOn(desktopWorkspace, 'entries').mockImplementation(async () => [file])
  vi.spyOn(desktopWorkspace, 'rename').mockImplementation(async () => {
    file = { ...file, name: 'renamed.md', path: root + '/renamed.md' }
    return { destination: file.path, activeDocument: file.path, activeDocumentChanged: false }
  })
  const open = vi.spyOn(desktopDocuments, 'open').mockResolvedValue({
    id: 1, total: 1, readonly: false, version: 'v1', gallery: 'portrait',
    blocks: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'assets/a.jpg' } }] }],
  })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  const version = vi.spyOn(desktopAttachments, 'imageVersion').mockResolvedValue('v1')
  const read = vi.spyOn(desktopAttachments, 'readThumbnail').mockResolvedValue(new Blob(['thumbnail'], { type: 'image/jpeg' }))
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  try {
    const row = '[data-workspace-entry="/notes/album.md"] .workspace-row-button'
    await vi.waitFor(() => expect(host.querySelector(row)).toBeTruthy())
    afterUiEvent(() => host.querySelector<HTMLButtonElement>(row)!.click())
    const thumbnail = () => host.querySelector<HTMLImageElement>('.gallery-tile img')
    await vi.waitFor(() => expect(thumbnail()?.src).toBeTruthy())
    const before = thumbnail()!
    const src = before.src
    const input = host.querySelector<HTMLInputElement>('.editor-document .filename-title input')!
    input.focus()
    input.value = 'renamed'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => input.blur())
    await vi.waitFor(() => expect(version).toHaveBeenCalledWith('/notes/renamed.md', 'assets/a.jpg'))
    expect(thumbnail() === before).toBe(true)
    expect(thumbnail()?.src).toBe(src)
    expect(read).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledOnce()
  } finally {
    dispose()
    host.remove()
    vi.restoreAllMocks()
  }
})

it('keeps a Markdown hover preview open while crossing into the frame and scrolling', async () => {
  const pane = document.body.appendChild(document.createElement('div'))
  const mount = pane.appendChild(document.createElement('div'))
  const frame = document.createElement('iframe')
  const editor = createEditor({
    element: mount, scrollRoot: pane, markdown: '[清单](guide.md)', onUpdate() {}, openResource() {},
    mountFilePreview(_href, body) {
      body.append(frame)
      return () => frame.remove()
    },
  })
  vi.useFakeTimers()
  try {
    const link = mount.querySelector('a')!
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, metaKey: true }))
    await vi.advanceTimersByTimeAsync(400)
    const card = document.querySelector<HTMLElement>('.file-hover-preview')!
    link.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: frame }))
    card.dispatchEvent(new MouseEvent('mouseenter'))
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(frame)
    card.dispatchEvent(new MouseEvent('mouseleave', { clientX: 120, clientY: 160 }))
    pane.dispatchEvent(new Event('scroll'))
    await vi.advanceTimersByTimeAsync(250)
    expect(card.isConnected).toBe(true)
    pane.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(250)
    expect(card.isConnected).toBe(false)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
    editor.destroy()
    pane.remove()
  }
})

it('previews a link only while ⌘ is held, and a footnote without it', async () => {
  const pane = document.body.appendChild(document.createElement('div'))
  const mount = pane.appendChild(document.createElement('div'))
  const editor = createEditor({ element: mount, scrollRoot: pane, markdown: '[网站](https://example.org)[^1]\n\n[^1]: 脚注', onUpdate() {}, openResource() {} })
  vi.useFakeTimers()
  const card = () => document.querySelector('.link-hover-preview')
  const wait = () => vi.advanceTimersByTimeAsync(400)
  const key = (type: string, name: string, more = {}) => document.body.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, ...more }))
  const link = mount.querySelector('a[href]')!
  const hover = (target: Element, type: string, metaKey = false) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, metaKey }))
  try {
    hover(link, 'mouseover')
    await wait()
    expect(card()).toBeNull()
    // Already over the link: pressing the key brings it up. It stays after letting go, to be read and used.
    key('keydown', 'Meta')
    await wait()
    expect(card()?.classList.contains('web-hover-preview')).toBe(true)
    key('keyup', 'Meta')
    await wait()
    expect(card()).toBeTruthy()
    hover(link, 'mouseout')
    await wait()
    expect(card()).toBeNull()
    // Away from the link the key means nothing here, and neither does a shortcut over it.
    key('keydown', 'Meta')
    await wait()
    expect(card()).toBeNull()
    hover(link, 'mouseover')
    key('keydown', 'Meta')
    key('keydown', 'c', { metaKey: true })
    await wait()
    expect(card()).toBeNull()
    key('keyup', 'Meta')
    hover(link, 'mouseout')
    hover(mount.querySelector('[data-footnote-ref]')!, 'mouseover')
    await wait()
    expect(card()?.textContent).toContain('脚注')
  } finally {
    vi.useRealTimers()
    editor.destroy()
    pane.remove()
  }
})
