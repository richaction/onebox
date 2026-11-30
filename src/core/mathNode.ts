import { InputRule, Node } from '@tiptap/core'
import { mathSource } from './mathMarkdown'
import { paintPreview } from './previewPaint'
import { openSourceDialog } from './sourceDialog'
import { showExpandedPreview } from './expandedPreview'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import { bindSourceCopy } from './sourceCopy'

const formulaCache = new Map<string, string>()

const richCommands = /\\(?:href|url|includegraphics|html\w*|class|cssId|style)\b/u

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
  addInputRules() {
    return [new InputRule({
      find: /(?<![\\$])(\$\$?)([^$\s](?:[^$]*[^$\s])?)\1$/u,
      handler: ({ state, range, match }) => {
        state.tr.replaceWith(range.from, range.to, this.type.create({ latex: match[2], display: match[1] === '$$' }))
      },
    })]
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('span')
      dom.className = 'markdown-math'
      dom.contentEditable = 'false'
      dom.toggleAttribute('data-display', node.attrs.display)
      const preview = document.createElement('button')
      preview.className = 'math-preview'
      preview.type = 'button'
      preview.title = '单击选中公式，再单击预览，双击编辑 LaTeX'
      preview.setAttribute('aria-label', '选中公式')
      preview.textContent = mathSource(node.attrs.latex, node.attrs.display)
      const copy = document.createElement('button')
      const disposeCopy = bindSourceCopy(copy, () => node.attrs.latex.trim())
      const toolbar = document.createElement('span')
      toolbar.className = 'object-toolbar math-object-toolbar code-actions'
      toolbar.contentEditable = 'false'
      toolbar.onmousedown = (event) => { if (event.button === 0) event.preventDefault() }
      toolbar.append(copy)
      dom.append(preview, toolbar)
      let disposed = false
      let rendering = false
      let sourceEditor: ReturnType<typeof openSourceDialog> | undefined
      let closeExpanded: (() => void) | undefined

      const canRenderVisually = () => node.attrs.latex.length < 4_000 && !richCommands.test(node.attrs.latex)

      const keyOf = () => JSON.stringify([node.attrs.display, node.attrs.latex])
      function paint(key: string, typeset: () => string | undefined) {
        if (disposed || keyOf() !== key) return false
        const cached = formulaCache.get(key)
        const html = cached ?? typeset()
        if (!html) return false
        if (cached === undefined) {
          if (html.length < 32_768) {
            if (formulaCache.size >= 128) formulaCache.delete(formulaCache.keys().next().value!)
            formulaCache.set(key, html)
          }
        }
        preview.innerHTML = html
        return true
      }

      async function render() {
        if (rendering || disposed || node.attrs.latex.length > 20_000) return
        rendering = true
        const key = keyOf()
        const { latex, display } = node.attrs
        try {
          const cached = formulaCache.get(key)
          if (cached !== undefined) {
            preview.innerHTML = cached
            return
          }
          if (canRenderVisually()) {
            const painted = await import('./mathPreview').then(({ previewMath }) =>
              paintPreview(() => paint(key, () => previewMath(latex, display)))).catch(() => false)
            if (painted || disposed || keyOf() !== key) return
          }
          const { default: katex } = await import('./katexEngine')
          await paintPreview(() => paint(key, () => katex.renderToString(latex, {
            displayMode: display, throwOnError: false, trust: false, maxExpand: 100, maxSize: 25,
          })))
        } finally {
          rendering = false
          if (!disposed && key !== keyOf()) void render().catch(() => {})
        }
      }

      const observer = typeof IntersectionObserver === 'undefined' || formulaCache.has(keyOf()) ? undefined
        : new IntersectionObserver((entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return
          observer?.disconnect()
          void render().catch(() => {})
        }, { rootMargin: '240px' })
      if (observer) observer.observe(dom)
      else void render().catch(() => {})

      const select = () => selectPreviewObject(editor.view, getPos)

      function editSource() {
        const pos = getPos()
        if (!editor.isEditable || sourceEditor?.dialog.open || closeExpanded || pos === undefined) return
        const { view } = editor
        const original = node
        const { latex, display } = original.attrs as { latex: string; display: boolean }
        const start = display ? (latex.match(/^(?:[^\S\n]*\n)+/u)?.[0].length ?? 0) : 0
        const closingLine = display ? latex.indexOf('\n', Math.max(start, latex.trimEnd().length)) : -1
        const end = closingLine === -1 ? latex.length : closingLine
        const initial = latex.slice(start, end)
        if (!select() || disposed) return
        dom.dataset.mathEdit = 'source'
        sourceEditor = openSourceDialog(preview, 'LaTeX 源码', initial, false, (value) => {
          sourceEditor = undefined
          delete dom.dataset.mathEdit
          const at = getPos()
          if (value !== undefined && value !== initial && at !== undefined && editor.isEditable &&
            view.state.doc.nodeAt(at) === original) {
            const tr = view.state.tr
            if (value.trim()) tr.setNodeAttribute(at, 'latex', latex.slice(0, start) + value + latex.slice(end))
            else tr.delete(at, at + original.nodeSize)
            view.dispatch(tr)
          }
          if (!disposed) view.focus()
        }, { rows: display ? 8 : 4, enterToSave: !display })
      }

      function openPreview() {
        if (disposed || sourceEditor?.dialog.open || closeExpanded || !select()) return
        closeExpanded = showExpandedPreview(preview, 'math', (content) => {
          const formula = document.createElement('div')
          formula.className = 'rich-preview-formula'
          // Reuse the already sanitized static markup and preserve the renderer's display style.
          formula.append(...Array.from(preview.childNodes, (child) => child.cloneNode(true)))
          content.append(formula)
        }, () => { closeExpanded = undefined; select() })
      }

      const disposeActivation = bindPreviewActivation(preview, {
        view: () => editor.view, getPos, select, preview: openPreview, edit: editSource,
      })
      return {
        dom,
        stopEvent: () => true,
        ignoreMutation: () => true,
        update(next) {
          if (next.type !== node.type || next.attrs.display !== node.attrs.display) return false
          if (next.attrs.latex === node.attrs.latex) {
            node = next
            return true
          }
          if (sourceEditor?.dialog.open) return false
          node = next
          preview.textContent = mathSource(node.attrs.latex, node.attrs.display)
          void render().catch(() => {})
          return true
        },
        destroy() {
          disposed = true
          disposeActivation()
          sourceEditor?.destroy()
          closeExpanded?.()
          disposeCopy()
          observer?.disconnect()
        },
      }
    }
  },
})
