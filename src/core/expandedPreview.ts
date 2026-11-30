import { enableExpandedPreviewZoom } from './expandedPreviewZoom'

export function showExpandedPreview(
  trigger: HTMLElement, kind: 'mermaid' | 'echarts' | 'image' | 'math',
  draw: (target: HTMLElement) => (() => void) | void, onClose: () => void,
) {
  const document = trigger.ownerDocument
  const label = { image: '图片预览', mermaid: 'Mermaid 图', echarts: 'ECharts 图表', math: '公式预览' }[kind]
  const dialog = document.createElement('dialog')
  dialog.className = 'rich-preview-dialog'
  dialog.setAttribute('aria-label', label)
  const bar = document.createElement('header')
  bar.className = 'rich-preview-dialog-bar'
  const title = document.createElement('span')
  title.textContent = label
  title.tabIndex = -1
  title.autofocus = true
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'rich-preview-close'
  close.dataset.activateOnRelease = ''
  close.setAttribute('aria-label', '关闭放大预览')
  close.title = '关闭（Esc）'
  close.onclick = () => dialog.close()
  bar.append(title, close)

  const viewport = document.createElement('div')
  viewport.className = 'rich-preview-dialog-viewport'
  viewport.tabIndex = 0
  viewport.setAttribute('role', 'region')
  viewport.setAttribute('aria-label', '放大预览区域')
  const content = document.createElement('div')
  content.className = 'rich-preview-dialog-content'
  content.dataset.kind = kind
  // Size the preview surface before chart initialization measures its canvas.
  content.dataset.zoomable = ''
  viewport.dataset.navigable = ''
  viewport.append(content)
  dialog.append(bar, viewport)

  let dispose: (() => void) | void
  let navigation: ReturnType<typeof enableExpandedPreviewZoom> | undefined
  const destroy = () => {
    navigation?.destroy()
    navigation = undefined
    const cleanup = dispose
    dispose = undefined
    cleanup?.()
    dialog.remove()
  }
  dialog.addEventListener('close', () => {
    if (!dialog.isConnected) return
    destroy()
    if (trigger.isConnected) trigger.focus({ preventScroll: true })
    onClose()
  })
  let pressedBackdrop = false
  dialog.addEventListener('pointerdown', (event) => { pressedBackdrop = event.target === dialog })
  dialog.addEventListener('click', (event) => {
    if (pressedBackdrop && event.target === dialog) dialog.close()
    pressedBackdrop = false
  })

  const host = trigger.closest('.app') ?? document.body
  host.append(dialog)
  dialog.showModal()
  try {
    dispose = draw(content)
    const media = content.firstElementChild
    if (media instanceof SVGSVGElement || media instanceof HTMLElement) {
      navigation = enableExpandedPreviewZoom(viewport, content, media)
      bar.insertBefore(navigation.toolbar, close)
    }
  } catch (error) {
    content.textContent = '预览失败 · ' + (error instanceof Error ? error.message : String(error))
  }
  if (!navigation) {
    delete content.dataset.zoomable
    delete viewport.dataset.navigable
  }
  return destroy
}
