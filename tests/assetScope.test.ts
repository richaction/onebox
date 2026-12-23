import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import type { AssetReport } from '../src/io/tauri'
import AssetCheckDialog from '../src/ui/AssetCheckDialog'
import WorkspaceSidebar from '../src/ui/WorkspaceSidebar'
import { afterUiEvent } from './uiEvents'

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

const asset = (version: string | null, ...documents: string[]) =>
  ({ version, size: 10, sources: documents.map(document => ({ document, href: 'x' })) })
const report: AssetReport = { roots: ['/n'], documents: 3, issues: [], assets: {
  '/n/assets/shared.png': asset('v', '/n/a.md', '/n/sub/b.md'),
  '/n/assets/top-unused.png': asset('v'),
  '/n/assets/gone.png': asset(null, '/n/a.md'),
  '/n/sub/deep/er/lost.png': asset(null, '/n/sub/deep/er/c.md'),
  '/n/sub/assets/own.png': asset('v', '/n/sub/b.md'),
  '/n/sub/assets/sub-unused.png': asset('v'),
  '/n/sub2/assets/other.png': asset('v'),
} }

async function check(folder: string) {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(AssetCheckDialog, {
    actions: { scan: async () => report, trash: vi.fn(), source: vi.fn() },
    folder, owner: () => '/n', onOpen() {}, onRemoved() {}, onClose() {},
  }), host)
  const filter = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.asset-check-filters button')].find(el => el.textContent!.startsWith(label))
  await vi.waitFor(() => expect(host.querySelector('.asset-check-row')).toBeTruthy())
  const first = host.querySelector('.asset-check-filters [aria-pressed=true]')!.textContent
  afterUiEvent(() => filter('全部')!.click())
  const names = [...host.querySelectorAll('.asset-check-file strong')].map(el => el.textContent).sort()
  const result = { names, first }
  dispose()
  return result
}

it('starts with the broken links at any depth of a folder, but leaves out a folder with a similar name', async () => {
  const { names, first } = await check('/n/sub')
  expect(names).toEqual(['lost.png', 'own.png', 'shared.png', 'sub-unused.png'])
  expect(first).toMatch(/1$/)
  expect(first).toContain('失效')
})

it('lists everything for a workspace root', async () => {
  expect((await check('/n')).names).toHaveLength(7)
})

it('checks the folder of a document, or the folder itself', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const entry = (name: string, directory: boolean, markdown = false) => ({ name, path: '/work/' + name, directory, markdown })
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root: '/work', entries: [entry('docs', true), entry('assets', true), entry('a.md', false, true), entry('b.pdf', false)] },
    visible: true, restoring: false, active: null, revision: 0,
    assetCheck: { scan: async () => ({ ...report, assets: {} }), trash: vi.fn(), source: vi.fn() },
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const labels = (name: string) => {
    afterUiEvent(() => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="/work/${name}"] > .workspace-row-action`)!.click())
    return [...document.querySelectorAll('button')].map(el => el.textContent!).filter(text => /附件/.test(text))
  }
  try {
    expect(labels('b.pdf')).toEqual([])
    for (const [name, folder] of [['docs', '/work/docs'], ['assets', '/work/assets'], ['a.md', '/work']]) {
      expect(labels(name)).toEqual(['附件检查…'])
      afterUiEvent(() => [...document.querySelectorAll('button')].find(el => el.textContent === '附件检查…')!.click())
      expect(host.querySelector('.asset-check header span')?.getAttribute('title')).toBe(folder)
      await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('.asset-check header button')!.disabled).toBe(false))
      afterUiEvent(() => host.querySelector<HTMLButtonElement>('.asset-check header button')!.click())
    }
  } finally { dispose() }
})
