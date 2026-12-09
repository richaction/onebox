import { afterEach, expect, it, vi } from 'vitest'
import { afterUiEvent } from './uiEvents'
import { createEditor, type EditorHandle } from '../src/core/editor'
import { browserSource, linkRangeAt, revealBrowserSource, setBrowserSource } from '../src/core/browserSource'
import { linkPosition } from '../src/core/footnoteNavigation'
import { browserAddress } from '../src/io/browser'

let handle: EditorHandle | undefined
let root: HTMLElement | undefined

function mount(markdown: string, openResource = vi.fn()) {
  root = document.createElement('div')
  const element = document.createElement('div')
  root.append(element)
  document.body.append(root)
  handle = createEditor({ element, scrollRoot: root, markdown, onUpdate() {}, openResource })
  return { editor: handle.editor, element, openResource }
}

afterEach(() => {
  handle?.destroy()
  root?.remove()
  handle = undefined
  root = undefined
})

it('opens a web link in the side browser on ⌘-click and in the default browser on ⌘⇧-click', () => {
  const { element, openResource, editor } = mount('看 [Native Shell](https://nsh.dev/) 的介绍')
  const link = element.querySelector('a')!
  const click = (init: MouseEventInit) => afterUiEvent(() => link.dispatchEvent(new MouseEvent('click',
    { button: 0, bubbles: true, cancelable: true, ...init })))

  click({ metaKey: true })
  expect(openResource).toHaveBeenCalledExactlyOnceWith('https://nsh.dev/', { from: linkPosition(editor.view, link) })
  openResource.mockClear()

  click({ metaKey: true, shiftKey: true })
  expect(openResource).toHaveBeenCalledExactlyOnceWith('https://nsh.dev/', { external: true })
  openResource.mockClear()

  // Shift alone still extends the selection; it never opens the link.
  click({ shiftKey: true })
  expect(openResource).not.toHaveBeenCalled()
})

it('follows the source link through edits, reveals it, and lets go once the link is deleted', () => {
  const { editor, element } = mount('看 [Native Shell](https://nsh.dev/) 的介绍')
  const view = editor.view
  const source = linkRangeAt(view.state, linkPosition(view, element.querySelector('a')!)!)!
  expect(source.href).toBe('https://nsh.dev/')
  expect(view.state.doc.textBetween(source.from, source.to)).toBe('Native Shell')

  setBrowserSource(view, source)
  expect(element.querySelector('.editor-browser-source')?.textContent).toBe('Native Shell')

  // Typing before the link moves it; the highlight moves with it.
  view.dispatch(view.state.tr.insertText('先', 1))
  const moved = browserSource(view.state)!
  expect(view.state.doc.textBetween(moved.from, moved.to)).toBe('Native Shell')
  expect(element.querySelector('.editor-browser-source')?.textContent).toBe('Native Shell')

  expect(revealBrowserSource(view)).toBe(true)
  expect(view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)).toBe('Native Shell')

  view.dispatch(view.state.tr.delete(moved.from, moved.to))
  expect(browserSource(view.state)).toBeUndefined()
  expect(element.querySelector('.editor-browser-source')).toBeNull()
  expect(revealBrowserSource(view)).toBe(false)
})

it('ignores a position that is not inside a link', () => {
  const { editor } = mount('没有链接的段落')
  expect(linkRangeAt(editor.state, 2)).toBeUndefined()
})

it('turns address bar input into web addresses only', () => {
  expect(browserAddress('nsh.dev')).toBe('https://nsh.dev/')
  expect(browserAddress('  https://nsh.dev/docs  ')).toBe('https://nsh.dev/docs')
  expect(browserAddress('http://localhost:3000')).toBe('http://localhost:3000/')
  expect(browserAddress('file:///etc/passwd')).toBeUndefined()
  expect(browserAddress('javascript:alert(1)')).toBeUndefined()
  expect(browserAddress('two words')).toBeUndefined()
  expect(browserAddress('notahost')).toBeUndefined()
})

it('drives the native view from the panel: open, follow page events, hand off, step aside for dialogs', async () => {
  const { createComponent, createSignal } = await import('solid-js')
  const { render } = await import('@solidjs/web')
  const { sideBrowser } = await import('../src/io/browser')
  const { default: BrowserPanel } = await import('../src/ui/BrowserPanel')
  let emit: (event: import('../src/io/browser').BrowserEvent) => void = () => {}
  const mocks = [
    vi.spyOn(sideBrowser, 'open').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'bounds').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'visible').mockResolvedValue(undefined),
    vi.spyOn(sideBrowser, 'events').mockImplementation(async (callback) => { emit = callback; return () => {} }),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const [request, setRequest] = createSignal({ url: 'https://nsh.dev/', id: 1 })
  const onExternal = vi.fn()
  const onSource = vi.fn()
  const dispose = render(() => createComponent(BrowserPanel, {
    get request() { return request() }, source: 'Native Shell', onSource, onExternal, onClose() {},
  }), host)
  try {
    await vi.waitFor(() => expect(sideBrowser.open).toHaveBeenCalledWith('https://nsh.dev/', expect.objectContaining({ width: expect.any(Number) })))
    const field = host.querySelector<HTMLInputElement>('.browser-address input')!
    expect(field.value).toBe('https://nsh.dev/')

    await vi.waitFor(() => expect(sideBrowser.events).toHaveBeenCalled())
    afterUiEvent(() => emit({ kind: 'loaded', url: 'https://nsh.dev/docs' }))
    expect(field.value).toBe('https://nsh.dev/docs')
    expect(host.querySelector('.browser-loading')).toBeNull()

    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="在默认浏览器打开"]')!.click())
    expect(onExternal).toHaveBeenCalledExactlyOnceWith('https://nsh.dev/docs')
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.browser-source')!.click())
    expect(onSource).toHaveBeenCalledOnce()

    // A new link opens in the same view.
    afterUiEvent(() => setRequest({ url: 'https://example.org/', id: 2 }))
    await vi.waitFor(() => expect(sideBrowser.open).toHaveBeenLastCalledWith('https://example.org/', expect.anything()))

    // A modal dialog would be hidden behind the native view, so the view steps aside.
    const dialog = document.createElement('dialog')
    document.body.append(dialog)
    dialog.setAttribute('open', '')
    await vi.waitFor(() => expect(sideBrowser.visible).toHaveBeenLastCalledWith(false))
    dialog.remove()
    await vi.waitFor(() => expect(sideBrowser.visible).toHaveBeenLastCalledWith(true))
  } finally {
    dispose()
    host.remove()
    mocks.forEach((mock) => mock.mockRestore())
  }
})
