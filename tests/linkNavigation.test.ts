import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { expect, it, vi } from 'vitest'
import App from '../src/App'
import { desktopAttachments, desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))

vi.mock('../src/ui/ViewerFrame', () => ({ default: () => null }))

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
  const host = document.body.appendChild(document.createElement('div'))
  const row = (path: string) => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="${path}"] .workspace-row-button`)
  const back = () => host.querySelector<HTMLButtonElement>('[aria-label="返回原文"]')
  const renameTitle = async (header: string, stem: string, destination: string) => {
    const input = host.querySelector<HTMLInputElement>(header + ' .filename-title input')!
    input.focus()
    input.value = stem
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
    afterUiEvent(() => host.querySelector('.ProseMirror a')!.dispatchEvent(
      new MouseEvent('click', { metaKey: true, bubbles: true, cancelable: true })))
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
