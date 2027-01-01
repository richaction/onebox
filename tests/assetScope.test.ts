import { createComponent } from 'solid-js'
import { render } from '@solidjs/web'
import { afterEach, expect, it, vi } from 'vitest'
import { autoCleanAssets, scheduleAssetMaintenance, setAutoCleanAssets } from '../src/io/assetMaintenance'
import WorkspaceSidebar from '../src/ui/WorkspaceSidebar'
import { afterUiEvent } from './uiEvents'

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

it('omits manual attachment actions for files and folders', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const entry = (name: string, directory: boolean, markdown = false) => ({ name, path: '/work/' + name, directory, markdown })
  const dispose = render(() => createComponent(WorkspaceSidebar, {
    workspace: { root: '/work', entries: [entry('docs', true), entry('assets', true), entry('a.md', false, true), entry('b.pdf', false)] },
    visible: true, restoring: false, active: null, revision: 0,
    onOpen: vi.fn(), onOpenFile: vi.fn(), onOpenWorkspace: vi.fn(), onRevealLocation: vi.fn(),
    onCreate: vi.fn(), onTrash: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onPaste: vi.fn(),
  }), host)
  const labels = (name: string) => {
    afterUiEvent(() => host.querySelector<HTMLButtonElement>(`[data-workspace-entry="/work/${name}"] > .workspace-row-action`)!.click())
    return [...document.querySelectorAll('button')].map(el => el.textContent!).filter(text => /附件/.test(text))
  }
  try {
    expect(labels('b.pdf')).toEqual([])

    expect(labels('docs')).toEqual([])
    expect(labels('a.md')).toEqual([])
  } finally { dispose() }
})

it('waits for idle time, respects opt-out and stops on unmount', async () => {
  vi.useFakeTimers()
  const check = vi.fn(async () => {})
  let ready = false
  const stop = scheduleAssetMaintenance(() => ready, check)
  try {
    expect(autoCleanAssets()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(check).not.toHaveBeenCalled()
    ready = true
    await vi.advanceTimersByTimeAsync(40_000)
    window.dispatchEvent(new Event('keydown'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(check).toHaveBeenCalledTimes(1)
    setAutoCleanAssets(false)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(check).toHaveBeenCalledTimes(1)
    stop()
    setAutoCleanAssets(true)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(check).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    localStorage.removeItem('onebox.autoCleanAssets')
    vi.useRealTimers()
  }
})
