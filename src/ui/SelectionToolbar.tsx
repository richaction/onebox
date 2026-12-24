import { t } from '../i18n'
import type { ChainedCommands, Editor } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { Selection, TextSelection, type Selection as EditorSelection } from '@tiptap/pm/state'
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { blockCommands, shortcutLabel } from '../core/blockCommands'

export const selectionToolbarWidth = 214
export const selectionToolbarHeight = 128
export const selectionToolbarFormat = 'onebox:selection-toolbar-format'

type Action = (chain: ChainedCommands) => ChainedCommands
type Panel = 'main' | 'blocks' | 'link' | 'more'

const blockTypes = blockCommands.map((item) => ({
  ...item,
  active: (editor: Editor) => {
    if (item.headingLevel) return editor.isActive('heading', { level: item.headingLevel })
    if (item.icon === 'T') return editor.isActive('paragraph') &&
      !['listItem', 'blockquote'].some((type) => editor.isActive(type))
    const task = editor.isActive('listItem') && !editor.isActive('listItem', { checked: null })
    if (item.icon === '☑') return task
    if (item.icon === '☷') return editor.isActive('bulletList') && !task
    if (item.icon === '❝') return editor.isActive('blockquote', { variant: null })
    return item.icon === '≡' ? editor.isActive('orderedList') && !task : editor.isActive('codeBlock')
  },
}))

const inlineMarks = [
  { name: t('Highlight'), symbol: 'A', mark: 'highlight', shortcut: undefined },
  { name: t('Bold'), symbol: 'B', mark: 'bold', shortcut: shortcutLabel('B') },
  { name: t('Italic'), symbol: 'I', mark: 'italic', shortcut: shortcutLabel('I') },
  { name: t('Underline'), symbol: 'U', mark: 'underline', shortcut: shortcutLabel('U') },
] as const
const strikeMark = { name: t('Strikethrough'), symbol: 'S', mark: 'strike', shortcut: shortcutLabel('S', true) } as const
export const inlineFormatMarks = [...inlineMarks, strikeMark] as const

function asText(selection: EditorSelection) {
  if (selection instanceof TextSelection) return selection
  const { $from, $to } = selection
  const start = Selection.findFrom($from, 1, true)
  const end = Selection.findFrom($to, -1, true)
  if (!start || !end || start.from < selection.from || end.to > selection.to || start.from > end.to) return
  return TextSelection.create($from.doc, start.from, end.to)
}

