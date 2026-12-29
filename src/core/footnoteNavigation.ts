import { t } from '../i18n'
import { position } from '@ui-sdk/core'
import type { Node as DocumentNode, NodeType } from '@tiptap/pm/model'
import { Plugin, PluginKey, Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isRelativeResource } from './attachmentLinks'

const origin = new PluginKey<number | null>('footnote-origin')

/** How a link was opened: `external` asks for the default browser; `from` is the link's document position. */
export interface LinkOpening { external?: boolean; from?: number }

export interface LinkPreviewOptions {
  openResource?: (href: string, how?: LinkOpening) => void
  /** Web links can open in the side browser; the hover card then offers it beside the default browser. */
  sideBrowser?: boolean
  mountFilePreview?: (href: string, body: HTMLElement, close: () => void) => () => void
  readWebPreview?: (href: string) => Promise<WebLinkPreview>
}

export interface WebLinkPreview {
  title: string
  description: string
  image: string | null
  icon?: string | null
}

export function linkNavigationPlugin(options: LinkPreviewOptions) {
  return new Plugin<number | null>({
    key: origin,
    view: view => linkHoverPreview(view, options),
    state: {
      init: () => null,
      apply(tr, previous) {
        const reference: number | undefined = tr.getMeta(origin)
        if (reference !== undefined) return reference
        if (previous === null || !tr.docChanged) return previous
        const mapped = tr.mapping.mapResult(previous)
        return mapped.deleted ? null : mapped.pos
      },
    },
  })
}

export const footnoteMarker = '[data-footnote-ref], [data-footnote-back]'

function findFootnote(doc: DocumentNode, type: NodeType, label: string | undefined): number | null {
  let pos: number | null = null
  doc.descendants((node, at) => {
    if (pos !== null) return false
    if (node.type === type && node.attrs.label === label) pos = at
    return type.isInline || !node.isTextblock
  })
  return pos
}

export function followFootnote(view: EditorView, marker: HTMLElement) {
  const { doc, tr } = view.state
  const back = marker.hasAttribute('data-footnote-back')
  const label = back ? marker.dataset.footnoteBack : marker.dataset.footnoteRef
  const type = back ? view.state.schema.nodes.footnoteReference : view.state.schema.nodes.footnoteDefinition
  let pos = back ? origin.getState(view.state) : null
  const previous = pos == null ? null : doc.nodeAt(pos)
  if (!previous || previous.type !== type || previous.attrs.label !== label) {
    pos = findFootnote(doc, type, label)
  }
  if (pos == null) return false

  if (!back) tr.setMeta(origin, view.posAtDOM(marker, 0))
  // Selecting the model position mounts the target even in a virtualized document.
  view.dispatch(tr.setSelection(Selection.near(doc.resolve(back ? pos : pos + 1))))
  if (view.editable) view.focus()
  const dom = view.nodeDOM(pos)
  if (dom instanceof Element) {
    const target = back ? dom : dom.querySelector('[data-footnote-back]')
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (target && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate?.([{ backgroundColor: 'var(--ob-bg-hover)' }, { backgroundColor: 'transparent' }], 700)
    }
  }
  return true
}

/** Document position of a rendered link, for the side browser to point back at it. */
export function linkPosition(view: EditorView, link: Element) {
  try { return view.posAtDOM(link, 0) } catch { return undefined }
}

/**
 * The side browser is a native view that covers anything drawn over it, so a card near it slides
 * left and, if it must, narrows to stay clear. Returns the shift along the link.
 */
export function clearOfSideBrowser(card: HTMLElement, left: number, natural: number, pane: DOMRect | undefined) {
  const page = card.ownerDocument.querySelector('.browser-page')?.getBoundingClientRect()
  const maxWidth = (width: string) => { if (card.style.maxWidth !== width) card.style.maxWidth = width }
  if (!page || page.width <= 0) {
    maxWidth('')
    return 0
  }
  const start = (pane?.left ?? 0) + 8
  const end = page.left - 8
  const width = Math.max(160, Math.min(natural, end - start))
  maxWidth(width < natural ? `${width}px` : '')
  return Math.max(start - left, Math.min(0, end - (left + width)))
}

