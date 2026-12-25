import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { expect, it, vi } from 'vitest'
import App from '../src/App'
import { desktopDocuments, desktopWorkspace } from '../src/io/tauri'
import { knowledge } from '../src/io/knowledge'
import { afterUiEvent } from './uiEvents'

vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: async () => null,
  convertFileSrc: (path: string) => 'asset://localhost/' + encodeURIComponent(path),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))

it('opens a result of the search over all notes at its place, again in the same note', async () => {
  const root = '/notes'
  const path = root + '/plan.md'
  vi.spyOn(desktopWorkspace, 'restoreRoot').mockResolvedValue({ root, entries: [{ name: 'plan.md', path, markdown: true, directory: false }] })
  const text = (value: string) => ({ type: 'paragraph', content: [{ type: 'text', text: value }] })
  const heading = { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '策略' }] }
  const open = vi.spyOn(desktopDocuments, 'open').mockResolvedValue({ id: 1, total: 3, readonly: false, version: 'v1', blocks: [text('定价之前'), heading, text('谈定价')] })
  vi.spyOn(desktopDocuments, 'release').mockResolvedValue(undefined)
  vi.spyOn(knowledge, 'scan').mockResolvedValue(false)
  const hits = [{ id: 2, heading: '策略', nth: 0, trail: '策略', text: '谈定价' }, { id: 1, heading: '', nth: 0, trail: '', text: '定价之前' }]
  vi.spyOn(knowledge, 'search').mockResolvedValue([{ path, root, name: 'plan.md', modified: 0, matches: 2, hits }])
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(App, {}), host)
  const choose = async (row: number) => {
    afterUiEvent(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })))
    const field = await vi.waitFor(() => {
      expect(host.querySelectorAll('.note-search [role=option]:not(.note-search-ask)')).toHaveLength(2)
      return host.querySelector<HTMLInputElement>('.note-search input')!
    })
    field.value = '定价'
    afterUiEvent(() => field.dispatchEvent(new InputEvent('input', { bubbles: true })))
    await vi.waitFor(() => expect(host.querySelector('.note-search mark')).toBeTruthy())
    afterUiEvent(() => host.querySelectorAll<HTMLElement>('.note-search [role=option]:not(.note-search-ask)')[row].click())
    expect(host.querySelector('.note-search')).toBeNull()
  }
  try {
    await vi.waitFor(() => expect(host.querySelector('.workspace-search')).toBeTruthy())
    await choose(0)
    await vi.waitFor(() => expect(host.querySelector('.md-find [role=status]')?.textContent).toBe('2 / 2'))
    expect(host.querySelector<HTMLInputElement>('.md-find input')?.value).toBe('定价')
    await choose(1)
    await vi.waitFor(() => expect(host.querySelector('.md-find [role=status]')?.textContent).toBe('1 / 2'))
    expect(open).toHaveBeenCalledTimes(1)
  } finally { dispose() }
})
