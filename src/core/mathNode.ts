import { InputRule, Node } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { mathSource } from './mathMarkdown'
import { paintPreview } from './previewPaint'
import { openSourceDialog, sourceEditButton } from './sourceDialog'
import { bindPreviewActivation, selectPreviewObject } from './previewActivation'
import { bindSourceCopy } from './sourceCopy'
import { registerMediaTarget } from './attachmentLinks'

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
      preview.title = '单击选中公式'
      preview.setAttribute('aria-label', '选中公式')
      preview.textContent = mathSource(node.attrs.latex, node.attrs.display)
      const source = () => node.attrs.latex.trim()
      registerMediaTarget(preview, { kind: 'math', snapshot: async () => {
        if (!preview.firstElementChild) await render()
        if (disposed || !preview.firstElementChild) throw new Error('公式预览尚未就绪')
        const { formulaImage } = await import('./formulaImage')
        return formulaImage(preview)
      } }, getPos)
      const copy = document.createElement('button')
      const disposeCopy = bindSourceCopy(copy, source, '复制 LaTeX 源码')
      const toolbar = document.createElement('span')
      toolbar.className = 'object-toolbar math-object-toolbar code-actions'
      toolbar.contentEditable = 'false'
      toolbar.onmousedown = (event) => { if (event.button === 0) event.preventDefault() }
      toolbar.append(copy, sourceEditButton(document, '编辑 LaTeX', editSource))
      dom.append(preview, toolbar)
      let disposed = false
      let rendering: Promise<void> | undefined
      let sourceEditor: ReturnType<typeof openSourceDialog> | undefined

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

      function render(): Promise<void> | undefined {
        if (rendering || disposed || node.attrs.latex.length > 20_000) return rendering
        const key = keyOf()
        const { latex, display } = node.attrs
        rendering = (async () => {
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
        })().finally(() => {
          rendering = undefined
          if (!disposed && key !== keyOf()) return render()
        })
        return rendering
      }

      const observer = typeof IntersectionObserver === 'undefined' || formulaCache.has(keyOf()) ? undefined
        : new IntersectionObserver((entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return
          observer?.disconnect()
          void render()?.catch(() => {})
        }, { rootMargin: '240px' })
      if (observer) observer.observe(dom)
      else void render()?.catch(() => {})

      const select = () => selectPreviewObject(editor.view, getPos)

      function editSource() {
        const pos = getPos()
        if (!editor.isEditable || sourceEditor?.dialog.open || pos === undefined) return
        const { view } = editor
        const original = node
        const { latex, display } = original.attrs as { latex: string; display: boolean }
        const start = display ? (latex.match(/^(?:[^\S\n]*\n)+/u)?.[0].length ?? 0) : 0
        const closingLine = display ? latex.indexOf('\n', Math.max(start, latex.trimEnd().length)) : -1
        const end = closingLine === -1 ? latex.length : closingLine
        const initial = latex.slice(start, end)
        // The pencil belongs to the selected formula. Avoid focusing the
        // contenteditable again immediately before focusing the source field.
        if (view.state.doc.nodeAt(pos) !== original) return
        const { selection } = view.state
        if (!(selection instanceof NodeSelection && selection.from === pos) && !select()) return
        if (disposed) return
        dom.dataset.mathEdit = 'source'
        sourceEditor = openSourceDialog(preview, 'LaTeX 源码', initial, false, (value, restoreFocus) => {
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
          if (!disposed && restoreFocus) view.focus()
        }, { rows: display ? 8 : 4, enterToSave: !display, nonModal: true })
      }

      const disposeActivation = bindPreviewActivation(preview, {
        view: () => editor.view, getPos, select, edit: editSource,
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
          void render()?.catch(() => {})
          return true
        },
        destroy() {
          disposed = true
          disposeActivation()
          sourceEditor?.destroy()
          disposeCopy()
          observer?.disconnect()
        },
      }
    }
  },
})
