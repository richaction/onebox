import { t } from '../i18n'
import { InputRule, mergeAttributes, Node } from '@tiptap/core'
import { ListItem } from '@tiptap/extension-list'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import { Plugin } from '@tiptap/pm/state'
import { tableEditingKey } from '@tiptap/pm/tables'
import { mathSource } from './mathMarkdown'
import { htmlWidths } from './tableColumns'
import { trackTablePointerSelection } from './tablePointerSelection'

export const MarkdownDocument = Node.create({
  name: 'doc',
  topNode: true,
  content: '(block | viewportGroup)+',
  addAttributes: () => ({
    // 'portrait' or 'rows' opens the document in gallery mode; see splitGalleryMarker.
    gallery: { default: null, rendered: false },
  }),
})

// A view container for large documents. It never becomes a Markdown token.
export const ViewportGroup = Node.create({
  name: 'viewportGroup',
  content: 'block+',
  renderHTML() {
    return ['div', { class: 'viewport-group' }, 0]
  },
})

export const MarkdownMath = Node.create({
  name: 'math',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return { latex: { default: '', rendered: false }, display: { default: false, rendered: false } }
  },
  parseHTML() {
    return [{
      tag: 'span[data-math]',
      getAttrs: (element) => ({ latex: element.dataset.math, display: element.hasAttribute('data-display') }),
    }]
  },
  renderHTML({ node }) {
    const { latex, display } = node.attrs
    return ['span', { 'data-math': latex, ...(display ? { 'data-display': '' } : {}) }, mathSource(latex, display)]
  },
  renderText({ node }) {
    return mathSource(node.attrs.latex, node.attrs.display)
  },
})

export const MarkdownImage = Node.create({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,
  addAttributes() {
    return {
      src: { default: '' },
      alt: { default: '' },
      title: { default: null },
      widthPercent: {
        default: null,
        parseHTML: (element) => imageWidthPercent(Number(element.getAttribute('data-onebox-image-width'))),
        renderHTML: ({ widthPercent }) => widthPercent === null ? {} : { 'data-onebox-image-width': widthPercent },
      },
    }
  },
  parseHTML() {
    return [{ tag: 'img[src]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes, { loading: 'lazy', decoding: 'async' })]
  },
})

export const defaultImageWidth = 80
export const minImageWidth = 20
export const maxImageWidth = 100

export function imageWidthPercent(value: unknown): number | null {
  return typeof value === 'number' && value >= minImageWidth && value <= maxImageWidth &&
    Math.round(value * 100) / 100 === value ? value : null
}

export const MarkdownListItem = ListItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      checked: {
        default: null,
        rendered: false,
        parseHTML: (element) => {
          const checked = element.getAttribute('data-checked')
          return checked === null ? null : checked === 'true'
        },
      },
    }
  },
  renderHTML({ node, HTMLAttributes }) {
    if (node.attrs.checked === null) return ['li', HTMLAttributes, 0]
    return [
      'li', { ...HTMLAttributes, 'data-checked': String(node.attrs.checked) },
      ['button', {
        type: 'button',
        contenteditable: 'false',
        class: 'task-toggle',
        role: 'checkbox',
        'aria-label': t('Complete task'),
        'aria-checked': String(node.attrs.checked),
        'data-task-toggle': '',
      }],
      ['div', 0],
    ]
  },
})

export const FootnoteReference = Node.create({
  name: 'footnoteReference',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return { label: { default: 'note', rendered: false } }
  },
  parseHTML() {
    return [{ tag: 'sup[data-footnote-ref]', getAttrs: (el) => ({ label: el.dataset.footnoteRef }) }]
  },
  renderHTML({ node }) {
    return ['sup', { 'data-footnote-ref': node.attrs.label, class: 'footnote-reference' }, `[${node.attrs.label}]`]
  },
  renderText({ node }) {
    return `[^${node.attrs.label}]`
  },
  addInputRules() {
    return [new InputRule({
      find: /(?<!\\)\[\^([^\s[\]\\]+)\]$/u,
      handler: ({ state, range, match }) => {
        if (state.storedMarks?.some(mark => mark.type.spec.code)) return null
        state.tr.replaceWith(range.from, range.to, this.type.create({ label: match[1] }))
      },
    })]
  },
})

export const FootnoteDefinition = Node.create({
  name: 'footnoteDefinition',
  group: 'block',
  content: 'block+',
  defining: true,
  addInputRules() {
    return [new InputRule({
      find: /: $/u,
      handler: ({ state, range, chain }) => {
        const start = state.doc.resolve(range.from)
        const ref = start.parent.firstChild
        if (start.parent.type.name !== 'paragraph' || start.parentOffset !== 1 ||
          ref?.type.name !== 'footnoteReference' || start.node(-1).type === this.type) return null
        if (!start.node(-1).canReplaceWith(start.index(-1), start.index(-1) + 1, this.type)) return null
        chain().deleteRange({ from: start.start(), to: range.to }).wrapIn(this.name, { label: ref.attrs.label }).run()
      },
    })]
  },
  addAttributes() {
    return { label: { default: 'note', rendered: false } }
  },
  parseHTML() {
    return [{
      tag: 'aside[data-footnote-label]',
      contentElement: '[data-footnote-content]',
      getAttrs: (el) => ({ label: el.dataset.footnoteLabel }),
    }]
  },
  renderHTML({ node }) {
    return [
      'aside', { 'data-footnote-label': node.attrs.label, class: 'footnote-definition' },
      ['span', { contenteditable: 'false', 'data-footnote-back': node.attrs.label }, `[${node.attrs.label}]`],
      ['div', { 'data-footnote-content': '' }, 0],
    ]
  },
})

export const markdownTableExtensions = [
  Table.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        columnWidths: {
          default: null,
          parseHTML: htmlWidths,
          renderHTML: ({ columnWidths }) => columnWidths ? { 'data-column-widths': columnWidths.join(',') } : {},
        },
      }
    },
    // The viewport plugin owns the top-level wrapper and its observer.
    addNodeView() { return null },
    addProseMirrorPlugins() {
      return (this.parent?.() ?? []).map((plugin) => plugin.spec.key !== tableEditingKey ? plugin : new Plugin({
        ...plugin.spec,
        // Keep paste, keyboard selection, and normalization. Track drags on the pointer event stream.
        props: { ...plugin.spec.props, handleDOMEvents: undefined },
        view: (view) => ({ destroy: trackTablePointerSelection(view) }),
      }))
    },
  }),
  TableRow,
  TableCell.extend({ content: 'paragraph' }),
  TableHeader.extend({ content: 'paragraph' }).configure({ HTMLAttributes: { scope: 'col' } }),
]