function positionPreviewCard(marker: HTMLElement, card: HTMLElement, pointerY: number, close: () => void) {
  const scroll = marker.closest('.editor-scroll')
  // A wrapped link can span several lines. Keep the card next to the hovered line.
  const rects = Array.from(marker.getClientRects())
  const line = rects.findIndex(rect => pointerY >= rect.top && pointerY <= rect.bottom)
  const anchor = { getBoundingClientRect: () => marker.getClientRects()[line] ?? marker.getBoundingClientRect() }
  const file = card.classList.contains('file-hover-preview')
  const web = card.classList.contains('web-hover-preview')
  return position(anchor, card, () => {
    const viewport = window.visualViewport
    const top = viewport?.offsetTop ?? 0
    const bottom = top + (viewport?.height ?? window.innerHeight)
    const pane = scroll?.getBoundingClientRect()
    const usableTop = Math.max(top, pane?.top ?? top) + 8
    const usableBottom = Math.min(bottom, pane?.bottom ?? bottom) - 8
    const link = anchor.getBoundingClientRect()
    const gap = 5
    const above = Math.max(0, link.top - gap - usableTop)
    const below = Math.max(0, usableBottom - link.bottom - gap)
    // A file or website may still be loading. Pick its side using its reading size.
    const preferred = file ? Math.min(440, Math.round((usableBottom - usableTop) * 0.66))
      : web ? 340 : Math.min(320, card.firstElementChild!.getBoundingClientRect().height + card.lastElementChild!.scrollHeight + 2)
    const down = below >= preferred || below >= above
    const height = Math.max(0, Math.min(preferred, down ? below : above)) + 'px'
    if (file && card.style.height !== height) card.style.height = height
    if (card.style.maxHeight !== height) card.style.maxHeight = height
    return { side: down ? 'bottom' : 'top', align: 'start', sideOffset: gap, alignOffset: clearOfSideBrowser(card, link.left, file ? 460 : 360, pane) }
  }, close)
}

const previewIcons = {
  web: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z',
  file: 'M13 3H5v18h14V9l-6-6Zm0 0v6h6M8 13h8m-8 4h6',
  note: 'M4 5h16M4 10h16M4 15h7m5 1 4 4m0-6v6h-6',
  open: 'M14 3h7v7m0-7L10 14M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  jump: 'M4 5v5a3 3 0 0 0 3 3h12m-5-5 5 5-5 5',
}

function previewIcon(name: keyof typeof previewIcons) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI!, 'path')
  path.setAttribute('d', previewIcons[name])
  svg.append(path)
  return svg
}