export default function SelectionToolbar(props: {
  editor: Editor
  selection: EditorSelection
  x: number
  y: number
  above: boolean
  width: number
  maxHeight: number
  ref: (element: HTMLDivElement) => void
  onClose: () => void
  onInsertMath?: (source: string, display: boolean) => void
}) {
  const [panel, setPanel] = createSignal<Panel>('main')
  const [linkError, setLinkError] = createSignal(false)
  const [copyError, setCopyError] = createSignal(false)
  const editor = props.editor
  const textSelection = createMemo(() => asText(props.selection))
  const canMark = () => {
    const selection = textSelection()
    return !!selection && !selection.empty && !editor.isActive('codeBlock')
  }
  const latex = createMemo(() => {
    const selection = textSelection()
    return selection && canMark() && selection.$from.sameParent(selection.$to)
      ? selection.$from.doc.textBetween(selection.from, selection.to).trim() : ''
  })
  const activeBlock = blockTypes.find(({ active }) => active(editor))
  const inQuote = editor.isActive('blockquote')
  const listType = editor.isActive('orderedList') ? 'orderedList' : editor.isActive('bulletList') ? 'bulletList' : undefined
  const quoteVariant = editor.getAttributes('blockquote').variant
  const typeLabel = quoteVariant === 'note' ? t('Mark') : activeBlock?.label
  const valid = () => editor.isEditable && editor.state.doc === props.selection.$from.doc

  const run = (action: Action, keepOpen = false) => {
    const selection = textSelection()
    if (!valid() || !selection) return false
    const result = action(editor.chain().command(({ tr }) => {
      closeHistory(tr)
      if (keepOpen) tr.setMeta(selectionToolbarFormat, true)
      tr.setSelection(selection)
      return true
    })).run()
    if (result && !keepOpen) { props.onClose(); editor.view.focus() }
    return result
  }

  const math = (display: boolean) => {
    const source = latex()
    if (source && valid()) props.onInsertMath?.(source, display)
  }

  const quote = (chain: ChainedCommands, variant: 'note' | null) => inQuote
    ? chain.updateAttributes('blockquote', { variant }) : chain.wrapIn('blockquote', { variant })

  const copy = async () => {
    if (!valid()) return
    const text = editor.view.props.clipboardTextSerializer?.(props.selection.content(), editor.view)
    if (!text) return
    try { await navigator.clipboard.writeText(text); props.onClose() }
    catch { setCopyError(true) }
  }

  const iconButton = (label: string, symbol: string, activate: () => void, disabled?: () => boolean, mark?: string, shortcut?: string) => (
    <button type="button" class="selection-toolbar-icon" title={shortcut ? label + ' ' + shortcut : label} aria-label={label}
      aria-pressed={mark ? (textSelection() && editor.isActive(mark) ? 'true' : 'false') : undefined}
      data-action={mark} disabled={disabled?.()} onClick={activate}>{symbol}</button>
  )

  const returnToMain = () => {
    setPanel('main')
    editor.view.focus()
  }

  return <div class="editor-selection-menu" role="group" aria-label={t('Selection actions')} ref={props.ref} data-activate-on-release
    style={{ left: `${props.x}px`, width: `${props.width}px`, 'max-height': `${props.maxHeight}px`,
      top: props.above ? undefined : `${props.y}px`, bottom: props.above ? `${window.innerHeight - props.y}px` : undefined }}
    onMouseDown={(event) => {
      if (event.button === 0 && !(event.target as Element).closest('input')) event.preventDefault()
    }}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      if (panel() !== 'main') returnToMain()
      else { props.onClose(); editor.view.focus() }
    }}>
    <Show when={panel() !== 'main'}>
      <button type="button" class="selection-toolbar-row" aria-label={t('Back to selection actions')}
        onClick={returnToMain}><span aria-hidden="true">‹</span><strong>{panel() === 'blocks' ? t('Convert block') : panel() === 'link' ? t('Link') : t('More actions')}</strong></button>
    </Show>
    <div class="selection-toolbar-content"><Switch>
      <Match when={panel() === 'main'}>
        <button type="button" class="selection-toolbar-row" aria-label={t('Convert block')} aria-expanded="false"
          disabled={!textSelection()} onClick={() => setPanel('blocks')}>
          <span aria-hidden="true">{activeBlock?.icon ?? 'T'}</span><strong>{typeLabel ?? t('Convert block')}</strong><i aria-hidden="true">›</i>
        </button>
        <div class="selection-toolbar-marks" role="group" aria-label={t('Text formatting')}>
          <For each={inlineMarks}>{(item) => iconButton(item.name, item.symbol, () =>
            run((chain) => chain.toggleMark(item.mark), true), () => !canMark(), item.mark, item.shortcut)}</For>
          {iconButton(t('Clear formatting'), 'Tₓ', () => run((chain) => chain.unsetAllMarks(), true), () => !canMark())}
          {iconButton(t('Link'), '↗', () => { setLinkError(false); setPanel('link') }, () => !canMark(), 'link')}
          {iconButton(strikeMark.name, strikeMark.symbol, () => run((chain) => chain.toggleStrike(), true), () => !canMark(), strikeMark.mark, strikeMark.shortcut)}
          {iconButton(t('Inline code'), '‹/›', () => run((chain) => chain.toggleCode(), true), () => !canMark(), 'code', shortcutLabel('E'))}
          {iconButton(t('Inline math'), '√x', () => math(false), () => !latex())}
          {iconButton(t('More actions'), '⋯', () => { setCopyError(false); setPanel('more') })}
        </div>
      </Match>
      <Match when={panel() === 'blocks'}>
        <div class="selection-toolbar-options" role="group" aria-label={t('Block type')}>
          <For each={blockTypes}>{(item) => (
            <button type="button" class="selection-toolbar-row" aria-pressed={item === activeBlock ? 'true' : 'false'} onClick={() => {
              if (item === activeBlock) props.onClose()
              else if (item.icon === 'T') run((chain) => chain.clearNodes())
              else if (item.icon === '❝') run((chain) => quote(chain, null))
              else if (item.icon === '☷' || item.icon === '≡') {
                const type = item.icon === '☷' ? 'bulletList' : 'orderedList'
                run((chain) => (listType === type ? chain : item.run(chain)).updateAttributes('listItem', { checked: null }))
              }
              else run(item.run)
            }}><span aria-hidden="true">{item.icon}</span>{item.label}<Show when={item === activeBlock}><i aria-hidden="true">✓</i></Show></button>
          )}</For>
          <button type="button" class="selection-toolbar-row" disabled={!latex()} onClick={() => math(true)}>
            <span aria-hidden="true">∑</span>{t('Math block')}
          </button>
          <button type="button" class="selection-toolbar-row" aria-pressed={quoteVariant === 'note' ? 'true' : 'false'}
            onClick={() => run((chain) => quote(chain, 'note'))}><span aria-hidden="true">▣</span>{t('Mark')}</button>
          <button type="button" class="selection-toolbar-row" disabled={!canMark()} onClick={() => { setLinkError(false); setPanel('link') }}>
            <span aria-hidden="true">↗</span>{t('Page link')}
          </button>
        </div>
      </Match>
      <Match when={panel() === 'link'}>
        <form class="selection-toolbar-link" onSubmit={(event) => {
          event.preventDefault()
          const href = new FormData(event.currentTarget).get('href')?.toString().trim()
          if (!href || !run((chain) => chain.setLink({ href }))) setLinkError(true)
        }}>
          <input name="href" type="text" aria-label={t('Link URL')} placeholder={t('Link URL')} value={editor.getAttributes('link').href ?? ''}
            onInput={() => setLinkError(false)} ref={(input) => queueMicrotask(() => { if (input.isConnected) input.focus() })} />
          <button type="submit" aria-label={t('Apply link')} title={t('Apply link')}>✓</button>
          <Show when={editor.isActive('link')}><button type="button" aria-label={t('Remove link')} title={t('Remove link')}
            onClick={() => run((chain) => chain.unsetLink())}>×</button></Show>
        </form>
        <Show when={linkError()}><p class="selection-toolbar-error" role="alert">{t('Enter a valid link')}</p></Show>
      </Match>
      <Match when={panel() === 'more'}>
        <button type="button" class="selection-toolbar-row" onClick={() => void copy()}><span aria-hidden="true">⧉</span>{t('Copy as Markdown')}</button>
        <Show when={copyError()}><p class="selection-toolbar-error" role="alert">{t('Copy failed')}</p></Show>
      </Match>
    </Switch></div>
  </div>
}
