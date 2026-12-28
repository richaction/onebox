import { t } from '../i18n'
import { tableColumnLines } from './tableColumns'
import { galleryImageCount, pairedGalleryTail } from './imageGallery'
import { markedVideo, videoPreview } from './video'
import { reportVideoShape } from './videoRows'
import { registerMediaTarget } from './attachmentLinks'
import type { WatchImage } from './imageAssetCache'
import type { EditorView } from '@tiptap/pm/view'
import { closeHistory } from '@tiptap/pm/history'
import { codeLanguage, codeLanguageIds } from './codeLanguages'
import { codeLanguageMenu } from './codeLanguageMenu'
import { applyDiagramSize, chartFenceSizing, defaultChartScale, maxChartScale, minChartScale } from './chartSizing'
import type { createCodeHighlight } from './codeHighlight'
import { richLanguage, watchRichBlock } from './richBlock'
import { RichPreviewCache } from './richPreviewCache'
import { continueAfterBlock, isDisplayMath } from './editorCaret'
import { unwrapMermaidFence } from './mermaidFence'
import { openSourceDialog, sourceEditButton } from './sourceDialog'
import { bindSourceCopy } from './sourceCopy'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import { bindResizeHandles } from './resizeHandles'
import type { PresentBlock } from './viewport/blockNodeView'
import type { HeightCache } from './viewport/heights'

const selectableLanguages = [...codeLanguageIds, 'html', 'c']
  .map((id) => ({ id, label: codeLanguage(id).label }))
  .sort((a, b) => a.label.localeCompare(b.label, 'en'))
const languageChoices = [
  { id: '', label: 'TXT' },
  ...selectableLanguages,
]
const selectableIds = new Set(languageChoices.map(({ id }) => id))

let nextRichBlock = 0

export function keepTableCaretVisible(view: EditorView) {
  const { $head } = view.state.selection
  for (let depth = $head.depth; depth > 0; depth--) {
    const role = $head.node(depth).type.spec.tableRole
    if (role !== 'cell' && role !== 'header_cell') continue
    const cell = view.nodeDOM($head.before(depth)) as HTMLTableCellElement | null
    const scroller = cell?.closest<HTMLElement>('.table-scroll[data-overflow]')
    if (!cell || !scroller) return

    const pin = Number.parseFloat(scroller.style.scrollPaddingInlineStart) || 0
    if (pin && cell.cellIndex === 0) return
    const rtl = getComputedStyle(scroller).direction === 'rtl'
    const bounds = scroller.getBoundingClientRect()
    const caret = view.coordsAtPos($head.pos)
    const left = bounds.left + (rtl ? 0 : pin) + 4
    const right = bounds.right - (rtl ? pin : 0) - 4
    if (caret.left < left) scroller.scrollLeft += caret.left - left
    else if (caret.right > right) scroller.scrollLeft += caret.right - right
    return
  }
}