function linkHoverPreview(view: EditorView, options: LinkPreviewOptions) {
  const document = view.dom.ownerDocument
  const listeners = new AbortController()
  const { signal } = listeners
  let anchor: HTMLElement | undefined
  let card: HTMLElement | undefined
  let readingCard = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopPosition: (() => void) | undefined
  const summaries = new Map<string, Promise<WebLinkPreview>>()

  let disposeContent: (() => void) | undefined

  function close() {
    clearTimeout(timer)
    stopPosition?.()
    stopPosition = undefined
    disposeContent?.()
    disposeContent = undefined
    card?.remove()
    card = undefined
    anchor = undefined
    readingCard = false
  }

  function leave() {
    clearTimeout(timer)
    timer = setTimeout(close, 180)
  }

  function enterCard() {
    clearTimeout(timer)
    readingCard = true
  }

  function leaveCard(event: MouseEvent) {
    // WebKit can report a null destination when the pointer enters an iframe.
    // Hit-test the outer document, where the frame itself is part of the card.
    const destination = event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY)
    if (destination instanceof Node && card?.contains(destination)) return enterCard()
    readingCard = false
    if (destination instanceof Node && anchor?.contains(destination)) return clearTimeout(timer)
    leave()
  }

  function fillWebSummary(href: string, body: HTMLElement, icon: HTMLElement, caption: string | undefined, read: NonNullable<LinkPreviewOptions['readWebPreview']>) {
    let summary = summaries.get(href)
    if (!summary) {
      if (summaries.size >= 32) summaries.delete(summaries.keys().next().value!)
      summary = read(href)
      summaries.set(href, summary)
    }
    void summary.then(data => {
      if (!body.isConnected) return
      const favicon = document.createElement('img')
      favicon.alt = ''
      favicon.referrerPolicy = 'no-referrer'
      favicon.onload = () => icon.replaceChildren(favicon)
      favicon.src = data.icon && /^https?:\/\//iu.test(data.icon) ? data.icon : new URL('/favicon.ico', href).href
      if (!data.title && !data.description && !data.image) return
      body.replaceChildren()
      if (data.image && /^https?:\/\//iu.test(data.image)) {
        const image = document.createElement('img')
        image.alt = ''
        image.referrerPolicy = 'no-referrer'
        image.onerror = () => image.remove()
        image.src = data.image
        body.append(image)
      }
      const heading = document.createElement('strong')
      heading.textContent = data.title || caption || href
      const details = document.createElement('div')
      details.className = 'web-preview-details'
      details.append(heading)
      if (data.description) {
        const description = document.createElement('p')
        description.textContent = data.description
        details.append(description)
      }
      body.append(details)
    }).catch(() => { if (summaries.get(href) === summary) summaries.delete(href) })
  }

  function show(marker: HTMLElement, pointerY: number) {
    if (!view.dom.contains(marker)) return close()
    const { doc, schema } = view.state
    const label = marker.dataset.footnoteRef
    const href = marker.getAttribute('href')
    card = document.createElement('section')
    card.className = 'onebox-popup link-hover-preview'
    const header = document.createElement('header')
    const title = document.createElement('span')
    const body = document.createElement('div')
    body.className = 'link-hover-body'
    body.tabIndex = 0
    const icon = document.createElement('span')
    icon.className = 'preview-source-icon'
    header.append(icon, title)
    let open: (() => void) | undefined
    if (label !== undefined) {
      icon.append(previewIcon('note'))
      const at = findFootnote(doc, schema.nodes.footnoteDefinition, label)
      const note = at === null ? null : doc.nodeAt(at)
      title.textContent = t('Footnote [{0}]', label)
      body.textContent = note?.textBetween(0, note.content.size, '\n\n', node => {
        if (node.type.name === 'hardBreak') return '\n'
        if (node.type.name === 'footnoteReference') return `[${node.attrs.label}]`
        return node.attrs.alt || node.attrs.latex || ''
      }) || t('This footnote is empty')
      if (note) open = () => followFootnote(view, marker)
    } else if (href && options.openResource) {
      if (isRelativeResource(href) && options.mountFilePreview) {
        icon.append(previewIcon('file'))
        const name = href.split(/[?#]/u, 1)[0].split('/').pop() || href
        try { title.textContent = decodeURIComponent(name) } catch { title.textContent = name }
        card.classList.add('file-hover-preview')
        disposeContent = options.mountFilePreview(href, body, close)
      } else if (/^https?:\/\//iu.test(href) && URL.canParse(href)) {
        const url = new URL(href)
        title.textContent = url.hostname
        card.classList.add('web-hover-preview')
        icon.append(previewIcon('web'))
        const caption = marker.textContent?.trim()
        const heading = document.createElement('strong')
        heading.className = 'web-preview-details'
        heading.textContent = caption || href
        body.append(heading)
        if (options.readWebPreview) fillWebSummary(href, body, icon, caption, options.readWebPreview)
      } else return close()
      const from = linkPosition(view, marker)
      open = () => options.openResource?.(href, { from })
      if (options.sideBrowser && card.classList.contains('web-hover-preview')) {
        const external = document.createElement('button')
        external.type = 'button'
        external.className = 'link-preview-secondary'
        external.textContent = t('Open in browser')
        external.title = t('Open in default browser (⌘⇧ + click)')
        external.onclick = () => { close(); options.openResource?.(href, { external: true }) }
        header.append(external)
      }
    } else return close()
    card.setAttribute('aria-label', title.textContent || t('Preview'))
    if (open) {
      const web = card.classList.contains('web-hover-preview')
      const jump = document.createElement('button')
      jump.type = 'button'
      jump.textContent = !href ? t('Go to') : web && options.sideBrowser ? t('Open in sidebar') : t('Open')
      if (web && options.sideBrowser) jump.title = t('Open in sidebar browser (⌘ + click)')
      jump.append(previewIcon(web ? 'open' : 'jump'))
      jump.onclick = () => { close(); open() }
      header.append(jump)
    }
    card.append(header, body)
    card.onmouseenter = enterCard
    card.onmouseleave = leaveCard
    document.body.append(card)
    stopPosition = positionPreviewCard(marker, card, pointerY, close)
  }

  // A link shows its card only while ⌘ (Ctrl) is held, so that reading and moving over text brings nothing up.
  // A footnote is part of the text and needs no key.
  const command = (event: MouseEvent | KeyboardEvent) => event.metaKey || event.ctrlKey
  const free = (marker: HTMLElement) => marker.dataset.footnoteRef !== undefined
  let over: { marker: HTMLElement; y: number } | undefined
  function plan(marker: HTMLElement, y: number) {
    if (marker === anchor && card) return clearTimeout(timer)
    close()
    anchor = marker
    timer = setTimeout(() => show(marker, y), 300)
  }
  view.dom.addEventListener('mouseover', event => {
    const marker = event.target instanceof Element ? event.target.closest<HTMLElement>(options.openResource ? '[data-footnote-ref], a[href]' : '[data-footnote-ref]') : null
    over = marker ? { marker, y: event.clientY } : undefined
    if (!marker || event.buttons) return
    if (free(marker) || command(event)) plan(marker, event.clientY)
    // Back from the card to its link: it stays. Another link closes it.
    else if (marker === anchor && card) clearTimeout(timer)
    else close()
  }, { signal })
  view.dom.addEventListener('mouseout', event => {
    if (over && !(event.relatedTarget instanceof Node && over.marker.contains(event.relatedTarget))) over = undefined
    if (!anchor?.contains(event.target as Node)) return
    if (event.relatedTarget instanceof Node && card?.contains(event.relatedTarget)) return enterCard()
    if (!(event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget))) leave()
  }, { signal })
  document.addEventListener('mouseover', event => {
    // Returning from a frame can deliver only an over event in the parent.
    if (readingCard && !card?.contains(event.target as Node)) {
      readingCard = false
      if (!anchor?.contains(event.target as Node)) leave()
    }
  }, { capture: true, signal })
  document.addEventListener('pointerdown', event => {
    if (anchor && !card?.contains(event.target as Node)) close()
  }, { capture: true, signal })
  document.addEventListener('keydown', event => {
    if (event.key === 'Meta' || event.key === 'Control') {
      if (!event.repeat && over && !free(over.marker) && !card) plan(over.marker, over.y)
      return
    }
    // A shortcut such as ⌘C was meant.
    if (anchor && !card && !free(anchor)) close()
    if (event.key === 'Escape' && anchor) {
      if (card?.contains(document.activeElement)) view.focus()
      close()
    }
  }, { signal })
  document.addEventListener('keyup', event => {
    if ((event.key === 'Meta' || event.key === 'Control') && anchor && !card && !free(anchor)) close()
  }, { signal })
  document.addEventListener('scroll', event => {
    if (!anchor || readingCard) return
    // Only scrolling an ancestor of the link can move the preview's anchor.
    if (event.target instanceof Node && event.target.contains(anchor)) close()
  }, { capture: true, signal })
  return {
    update(updated: EditorView, previous: typeof view.state) {
      if (anchor && (updated.state.doc !== previous.doc || !updated.dom.contains(anchor))) close()
    },
    destroy() { listeners.abort(); close() },
  }
}