export function createBlockPresentation(highlight: ReturnType<typeof createCodeHighlight>, heights: HeightCache,
  resolveVideo?: (href: string) => Promise<string>, documentContext?: () => string | null, watchImage?: WatchImage) {
  const previewCache = new RichPreviewCache()
  const languageMenus = new Set<ReturnType<typeof codeLanguageMenu>>()
  const chartThemeRefreshers = new Set<() => void>()
  const present: PresentBlock = (node, rendered, view, getPos) => {
    const { dom, contentDOM } = rendered
    const document = dom.ownerDocument

    if (node.type.name === 'horizontalRule') {
      dom.onmousedown = event => {
        if (view.editable && event.button === 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) event.preventDefault()
      }
      dom.onclick = (event) => {
        if (!view.editable || view.composing || event.defaultPrevented || event.button !== 0 ||
          event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
        selectPreviewObject(view, getPos)
      }
      return rendered
    }

    if (node.type.name === 'paragraph') {
      const asset = resolveVideo && markedVideo(node)
      if (asset && resolveVideo) {
        return videoPreview(document, asset, resolveVideo, {
          view, getPos, document: documentContext?.(), watchImage,
          onShape: ratio => reportVideoShape(view, asset.href, ratio),
        })
      }
      const updateContent = (paragraph: typeof node) => {
        const count = galleryImageCount(paragraph)
        if (count) dom.dataset.galleryTail = String(pairedGalleryTail(count))
        else delete dom.dataset.galleryTail
        dom.toggleAttribute('data-display-math', isDisplayMath(paragraph))
        dom.toggleAttribute('data-standalone-image', paragraph.childCount === 1 && paragraph.firstChild?.type.name === 'image')
      }
      updateContent(node)
      return { ...rendered, updateContent }
    }

    if (node.type.name === 'table') {
      const frame = document.createElement('div')
      frame.className = 'table-frame'
      const scroller = document.createElement('div')
      scroller.className = 'table-scroll'
      const table = dom as HTMLTableElement
      // Column geometry is CSS-driven. ProseMirror still owns and edits <tbody>.
      table.style.removeProperty('min-width')
      table.style.removeProperty('width')
      scroller.append(table)
      frame.append(scroller)
      const lines = tableColumnLines(node, table, scroller, view, getPos)
      const updateEdge = () => {
        const remaining = scroller.scrollWidth - scroller.clientWidth - Math.abs(scroller.scrollLeft)
        frame.toggleAttribute('data-more-columns', remaining > 1)
      }
      const size = new ResizeObserver(() => {
        const width = scroller.clientWidth
        const overflowing = scroller.scrollWidth > width + 1
        const firstColumn = table.rows[0]?.cells[0]?.offsetWidth ?? 0
        const pinFirst = overflowing && firstColumn > 0 && firstColumn * 2 < width
        scroller.toggleAttribute('data-pin-first', pinFirst)
        const inset = pinFirst ? `${firstColumn}px` : '0px'
        if (scroller.style.scrollPaddingInlineStart !== inset) scroller.style.scrollPaddingInlineStart = inset
        lines.place()
        updateEdge()
        if (scroller.hasAttribute('data-overflow') === overflowing) return
        scroller.toggleAttribute('data-overflow', overflowing)
        if (overflowing) {
          scroller.tabIndex = 0
          scroller.setAttribute('role', 'region')
          scroller.setAttribute('aria-label', t('Horizontally scrollable table'))
        } else {
          scroller.removeAttribute('tabindex')
          scroller.removeAttribute('role')
          scroller.removeAttribute('aria-label')
        }
      })
      size.observe(scroller)
      size.observe(table)
      scroller.addEventListener('scroll', updateEdge, { passive: true })
      return {
        dom: frame,
        contentDOM,
        destroy() {
          size.disconnect()
          lines.destroy()
          scroller.removeEventListener('scroll', updateEdge)
        },
        stopEvent(event) {
          if (lines.owns(event.target)) return true
          if (event.target !== scroller || event.type !== 'keydown') return false
          const key = (event as KeyboardEvent).key
          if (key === 'ArrowLeft' || key === 'ArrowRight') {
            event.preventDefault()
            scroller.scrollLeft += key === 'ArrowLeft' ? -80 : 80
          }
          return true
        },
      }
    }

    if (node.type.name !== 'codeBlock' || !contentDOM) return rendered

    const frame = document.createElement('div')
    frame.className = 'code-frame'
    const info: string = node.attrs.language?.trim() ?? ''
    const language = codeLanguage(info)
    const rich = richLanguage(info)
    frame.dataset.language = language.id ?? 'plain'
    contentDOM.setAttribute('spellcheck', 'false')

    const toolbar = document.createElement('div')
    toolbar.className = 'code-toolbar'
    toolbar.contentEditable = 'false'
    toolbar.dataset.activateOnRelease = ''
    let menu: ReturnType<typeof codeLanguageMenu> | undefined
    if (!rich) {
      const picker = document.createElement('div')
      picker.className = 'code-language-picker'
      const lowerName = language.name.toLowerCase()
      const selected = language.automatic ? '' : selectableIds.has(lowerName) ? lowerName
        : language.id ?? (language.plain ? '' : language.name)
      const selectedLanguage = languageChoices.find(({ id }) => id === selected) ?? { id: selected, label: language.label }
      const options = selectableIds.has(selected) ? languageChoices : [...languageChoices, selectedLanguage]
      menu = codeLanguageMenu(document, options, selectedLanguage, (id) => {
        const pos = getPos()
        if ((!language.automatic && id === selected) || !view.editable || pos === undefined || view.state.doc.nodeAt(pos) !== current) return
        const suffix = info.slice(language.name.length)
        view.dispatch(view.state.tr.setNodeAttribute(pos, 'language', (id || 'text') + suffix))
        const block = view.nodeDOM(pos)
        if (block instanceof HTMLElement) block.querySelector<HTMLButtonElement>('.code-language')?.focus({ preventScroll: true })
      })
      menu.trigger.disabled = !view.editable
      picker.append(menu.trigger)
      toolbar.append(picker)
      languageMenus.add(menu)
    }

    const actions = document.createElement('div')
    actions.className = 'code-actions'
    const copy = document.createElement('button')
    let current = node
    const disposeCopy = bindSourceCopy(copy, () => current.textContent, rich ? t('Copy source') : t('Copy code'))
    actions.append(copy)
    toolbar.append(actions)
    const continueButton = document.createElement('button')
    continueButton.type = 'button'
    continueButton.className = 'code-continue'
    continueButton.contentEditable = 'false'
    continueButton.setAttribute('data-activate-on-release', '')
    continueButton.tabIndex = -1
    continueButton.setAttribute('aria-hidden', 'true')
    continueButton.onmousedown = (event) => { if (event.button === 0) event.preventDefault() }
    continueButton.onclick = () => {
      const pos = getPos()
      if (pos !== undefined) continueAfterBlock(view, pos)
    }
    frame.append(toolbar)
    let richPreview: ReturnType<typeof watchRichBlock> | undefined
    let sourceEditor: ReturnType<typeof openSourceDialog> | undefined
    let disposeActivation: (() => void) | undefined
    let chartHandles: ReturnType<typeof bindResizeHandles> | undefined
    let updateChartScale: (() => void) | undefined
    if (rich) {
      frame.dataset.rich = rich
      toolbar.classList.add('object-toolbar')
      const name = rich === 'mermaid' ? 'Mermaid' : 'ECharts'
      const documentId = documentContext?.()
      const position = getPos()
      const chartViewport = document.createElement('div')
      chartViewport.className = 'chart-viewport'
      chartViewport.contentEditable = 'false'
      const surface = document.createElement('div')
      surface.className = 'chart-surface'
      chartViewport.append(surface)
      const preview = document.createElement('div')
      preview.className = 'rich-preview'
      preview.dataset.engine = rich
      preview.id = `onebox-chart-${++nextRichBlock}`
      preview.contentEditable = 'false'
      if (rich === 'mermaid') preview.title = t('Click to select, then click again to preview')
      preview.tabIndex = 0
      preview.setAttribute('role', 'button')
      preview.setAttribute('aria-label', t('Select block {0}', name))
      dom.hidden = true
      surface.append(preview, toolbar)
      frame.append(chartViewport)

      const sizing = () => chartFenceSizing(String(current.attrs.language ?? '').trim())
      const paintScale = (scale: number) => {
        frame.style.setProperty('--chart-scale', String(scale / 100))
        chartHandles?.paint(scale)
      }
      chartHandles = bindResizeHandles(surface, {
        className: 'editor-chart-resize',
        label: name + t(' chart'),
        min: minChartScale,
        max: maxChartScale,
        editable: () => view.editable,
        acceptsTap: (event) => !view.composing && event.button === 0 &&
          !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey,
        width: () => sizing().scale,
        measureDrag: () => {
          const start = surface.getBoundingClientRect().width
          if (!start) return
          const column = chartViewport.getBoundingClientRect().width
          const scale = sizing().scale
          let fit = start * defaultChartScale / scale
          if (scale > defaultChartScale) {
            // Read the responsive baseline once, before the first drag frame.
            surface.style.setProperty('--chart-scale', '1')
            fit = surface.getBoundingClientRect().width
            surface.style.removeProperty('--chart-scale')
          }
          return (delta) => {
            const width = start + delta
            if (width <= fit) return defaultChartScale * width / fit
            if (column <= fit) return maxChartScale
            return defaultChartScale + (maxChartScale - defaultChartScale) * (width - fit) / (column - fit)
          }
        },
        paint: paintScale,
        restore: () => paintScale(sizing().scale),
        commit: (width) => {
          const { language, scale } = sizing()
          const next = width ?? defaultChartScale
          const pos = getPos()
          if (!view.editable || pos === undefined || view.state.doc.nodeAt(pos) !== current || next === scale) {
            paintScale(scale)
            return
          }
          const info = next === defaultChartScale ? language : `${language} onebox-scale=${next}`
          view.dispatch(closeHistory(view.state.tr.setNodeAttribute(pos, 'language', info)))
        },
      })
      updateChartScale = () => paintScale(sizing().scale)
      updateChartScale()

      const select = () => selectPreviewObject(view, getPos)
      const showPreview = () => { if (select()) richPreview?.openExpanded() }

      if (rich === 'echarts') {
        const expand = document.createElement('button')
        expand.type = 'button'
        expand.dataset.activateOnRelease = ''
        expand.title = t('Expand ECharts chart')
        expand.setAttribute('aria-label', expand.title)
        expand.textContent = '⛶'
        expand.onclick = showPreview
        actions.append(expand)
      }

      const editSource = () => {
        const pos = getPos()
        if (!view.editable || sourceEditor?.dialog.open || pos === undefined || view.state.doc.nodeAt(pos) !== current) return
        const original = current
        // Keep the block mounted in the virtualized editor while its dialog has focus.
        if (!select() || !frame.isConnected) return
        sourceEditor = openSourceDialog(preview, t('{0} source', name), original.textContent, false, (value) => {
          sourceEditor = undefined
          const { state } = view
          const tr = state.tr
          const start = getPos()
          if (value !== undefined && start !== undefined && view.editable && state.doc.nodeAt(start) === original) {
            const next = rich === 'mermaid' ? unwrapMermaidFence(value) ?? value : value
            if (next !== original.textContent) {
              closeHistory(tr)
              const end = start + original.nodeSize - 1
              if (next) tr.replaceWith(start + 1, end, state.schema.text(next))
              else tr.delete(start + 1, end)
            }
          }
          if (tr.docChanged) view.dispatch(tr)
          if (frame.isConnected) view.focus()
        })
      }
      actions.append(sourceEditButton(document, t('Edit {0} source', name), editSource))
      const diagnostic = document.createElement('div')
      diagnostic.className = 'mermaid-diagnostic'
      diagnostic.setAttribute('role', 'status')
      diagnostic.contentEditable = 'false'
      diagnostic.hidden = true
      if (rich === 'mermaid') frame.append(diagnostic)
      let appliedSize = heights.getDiagram(current)
      if (appliedSize) applyDiagramSize(chartViewport, appliedSize)
      richPreview = watchRichBlock(preview, rich, node.textContent, {
        restoreSelection: select,
        diagramSize: (width, height) => {
          const size = { width, height }
          heights.setDiagram(current, size)
          if (appliedSize?.width === width && appliedSize.height === height) return
          appliedSize = size
          const scroller = frame.closest('.editor-scroll')
          const bottom = scroller ? frame.getBoundingClientRect().bottom : undefined
          applyDiagramSize(chartViewport, size)
          if (scroller && bottom !== undefined && bottom <= scroller.getBoundingClientRect().top) {
            scroller.scrollTop += frame.getBoundingClientRect().bottom - bottom
          }
        },
        report: (message) => {
          diagnostic.textContent = message
          diagnostic.hidden = !message
        },
      }, previewCache, () => current.content, source => documentId && position !== undefined
        ? JSON.stringify([documentId, position, rich, source]) : undefined)
      registerMediaTarget(surface, { kind: rich, openPreview: showPreview, snapshot: richPreview.snapshot }, getPos)
      chartThemeRefreshers.add(richPreview.refreshTheme)
      disposeActivation = bindPreviewActivation(preview, {
        view: () => view,
        getPos,
        select: () => { if (select()) richPreview?.preparePreview() },
        preview: rich === 'mermaid' ? showPreview : undefined,
        edit: editSource,
      })
    }
    frame.append(dom)
    frame.append(continueButton)

    actions.onmousedown = (event) => event.preventDefault()

    const syntax = rich ? undefined : highlight?.watch(frame, contentDOM, node, (detected) => {
      if (!language.automatic) return
      frame.dataset.language = detected ?? 'plain'
      menu?.setCurrent(detected ? { id: detected, label: codeLanguage(detected).label } : languageChoices[0])
    })
    return {
      dom: frame,
      contentDOM,
      updateContent(next) {
        const changedScale = current.attrs.language !== next.attrs.language
        current = next
        if (changedScale) updateChartScale?.()
        syntax?.update(next)
        richPreview?.update(next.textContent)
      },
      stopEvent: (event) => event.target === continueButton || toolbar.contains(event.target as Node | null)
        || (event.target as Element)?.closest?.('.chart-viewport, .mermaid-diagnostic') != null,
      destroy() {
        if (menu) {
          menu.close()
          languageMenus.delete(menu)
        }
        sourceEditor?.destroy()
        disposeActivation?.()
        disposeCopy()
        syntax?.destroy()
        chartHandles?.destroy()
        if (richPreview) {
          chartThemeRefreshers.delete(richPreview.refreshTheme)
          richPreview.destroy()
        }
      },
    }
  }
  return {
    present,
    clearPreviews: () => previewCache.clear(),
    refreshChartTheme: () => { for (const refresh of chartThemeRefreshers) refresh() },
    setEditable(editable: boolean) {
      for (const menu of languageMenus) {
        menu.trigger.disabled = !editable
        if (!editable) menu.close()
      }
    },
  }
}
