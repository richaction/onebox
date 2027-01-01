import { createComponent, createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { afterUiEvent } from './uiEvents'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureAiReference, keepAiSelection, type AiReference } from '../src/core/aiDocument'
import { createEditor } from '../src/core/editor'
import { enableButtonClickTolerance } from '../src/core/buttonClickTolerance'
import { aiUnfinished } from '../src/io/aiUnfinished'
import { partialAiRevision, continueAiAnswer, keepAiAnswer } from '../src/core/aiAnswer'
import { ai, type AiEvent } from '../src/io/ai'
import AiSidebar, { type AiConversationHistory } from '../src/ui/AiSidebar'
import AiSidebarToggle from '../src/ui/AiSidebarToggle'
import AiComposerMenu from '../src/ui/AiComposerMenu'

it.each([
  { reference: 1, kind: 'selection', marker: '.editor-ai-added', markdown: 'onebox 文档', proposal: 'Onebox', result: 'Onebox 文档' },
  { reference: null, kind: 'selection', marker: '.editor-ai-draft', markdown: 'onebox 文档', proposal: 'Onebox', result: 'onebox 文档\n\nOnebox' },
  { reference: 1, kind: 'page', marker: 'p .editor-ai-added', markdown: '# 标题\n\n第一段旧内容。\n\n第二段旧内容。',
    proposal: '# 标题\n\n第一段**新**内容。\n\n第二段新内容。\n\n补充段落。',
    result: '# 标题\n\n第一段**新**内容。\n\n第二段新内容。\n\n补充段落。' },
] as const)('writes a finished revision directly, with undo and review ($kind $reference)', async ({ reference, kind, marker, markdown, proposal, result }) => {
  let receive!: (event: AiEvent) => void
  const mocks = [
    vi.spyOn(ai, 'events').mockImplementation(async (callback) => { receive = callback; return () => {} }),
    vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' }),
    vi.spyOn(ai, 'usage').mockResolvedValue({}),
    vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }]),
    vi.spyOn(ai, 'newThread').mockResolvedValue('thread'),
    vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined),
  ]
  const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
  const host = document.createElement('div')
  const page = document.createElement('div')
  document.body.append(host, page)
  const onUpdate = vi.fn()
  const handle = createEditor({ element: page, scrollRoot: page, markdown, onUpdate })
  if (kind === 'selection') handle.editor.commands.setTextSelection({ from: 1, to: 7 })
  const quote = reference ? captureAiReference(handle.editor, kind, '样例.md') : undefined
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md',
    history: { active: 0, next: 0, conversations: [] },
    editor: () => handle.editor, quote, pickReference: async () => undefined,
    onClose: () => {}, onQuoteConsumed: () => {},
  }), host)
  const action = (label: string) => Array.from(host.querySelectorAll('button'))
    .find((button) => button.getAttribute('aria-label') === label || button.textContent === label)
  const restore = () => {
    afterUiEvent(() => action('查看差异')!.click())
    expect(page.querySelector('.editor-diff-added, .editor-diff-added-block')).not.toBeNull()
    expect(handle.toMarkdown()).toBe(result)
    afterUiEvent(() => action('恢复原文')!.click())
    expect(page.querySelector('.editor-diff-added, .editor-diff-added-block, .editor-diff-removed')).toBeNull()
  }
  try {
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="向 AI 提问"]')!
    input.value = '改成 Onebox'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    await vi.waitFor(() => expect(action('发送')?.disabled).toBe(false))
    afterUiEvent(() => action('发送')!.click())
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    receive({ method: 'item/completed', params: {
      threadId: 'thread', turnId: 'turn',
      item: { id: 'revision', type: 'agentMessage', text: JSON.stringify({
        answer: '已生成建议', revision: { reference, markdown: proposal, placement: reference ? 'replace' : 'below' },
      }) },
    } })
    afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    expect(page.querySelector(marker + ', .editor-ai-decision')).toBeNull()
    expect(handle.toMarkdown()).toBe(result)
    expect(onUpdate).toHaveBeenCalledOnce()
    expect(host.querySelector('.ai-change')?.textContent).toContain('已生成建议')
    expect(host.querySelector('.ai-change')?.textContent).toContain('已应用到文档')
    restore()
    expect(handle.toMarkdown()).toBe(markdown)

    // Taken back, it can still be compared and applied again.
    onUpdate.mockClear()
    afterUiEvent(() => action('查看建议')!.click())
    expect(page.querySelector(marker)).not.toBeNull()
    if (kind === 'page') {
      // Only the blocks in view are drawn again, so look at one of the two changed paragraphs.
      expect(page.querySelector('p .editor-ai-removed')?.textContent).toBe('旧')
      expect(page.querySelector('p .editor-ai-added')?.textContent).toBe('新')
      expect(page.querySelector('.editor-ai-block-change')?.textContent).toBe('补充段落。')
      expect(page.querySelector('h1 .editor-ai-removed')).toBeNull()
    }
    expect(handle.toMarkdown()).toBe(markdown)
    afterUiEvent(() => action('隐藏差异')!.click())
    expect(page.querySelector(marker)).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
    afterUiEvent(() => action('显示差异')!.click())
    afterUiEvent(() => action('✓ 确认')!.click())
    expect(handle.toMarkdown()).toBe(result)
    restore()
    expect(handle.toMarkdown()).toBe(markdown)
    if (reference && kind === 'selection') {
      afterUiEvent(() => action('查看建议')!.click())
      afterUiEvent(() => handle.editor.view.dispatch(handle.editor.state.tr.insertText('x', 2)))
      expect(page.querySelector(marker)).toBeNull()
      expect(action('✓ 确认')).toBeUndefined()
      expect(handle.toMarkdown()).toBe('oxnebox 文档')
    }
  } finally {
    dispose()
    handle.destroy()
    host.remove()
    page.remove()
    for (const mock of [...mocks, start]) mock.mockRestore()
  }
})

it('replaces and clears the sidebar draft reference without changing its prompt', async () => {
  const events = vi.spyOn(ai, 'events').mockResolvedValue(() => {})
  const account = vi.spyOn(ai, 'account').mockResolvedValue(null)
  const [quote, setQuote] = createSignal<AiReference | null>()
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md', editor: () => undefined,
    history: { active: 0, next: 0, conversations: [{ id: 0, draft: '保留草稿', messages: [],
      references: [{ label: '旧选区', text: '旧内容' }] }] },
    get quote() { return quote() },
    pickReference: async () => ({ label: '附件', text: '文件内容', external: true }),
    onClose() {}, onQuoteConsumed() {},
  }), host)
  const references = () => [...host.querySelectorAll('.ai-reference-link')].map(item => item.textContent)
  try {
    expect(references()).toEqual(['旧内容'])
    afterUiEvent(() => setQuote({ label: '选中文字', text: '新内容' }))
    expect(references()).toEqual(['新内容'])
    afterUiEvent(() => setQuote(null))
    expect(references()).toEqual([])

    afterUiEvent(() => setQuote({ label: '当前区块', text: '整块内容' }))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="添加引用"]')!.click())
    const picker = [...host.querySelectorAll<HTMLButtonElement>('.ai-popup-option')]
      .find(button => button.textContent === '选取 Markdown 文件…')!
    afterUiEvent(() => picker.click())
    await vi.waitFor(() => expect(references()).toEqual(['附件文件内容']))
    expect(host.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('保留草稿')
  } finally {
    dispose()
    host.remove()
    events.mockRestore()
    account.mockRestore()
  }
})

it('opens a fresh conversation and restores the previous transcript and draft', () => {
  const stopListening = vi.spyOn(ai, 'events').mockResolvedValue(() => {})
  const account = vi.spyOn(ai, 'account').mockResolvedValue(null)
  const request = { text: '整理文档大纲', references: [], insertion: 1 }
  const earlier = new Date()
  earlier.setDate(earlier.getDate() - 10)
  const history: AiConversationHistory = {
    active: 0, next: 1, conversations: [{
      id: 0, draft: '', references: [], messages: [
        { role: 'user', text: request.text, request },
        { role: 'assistant', text: '大纲已整理。', status: 'done', request },
      ],
    }, { id: 1, draft: '翻译注释', references: [], messages: [], updatedAt: earlier.getTime() }],
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const mount = () => render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md', history,
    editor: () => undefined, quote: undefined, pickReference: async () => undefined,
    onClose: () => {}, onQuoteConsumed: () => {},
  }), host)
  let dispose = mount()
  const draft = () => host.querySelector<HTMLTextAreaElement>('[aria-label="向 AI 提问"]')!
  const toggleList = () => afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="会话列表"]')!.click())
  const latestDraft = '这是下一条问题。'
  try {
    draft().value = latestDraft
    afterUiEvent(() => draft().dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="新会话"]')!.click())
    expect(draft().value).toBe('')
    expect(host.textContent).not.toContain('大纲已整理。')
    expect(host.querySelector('[role="status"]')?.textContent).toBe('可以开始新会话。')
    const newConversationId = history.active
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="新会话"]')!.click())
    expect(history.active).toBe(newConversationId)
    expect(history.next).toBe(newConversationId)
    expect(document.activeElement).toBe(draft())
    toggleList()
    const options = () => [...host.querySelectorAll<HTMLButtonElement>('.ai-conversation-option')]
    expect(options().map((option) => option.querySelector('span')!.textContent)).toEqual(['新会话', request.text, '翻译注释'])
    expect(options()[0].getAttribute('aria-current')).toBe('true')
    expect(host.querySelector('[aria-label="过去 30 天"] time')?.textContent).toContain('月')
    const search = host.querySelector<HTMLInputElement>('[aria-label="搜索会话"]')!
    search.value = '大纲'
    afterUiEvent(() => search.dispatchEvent(new Event('input', { bubbles: true })))
    expect(options()).toHaveLength(1)
    afterUiEvent(() => options()[0].click())
    expect(draft().value).toBe(latestDraft)
    expect(host.textContent).toContain('大纲已整理。')
    dispose()
    dispose = mount()
    expect(draft().value).toBe(latestDraft)
    expect(host.textContent).toContain('大纲已整理。')
  } finally {
    dispose()
    host.remove()
    stopListening.mockRestore()
    account.mockRestore()
  }
})

it('opens composer menus while a document loads', () => {
  const stopListening = vi.spyOn(ai, 'events').mockResolvedValue(() => {})
  const account = vi.spyOn(ai, 'account').mockResolvedValue(null)
  const host = document.createElement('div')
  const onClose = vi.fn()
  document.body.append(host)
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: true, title: '样例.md',
    history: { active: 0, next: 0, conversations: [] },
    editor: () => undefined, quote: undefined, pickReference: async () => undefined,
    onClose, onQuoteConsumed: () => {},
  }), host)
  try {
    expect(host.querySelector('.ai-compose')?.hasAttribute('inert')).toBe(false)
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="添加引用"]')!.click())
    expect(host.querySelector<HTMLButtonElement>('.ai-quote-popup button')?.disabled).toBe(true)
    const usage = host.querySelector<HTMLButtonElement>('.ai-usage-trigger')!
    const usageMenu = usage.parentElement!
    afterUiEvent(() => usageMenu.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' })))
    expect(host.querySelector('.ai-quote-popup')).not.toBeNull()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('[aria-label="添加引用"]')!.click())
    afterUiEvent(() => usageMenu.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' })))
    expect(host.querySelector('.ai-usage-popup')).toBeNull()
    afterUiEvent(() => usage.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    const popup = host.querySelector<HTMLElement>('.ai-usage-popup')!
    expect(popup.style.position).toBe('fixed')
    expect(usage.getAttribute('aria-expanded')).toBe('true')
    const canceledPress = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse' })
    canceledPress.preventDefault()
    afterUiEvent(() => document.body.dispatchEvent(canceledPress))
    expect(popup.isConnected).toBe(true)
    afterUiEvent(() => host.querySelector('.ai-model-trigger')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })))
    expect(popup.isConnected).toBe(true)
    afterUiEvent(() => popup.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })))
    afterUiEvent(() => usageMenu.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })))
    expect(popup.isConnected).toBe(true)
    afterUiEvent(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })))
    expect(popup.isConnected).toBe(false)
    expect(usage.getAttribute('aria-expanded')).toBe('false')
    afterUiEvent(() => usage.click())
    afterUiEvent(() => usage.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(host.querySelector('.ai-usage-popup')).toBeNull()
    afterUiEvent(() => usage.click())
    expect(host.querySelector('.ai-usage-popup')).not.toBeNull()
    expect(host.querySelector<HTMLButtonElement>('[aria-label="发送"]')?.disabled).toBe(true)
    const sidebar = host.querySelector<HTMLElement>('[aria-label="Onebox AI"]')!
    afterUiEvent(() => sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('.ai-usage-popup')).toBeNull()
    afterUiEvent(() => sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(onClose).toHaveBeenCalledTimes(1)
    afterUiEvent(() => sidebar.querySelector<HTMLButtonElement>('.ai-sidebar-collapse')!.click())
    expect(onClose).toHaveBeenCalledTimes(2)
  } finally {
    dispose()
    host.remove()
    stopListening.mockRestore()
    account.mockRestore()
  }
})

it('uses the same AI toggle on initial open, close, and rapid reopen', () => {
  const [open, setOpen] = createSignal(false)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(AiSidebarToggle, {
    get open() { return open() }, onOpen: () => setOpen(true), onClose: () => setOpen(false),
  }), host)
  const stop = enableButtonClickTolerance(document)
  const button = host.querySelector('button')!
  let hasCapture = false
  Object.assign(button, {
    hasPointerCapture: () => hasCapture,
    setPointerCapture: () => { hasCapture = true },
    releasePointerCapture: () => { hasCapture = false },
  })
  const pointer = (type: string, timeStamp: number, clientX: number) => {
    const event = new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true, pointerType: 'mouse', clientX,
    })
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    afterUiEvent(() => button.dispatchEvent(event))
  }
  const lateClick = (timeStamp: number, clientX: number) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX })
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    afterUiEvent(() => button.dispatchEvent(event))
  }
  try {
    pointer('pointerup', 101, 22)
    pointer('pointerdown', 100, 19)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('button')).toBe(button)
    expect(button.textContent).toContain('AI')
    lateClick(101, 24)
    expect(open()).toBe(true)

    pointer('pointerdown', 125, 22)
    pointer('pointerup', 126, 26)
    expect(open()).toBe(false)
    expect(host.querySelector('button')).toBe(button)
    lateClick(126, 27)
    expect(open()).toBe(false)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('AI')

    pointer('pointerdown', 150, 23)
    pointer('pointerup', 151, 24)
    expect(open()).toBe(true)
    afterUiEvent(() => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(open()).toBe(false)
  } finally {
    stop()
    dispose()
    host.remove()
  }
})

it('keeps the model dropdown open while the pointer crosses the space above its button', () => {
  const [open, setOpen] = createSignal(false)
  const host = document.createElement('div')
  document.body.appendChild(host)
  vi.useFakeTimers()
  const dispose = render(() => createComponent(AiComposerMenu, {
    kind: 'model', label: 'AI 模型', get open() { return open() }, trigger: '当前模型',
    children: '模型列表', onToggle: () => setOpen(!open()), onDismiss: () => setOpen(false),
  }), host)
  try {
    const button = host.querySelector('button')!
    afterUiEvent(() => button.click())
    expect(host.textContent).toContain('模型列表')

    afterUiEvent(() => button.parentElement!.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })))
    vi.advanceTimersByTime(250)
    expect(host.textContent).toContain('模型列表')

    afterUiEvent(() => button.click())
    expect(host.textContent).not.toContain('模型列表')
  } finally {
    dispose()
    vi.useRealTimers()
    host.remove()
  }
})

it('saves and closes the menu immediately on a reasoning or model choice', async () => {
  const model = {
    model: 'test-every-tier', defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })),
  }
  const alternative = { ...model, model: 'test-alternative' }
  const modelKey = 'onebox.ai.model'
  const previousModel = localStorage.getItem(modelKey)
  const key = `onebox.ai.effort.${model.model}`
  const previous = localStorage.getItem(key)
  localStorage.setItem(key, 'xhigh')
  localStorage.setItem(modelKey, model.model)
  const mocks = [
    vi.spyOn(ai, 'events').mockResolvedValue(() => {}),
    vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'pro' }),
    vi.spyOn(ai, 'models').mockResolvedValue([model, alternative]),
    vi.spyOn(ai, 'usage').mockResolvedValue({}),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md', history: { active: 0, next: 0, conversations: [] },
    editor: () => undefined, quote: undefined, pickReference: async () => undefined, onClose: () => {}, onQuoteConsumed: () => {},
  }), host)
  try {
    const trigger = host.querySelector<HTMLButtonElement>('.ai-model-trigger')!
    await vi.waitFor(() => expect(trigger.getAttribute('aria-label')).toContain('思考强度 超高'))
    afterUiEvent(() => trigger.click())
    const tiers = [...host.querySelectorAll<HTMLButtonElement>('.ai-effort-options button')]
    expect(tiers.map((button) => button.textContent)).toEqual(['低', '中', '高', '超高', '最高'])
    expect(tiers.map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'true', 'false'])
    expect(host.querySelector('.ai-reasoning .ai-speed-hint')?.textContent).toContain('用量消耗更多')
    afterUiEvent(() => tiers[4].click())
    expect(localStorage.getItem(key)).toBe('max')
    afterUiEvent(() => trigger.click())
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-effort-options button')!.click())
    expect(host.querySelector('.ai-model-popup')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('textarea'))
    expect(localStorage.getItem(key)).toBe('low')
    expect(trigger.getAttribute('aria-label')).toContain('思考强度 低')

    afterUiEvent(() => trigger.click())
    afterUiEvent(() => host.querySelectorAll<HTMLButtonElement>('.ai-model-option')[1].click())
    expect(host.querySelector('.ai-model-popup')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('textarea'))
    expect(localStorage.getItem(modelKey)).toBe(alternative.model)
    expect(trigger.textContent).toContain(alternative.model)
  } finally {
    dispose()
    host.remove()
    if (previous === null) localStorage.removeItem(key)
    else localStorage.setItem(key, previous)
    if (previousModel === null) localStorage.removeItem(modelKey)
    else localStorage.setItem(modelKey, previousModel)
    mocks.forEach((mock) => mock.mockRestore())
  }
})

it('shows Fast and the reasoning effort on the model button, like Codex', async () => {
  const fast = { id: 'priority', name: 'Fast', description: '2x speed, increased usage' }
  const model = {
    model: 'test-fast', defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort })),
    serviceTiers: [fast],
  }
  const plain = { ...model, model: 'test-plain', serviceTiers: [] }
  const keys = ['onebox.ai.model', 'onebox.ai.fast', `onebox.ai.effort.${model.model}`]
  const saved = keys.map((key) => localStorage.getItem(key))
  keys.forEach((key) => localStorage.removeItem(key))
  localStorage.setItem('onebox.ai.model', model.model)
  const mocks = [
    vi.spyOn(ai, 'events').mockResolvedValue(() => {}),
    vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'pro' }),
    vi.spyOn(ai, 'models').mockResolvedValue([model, plain]),
    vi.spyOn(ai, 'usage').mockResolvedValue({}),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md', history: { active: 0, next: 0, conversations: [] },
    editor: () => undefined, quote: undefined, pickReference: async () => undefined, onClose: () => {}, onQuoteConsumed: () => {},
  }), host)
  try {
    const trigger = host.querySelector<HTMLButtonElement>('.ai-model-trigger')!
    await vi.waitFor(() => expect(trigger.querySelector('.ai-model-effort')?.textContent).toBe('中'))
    expect(trigger.querySelector('.ai-fast-icon')).toBeNull()

    afterUiEvent(() => trigger.click())
    const speeds = () => [...host.querySelectorAll<HTMLButtonElement>('.ai-speed-options button')]
    expect(speeds().map((button) => button.textContent)).toEqual(['标准', 'Fast'])
    expect(speeds()[0].getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.ai-speed-hint')?.textContent).toBe('Fast：2 倍速度，用量消耗更多')
    afterUiEvent(() => speeds()[1].click())
    expect(host.querySelector('.ai-model-popup')).toBeNull()
    expect(localStorage.getItem('onebox.ai.fast')).toBe('1')
    expect(trigger.querySelector('.ai-fast-icon')).toBeTruthy()
    expect(trigger.querySelector('.ai-model-icon')).toBeNull()
    expect(trigger.getAttribute('aria-label')).toContain('Fast 模式')

    // A model without a Fast tier hides the choice and the mark, but keeps the setting for the next one.
    afterUiEvent(() => trigger.click())
    afterUiEvent(() => host.querySelectorAll<HTMLButtonElement>('.ai-model-option')[1].click())
    expect(trigger.querySelector('.ai-fast-icon')).toBeNull()
    afterUiEvent(() => trigger.click())
    expect(host.querySelector('.ai-speed-options')).toBeNull()
    expect(localStorage.getItem('onebox.ai.fast')).toBe('1')
  } finally {
    dispose()
    host.remove()
    keys.forEach((key, index) => {
      const value = saved[index]
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    })
    mocks.forEach((mock) => mock.mockRestore())
  }
})

it('requests the Fast tier only when Fast mode is on and the model has it', async () => {
  const { serviceTier } = await import('../src/core/aiReasoning')
  const model = { model: 'm', serviceTiers: [{ id: 'priority', name: 'Fast' }] }
  expect(serviceTier(model, true)).toBe('priority')
  expect(serviceTier(model, false)).toBeUndefined()
  expect(serviceTier({ model: 'n' }, true)).toBeUndefined()
})

it('shows the steps while it works, writes Markdown into an empty document and folds the steps afterwards', async () => {
  let receive!: (event: AiEvent) => void
  vi.spyOn(ai, 'events').mockImplementation(async (callback) => { receive = callback; return () => {} })
  vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' })
  vi.spyOn(ai, 'usage').mockResolvedValue({})
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
  const host = document.body.appendChild(document.createElement('div'))
  const page = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: page, scrollRoot: page, markdown: '', onUpdate: vi.fn() })
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '空.md', history: { active: 0, next: 0, conversations: [] },
    editor: () => handle.editor, quote: undefined, pickReference: async () => undefined, onClose() {}, onQuoteConsumed() {},
  }), host)
  const step = (value: Extract<AiEvent, { method: 'item/step' }>['params']['step']) =>
    afterUiEvent(() => receive({ method: 'item/step', params: { threadId: 'thread', turnId: 'turn', step: value } }))
  const text = () => host.querySelector('.ai-process')!.textContent
  try {
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="向 AI 提问"]')!
    input.value = '分析网站并写到文档'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    const send = () => host.querySelector<HTMLButtonElement>('.ai-send')!
    await vi.waitFor(() => expect(send().disabled).toBe(false))
    afterUiEvent(() => send().click())
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(text()).toContain('正在思考…')
    step({ id: 'r', kind: 'thinking', text: '', done: false })
    step({ id: 'r', delta: '**看首页**\n\n先读' })
    step({ id: 'r', delta: '官网。' })
    expect(host.querySelector('.ai-process strong')?.textContent).toBe('看首页')
    expect(host.querySelector('.ai-process p')?.textContent).toBe('先读官网。')
    step({ id: 's', kind: 'search', text: '', done: false })
    expect(text()).toContain('正在搜索网页…')
    step({ id: 's', kind: 'search', text: 'spacewrite', done: true })
    step({ id: 'p', kind: 'page', text: 'https://www.example.com/about', done: true })
    expect([...host.querySelectorAll('.ai-process li')].map(el => el.textContent)).toEqual(['看首页先读官网。', '搜索 spacewrite', '阅读 example.com/about'])
    // Another conversation's steps stay out.
    afterUiEvent(() => receive({ method: 'item/step', params: { threadId: 'other', turnId: 'x', step: { id: 'o', kind: 'search', text: '别处', done: true } } }))
    expect(text()).not.toContain('别处')
    receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
      item: { id: 'a', type: 'agentMessage', text: JSON.stringify({ answer: '已写入分析。', revision: { reference: null, markdown: '# 分析\n\n正文', placement: 'below' } }) } } })
    afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    expect(page.querySelector('.editor-ai-decision')).toBeNull()
    expect(handle.editor.state.doc.firstChild?.type.name).toBe('heading')
    expect(handle.toMarkdown()).toBe('# 分析\n\n正文')
    expect(text()).toMatch(/^用时 \d+ 秒$/)
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-process-heading')!.click())
    expect(host.querySelectorAll('.ai-process li')).toHaveLength(3)
    handle.editor.commands.undo()
    expect(handle.toMarkdown().trim()).toBe('')

    // Older threads also write their plain Markdown answers directly.
    input.value = '这是什么？'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    afterUiEvent(() => send().click())
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id: 'b', type: 'agentMessage', text: JSON.stringify({ answer: '一个写作工具。', revision: null }) } } })
    afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    expect(page.querySelector('.editor-ai-draft')).toBeNull()
    expect(handle.toMarkdown()).toBe('一个写作工具。')
  } finally {
    dispose()
    handle.destroy()
    host.remove()
    page.remove()
    vi.restoreAllMocks()
  }
})

it('follows the selection while it is open, and sends what is selected then', async () => {
  let receive!: (event: AiEvent) => void
  vi.spyOn(ai, 'events').mockImplementation(async (callback) => { receive = callback; return () => {} })
  vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' })
  vi.spyOn(ai, 'usage').mockResolvedValue({})
  vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])
  vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
  vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
  const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
  const host = document.body.appendChild(document.createElement('div'))
  const page = document.body.appendChild(document.createElement('div'))
  const onUpdate = vi.fn()
  const handle = createEditor({ element: page, scrollRoot: page, markdown: '第一段内容\n\n第二段内容', onUpdate })
  const [open, setOpen] = createSignal(false)
  const [quote, setQuote] = createSignal<AiReference | null>()
  const dispose = render(() => createComponent(AiSidebar, {
    get open() { return open() }, loading: false, title: '文.md', history: { active: 0, next: 0, conversations: [] },
    editor: () => handle.editor, get quote() { return quote() }, pickReference: async () => undefined, onClose() {}, onQuoteConsumed() {},
  }), host)
  const shown = () => [...host.querySelectorAll('.ai-reference span')].map(el => el.textContent)
  const select = (from: number, to = from) => handle.editor.commands.setTextSelection({ from, to })
  try {
    select(1, 4)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(shown()).toEqual([])
    // What is selected when it opens counts too.
    afterUiEvent(() => setOpen(true))
    await vi.waitFor(() => expect(shown()).toEqual(['第一段']))
    select(4, 6)
    await vi.waitFor(() => expect(shown()).toEqual(['内容']))
    select(1)
    await vi.waitFor(() => expect(shown()).toEqual([]))

    // Taken off, it stays off until something else is selected.
    select(1, 4)
    await vi.waitFor(() => expect(shown()).toEqual(['第一段']))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-reference > .ai-subtle')!.click())
    expect(shown()).toEqual([])
    handle.editor.view.dispatch(handle.editor.state.tr.setSelection(handle.editor.state.selection))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(shown()).toEqual([])

    // One sent from the menu is not listed twice, and gives way to the next selection.
    afterUiEvent(() => setQuote(captureAiReference(handle.editor, 'selection', '文.md')!))
    expect(shown()).toEqual(['第一段'])
    select(4, 6)
    await vi.waitFor(() => expect(shown()).toEqual(['内容']))

    const input = host.querySelector<HTMLTextAreaElement>('textarea')!
    input.value = '改成文字'
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('.ai-send')!.disabled).toBe(false))
    expect(onUpdate).not.toHaveBeenCalled()
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-send')!.click())
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(JSON.parse(start.mock.calls[0][1]).references).toEqual([{ number: 1, title: '选中文字', markdown: '内容', excerpt: false }])
    receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
      item: { id: 'a', type: 'agentMessage', text: JSON.stringify({ answer: '好了', revision: { reference: 1, markdown: '文字', placement: 'replace' } }) } } })
    afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    expect(handle.toMarkdown().trim()).toBe('第一段文字\n\n第二段内容')
    // The message shows what was selected. The composer lets go of it until something else is selected.
    expect(host.querySelector('.ai-message-user .ai-source')?.textContent?.trim()).toBe('内容')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(shown()).toEqual([])
    select(1, 3)
    await vi.waitFor(() => expect(shown()).toEqual(['第一']))
  } finally {
    dispose()
    handle.destroy()
    host.remove()
    page.remove()
    vi.restoreAllMocks()
  }
})

it('keeps the selection visible while the sidebar has the focus', () => {
  const page = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: page, scrollRoot: page, markdown: '第一段内容', onUpdate: vi.fn() })
  try {
    handle.editor.commands.setTextSelection({ from: 1, to: 4 })
    const marked = () => page.querySelector('.editor-ai-selection')?.textContent
    expect(marked()).toBeUndefined()
    keepAiSelection(handle.editor, true)
    expect(marked()).toBe('第一段')
    expect(handle.toMarkdown().trim()).toBe('第一段内容')
    keepAiSelection(handle.editor, false)
    expect(marked()).toBeUndefined()
  } finally { handle.destroy(); page.remove() }
})

describe('without a selection', () => {
  let receive!: (event: AiEvent) => void
  let finish = () => {}
  afterEach(() => { finish(); vi.restoreAllMocks() })

  async function open(markdown: string, grouped = false) {
    vi.spyOn(ai, 'events').mockImplementation(async (callback) => { receive = callback; return () => {} })
    vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' })
    vi.spyOn(ai, 'usage').mockResolvedValue({})
    vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])
    vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
    vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
    const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
    const host = document.body.appendChild(document.createElement('div'))
    const page = document.body.appendChild(document.createElement('div'))
    const handle = createEditor({ element: page, scrollRoot: page, markdown: grouped ? '' : markdown, onUpdate: vi.fn() })
    if (grouped) handle.loadBlocks(markdown.split('\n\n').map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })), true)
    const dispose = render(() => createComponent(AiSidebar, {
      open: true, loading: false, title: '文.md', history: { active: 0, next: 0, conversations: [] },
      editor: () => handle.editor, quote: undefined, pickReference: async () => undefined, onClose() {}, onQuoteConsumed() {},
    }), host)
    finish = () => { dispose(); handle.destroy(); host.remove(); page.remove(); finish = () => {} }
    const ask = async (text: string) => {
      const input = host.querySelector<HTMLTextAreaElement>('.ai-compose textarea')!
      const before = start.mock.calls.length
      input.value = text
      afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
      await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('.ai-send')?.disabled).toBe(false))
      afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-send')!.click())
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(before + 1))
      return JSON.parse(start.mock.calls[before][1])
    }
    const reply = (answer: string, revision: object | null) => {
      receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id: 'a', type: 'agentMessage', text: JSON.stringify({ answer, revision }) } } })
      afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    }
    return { host, page, handle, start, ask, reply, text: () => handle.toMarkdown().trim() }
  }

  it('writes an answer, reusing the document context if the write is undone', async () => {
    const { host, page, handle, ask, reply, text } = await open('# 题\n\n第一段\n\n- 甲\n- 乙')
    const first = await ask('这篇讲了什么？')
    expect(first.references).toEqual([])
    expect(first.document).toEqual({ title: '文.md', excerpt: false, blocks: [
      { number: 1, markdown: '# 题' }, { number: 2, markdown: '第一段' }, { number: 3, markdown: expect.stringMatching(/^[-*] 甲\n+[-*] 乙$/) }] })
    // Nothing in the sidebar claims that something was quoted.
    expect(host.querySelector('.ai-reference, .ai-source')).toBeNull()
    reply('讲了甲和乙。', null)
    expect(page.querySelector('.editor-ai-decision')).toBeNull()
    expect(text()).toContain('讲了甲和乙。')
    handle.editor.commands.undo()
    expect((await ask('再短点')).document).toBe('unchanged')
    reply('甲乙。', null)
    handle.editor.commands.undo()
    handle.editor.view.dispatch(handle.editor.state.tr.insertText('新', 2))
    expect((await ask('现在呢')).document.blocks[0].markdown).toBe('# 题新')
    reply('变了。', null)
    // A selection comes first.
    handle.editor.commands.setTextSelection({ from: 6, to: 8 })
    await vi.waitFor(() => expect(host.querySelector('.ai-reference')).not.toBeNull())
    const selected = await ask('这是什么')
    expect(selected.document).toBeUndefined()
    expect(selected.references).toHaveLength(1)
    expect(text()).toContain('第一段')
  })

  it.each([false, true])('writes where the reader put the caret, though the focus is in the sidebar (grouped %s)', async (grouped) => {
    const { host, page, handle, ask, reply, text } = await open('第一段\n\n第二段\n\n第三段', grouped)
    const { editor } = handle
    const composer = host.querySelector<HTMLTextAreaElement>('.ai-compose textarea')!
    const put = (word: string) => {
      let at = 0
      editor.state.doc.descendants((node, pos) => { if (node.isText && node.text!.includes(word)) at = pos + 1 })
      editor.view.focus()
      editor.commands.setTextSelection(at)
      afterUiEvent(() => composer.focus())
      return at
    }
    const line = () => page.querySelector('.editor-ai-place')
    // The caret of a document just opened was put there by nobody.
    afterUiEvent(() => composer.focus())
    expect(line()).toBeNull()
    const at = put('第一段')
    expect(line()!.previousElementSibling!.textContent).toContain('第一段')
    expect(text()).toBe('第一段\n\n第二段\n\n第三段')
    const asked = await ask('补充一句')
    expect(asked.cursor).toBe(1)
    // It stays until the answer is there.
    expect(page.querySelectorAll('.editor-ai-place')).toHaveLength(1)
    expect(line()!.textContent).toBe('AI 会写在这里')
    expect(line()!.previousElementSibling!.textContent).toContain('第一段')
    // The place moves along with changes that Onebox makes by itself.
    editor.view.dispatch(editor.state.tr.insertText('新', at).setMeta('addToHistory', false))
    reply('加了', { markdown: '补充', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第新一段\n\n补充\n\n第二段\n\n第三段')
    // The next answer goes below this one.
    await vi.waitFor(() => expect(line()?.previousElementSibling?.textContent).toContain('补充'))
    expect((await ask('再来一句')).cursor).toBe(2)
    reply('又加了', { markdown: '再补充', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第新一段\n\n补充\n\n再补充\n\n第二段\n\n第三段')
  })

  it('fills the empty line of the caret, and goes on below what it wrote', async () => {
    const { handle, ask, reply, text } = await open('第一段\n\n第二段')
    const { editor } = handle
    editor.view.focus()
    editor.commands.setTextSelection(4)
    editor.commands.splitBlock()
    editor.view.dom.blur()
    expect((await ask('写一段')).cursor).toBe(2)
    reply('写了', { markdown: '## 新\n\n内容', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第一段\n\n## 新\n\n内容\n\n第二段')
    expect(editor.state.doc.childCount).toBe(4)
    await ask('再写')
    reply('写了', { markdown: '更多', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第一段\n\n## 新\n\n内容\n\n更多\n\n第二段')
  })

  it('marks its place from the start, and has the text to itself until it is done', async () => {
    const { host, page, handle, ask, reply, text } = await open('')
    const { editor } = handle
    const type = (word: string, at: number) => editor.view.dispatch(editor.state.tr.insertText(word, at))
    await ask('写一段')
    expect(page.querySelector('.editor-ai-place')?.textContent).toBe('AI 会写在这里')
    expect(page.querySelectorAll('.editor-ai-expected i')).toHaveLength(3)
    type('挡路', 1)
    editor.commands.splitBlock()
    expect(text()).toBe('')
    expect(page.querySelector('.ProseMirror')!.getAttribute('contenteditable')).toBe('false')
    reply('写了', { markdown: '第一段\n\n第二段', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第一段\n\n第二段')
    expect(page.querySelector('.ProseMirror')!.getAttribute('contenteditable')).toBe('true')
    expect(page.querySelector('.editor-ai-locked, .editor-ai-expected, [data-working]')).toBeNull()
    type('新', 1)
    expect(text()).toBe('新第一段\n\n第二段')
    // What was sent along is marked. Nothing can be changed, typed or undone.
    editor.commands.setTextSelection({ from: 1, to: 4 })
    await vi.waitFor(() => expect(host.querySelector('.ai-reference')).not.toBeNull())
    await ask('改写')
    expect(page.querySelector('.editor-ai-locked')!.textContent).toBe('新第一')
    type('坏', 2)
    type('后', editor.state.doc.content.size - 1)
    editor.commands.undo()
    expect(text()).toBe('新第一段\n\n第二段')
    reply('改了', { markdown: '改好', reference: 1, placement: 'replace' })
    expect(text()).toBe('改好段\n\n第二段')
    editor.commands.undo()
    expect(text()).toBe('新第一段\n\n第二段')
  })

  it('writes at the end when the caret was never put anywhere and the answer names no place', async () => {
    const { ask, reply, text } = await open('第一段\n\n第二段')
    expect((await ask('补充')).cursor).toBeUndefined()
    reply('加了', { markdown: '补充', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第一段\n\n第二段\n\n补充')
  })

  it('does not take a document as known when sending it failed', async () => {
    const { start, ask, host } = await open('正文')
    start.mockRejectedValueOnce(new Error('offline'))
    await ask('一')
    await vi.waitFor(() => expect(host.textContent).toContain('offline'))
    expect((await ask('二')).document.blocks).toHaveLength(1)
  })

  it.each([false, true])('changes, adds to and deletes the blocks it names, in place (grouped %s)', async (grouped) => {
    const { page, handle, ask, reply, text } = await open('第一段\n\n第二段\n\n第三段\n\n第四段', grouped)
    await ask('把第二段改短')
    reply('改了', { markdown: '二', reference: null, blocks: { from: 2, to: 2 }, placement: 'replace' })
    expect(page.querySelector('.editor-ai-decision')).toBeNull()
    expect(text()).toBe('第一段\n\n二\n\n第三段\n\n第四段')
    await ask('第三段后面补一句')
    reply('加了', { markdown: '补充', reference: null, blocks: { from: 3, to: 3 }, placement: 'below' })
    expect(text()).toBe('第一段\n\n二\n\n第三段\n\n补充\n\n第四段')
    await ask('删掉二和第三段')
    reply('删了', { markdown: '', reference: null, blocks: { from: 2, to: 3 }, placement: 'replace' })
    expect(text()).toBe('第一段\n\n补充\n\n第四段')
    handle.editor.commands.undo()
    expect(text()).toBe('第一段\n\n二\n\n第三段\n\n补充\n\n第四段')
    await ask('全删')
    reply('删了', { markdown: '', reference: null, blocks: { from: 1, to: 5 }, placement: 'replace' })
    expect(text()).toBe('')
  })

  it('appends successive answers in order without duplicating a completion', async () => {
    const { ask, reply, text } = await open('开头')
    await ask('介绍')
    reply('介绍', { markdown: '## 简介\n\n**重点**', reference: null, blocks: null, placement: 'below' })
    afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } }))
    await ask('补充')
    reply('补充', { markdown: '补充段', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('开头\n\n## 简介\n\n**重点**\n\n补充段')
  })

  it('never writes a partial answer if generation is interrupted or fails', async () => {
    const { ask, text } = await open('原文')
    for (const status of ['interrupted', 'failed'] as const) {
      await ask('分析')
      receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
        item: { id: 'a', type: 'agentMessage', text: JSON.stringify({ answer: '不应写入', revision: null }) } } })
      afterUiEvent(() => receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status } } }))
      expect(text()).toBe('原文')
    }
  })

  it('honors Stop even if completion beats the interrupt acknowledgement', async () => {
    vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
    const { host, ask, reply, text } = await open('保留')
    await ask('删除')
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-send-stop')!.click())
    reply('删除', { markdown: '', reference: null, blocks: { from: 1, to: 1 }, placement: 'replace' })
    expect(text()).toBe('保留')
  })

  it('preserves a cursor moved elsewhere while waiting for the answer', async () => {
    const { handle, ask, reply, text } = await open('第一段\n\n第二段')
    handle.editor.commands.setTextSelection(7)
    await ask('补充')
    handle.editor.commands.setTextSelection(2)
    reply('补充', { markdown: '补充段', reference: null, blocks: null, placement: 'below' })
    expect(text()).toBe('第一段\n\n第二段\n\n补充段')
    expect(handle.editor.state.selection.from).toBe(2)
  })

  it('keeps invalid or stale targets from falling back to the cursor', async () => {
    const { handle, ask, reply, text } = await open('第一段\n\n第二段')
    await ask('补充第二段')
    handle.editor.view.dispatch(handle.editor.state.tr.insertText('新', 7).setMeta('addToHistory', false))
    reply('加了', { markdown: '不应插入', reference: null, blocks: { from: 2, to: 2 }, placement: 'below' })
    expect(text()).toBe('第一段\n\n第新二段')
    await ask('修改')
    reply('改了', { markdown: '不应插入', reference: 6, blocks: null, placement: 'replace' })
    expect(text()).toBe('第一段\n\n第新二段')
  })

  it('deletes a selected passage, and leaves blocks alone that were edited meanwhile', async () => {
    const { page, host, handle, ask, reply, text } = await open('保留这里，删掉这里。\n\n第二段')
    handle.editor.commands.setTextSelection({ from: 6, to: 11 })
    await vi.waitFor(() => expect(host.querySelector('.ai-reference span')?.textContent).toBe('删掉这里。'))
    await ask('删掉')
    reply('删了', { markdown: '', reference: 1, blocks: null, placement: 'replace' })
    expect(text()).toBe('保留这里，\n\n第二段')

    handle.editor.commands.setTextSelection(2)
    await vi.waitFor(() => expect(host.querySelector('.ai-reference')).toBeNull())
    await ask('改第二段')
    const end = handle.editor.state.doc.content.size - 1
    handle.editor.view.dispatch(handle.editor.state.tr.insertText('我改过', end).setMeta('addToHistory', false))
    reply('改了', { markdown: '二', reference: null, blocks: { from: 2, to: 2 }, placement: 'replace' })
    expect(page.querySelector('.editor-ai-decision')).toBeNull()
    expect(host.querySelector('.ai-notice')).not.toBeNull()
    expect(text()).toBe('保留这里，\n\n第二段我改过')
  })
})

it('disables sending after a disconnect and keeps the draft through reconnection', async () => {
  let receive!: (event: AiEvent) => void
  const account = vi.spyOn(ai, 'account').mockResolvedValue({ email: 'user@example.org', plan: 'plus' })
  const mocks = [account, vi.spyOn(ai, 'usage').mockResolvedValue({}),
    vi.spyOn(ai, 'events').mockImplementation(async fn => { receive = fn; return () => {} }),
    vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])]
  const host = document.body.appendChild(document.createElement('div'))
  const page = document.body.appendChild(document.createElement('div'))
  const handle = createEditor({ element: page, scrollRoot: page, markdown: '原文', onUpdate() {} })
  const dispose = render(() => createComponent(AiSidebar, {
    open: true, loading: false, title: '样例.md', editor: () => handle.editor, quote: undefined,
    history: { active: 0, next: 0, conversations: [{ id: 0, draft: '未发送', messages: [], references: [] }] },
    pickReference: async () => undefined, onClose() {}, onQuoteConsumed() {},
  }), host)
  const disabled = () => host.querySelector<HTMLButtonElement>('.ai-send')?.disabled
  try {
    await vi.waitFor(() => expect(disabled()).toBe(false))
    afterUiEvent(() => receive({ method: 'disconnected' }))
    expect(disabled()).toBe(true)
    expect(host.querySelector('textarea')?.value).toBe('未发送')
    afterUiEvent(() => receive({ method: 'account/updated' }))
    await vi.waitFor(() => expect(disabled()).toBe(false))
    expect(handle.toMarkdown()).toBe('原文')
  } finally {
    dispose()
    handle.destroy()
    host.remove()
    page.remove()
    for (const mock of mocks) mock.mockRestore()
  }
})

it('reads the text for the document while it is being written, once its place is known', () => {
  const whole = JSON.stringify({ answer: '说明 "text": 不算', revision: { blocks: { from: 2, to: 2 }, placement: 'replace', reference: null, text: '# 标题\n\n"正文" \u2028完' } })
  const seen = Array.from(whole, (_, i) => partialAiRevision(whole.slice(0, i + 1))).filter(value => !!value)
  expect(seen[0]).toEqual({ markdown: '#', reference: null, placement: 'replace', blocks: { from: 2, to: 2 } })
  expect(seen.at(-1)!.markdown).toBe('# 标题\n\n"正文" \u2028完')
  seen.slice(1).forEach((value, i) => expect(value.markdown.startsWith(seen[i].markdown)).toBe(true))
  expect(partialAiRevision('{"answer":"还没到正文","revision":{"blocks":null,')).toBeUndefined()
})

describe('while the answer is being written', () => {
  let receive: (event: AiEvent) => void
  let finish = () => {}
  afterEach(() => { finish(); vi.restoreAllMocks() })
  const block = (text: string) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] })
  const other = [block('另一篇')]

  async function begin(paragraphs: string[], request = '分析') {
    const listeners = new Set<(event: AiEvent) => void>()
    receive = event => afterUiEvent(() => listeners.forEach(listener => listener(event)))
    vi.spyOn(ai, 'events').mockImplementation(async listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
    vi.spyOn(ai, 'account').mockResolvedValue({ email: '', plan: 'test' })
    vi.spyOn(ai, 'usage').mockResolvedValue({})
    vi.spyOn(ai, 'models').mockResolvedValue([{ model: 'test' }])
    vi.spyOn(ai, 'newThread').mockResolvedValue('thread')
    vi.spyOn(ai, 'closeThread').mockResolvedValue(undefined)
    const stop = vi.spyOn(ai, 'stop').mockResolvedValue(undefined)
    const start = vi.spyOn(ai, 'start').mockResolvedValue('turn')
    const host = document.body.appendChild(document.createElement('div'))
    const page = document.body.appendChild(document.createElement('div'))
    const handle = createEditor({ element: page, scrollRoot: page, markdown: '', onUpdate: vi.fn() })
    handle.loadBlocks(paragraphs.map(block))
    let history: AiConversationHistory = { active: 0, next: 0, conversations: [] }
    const onResumed = vi.fn()
    const [active, setActive] = createSignal(true)
    // Match App's callback, which returns the updated list of working documents.
    const [, setWorkingDocs] = createSignal<string[]>([])
    const onWorking = vi.fn((working: boolean) => setWorkingDocs(working ? ['文.md'] : []))
    const mount = () => render(() => createComponent(AiSidebar, {
      get active() { return active() }, get open() { return active() }, onWorking, loading: false, title: '文.md', path: '/文.md', onResumed, history,
      editor: () => active() ? handle.editor : undefined, quote: undefined, pickReference: async () => undefined, onClose() {}, onQuoteConsumed() {},
    }), host)
    let dispose = mount()
    finish = () => { dispose(); handle.destroy(); host.remove(); page.remove(); aiUnfinished.forget('/文.md'); finish = () => {} }
    const input = host.querySelector<HTMLTextAreaElement>('.ai-compose textarea')!
    input.value = request
    afterUiEvent(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('.ai-send')?.disabled).toBe(false))
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-send')!.click())
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    const write = (delta: string) => receive({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn', itemId: 'a', delta } })
    const complete = (text: string, status = 'completed') => {
      receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id: 'a', type: 'agentMessage', text } } })
      receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status } } })
    }
    /** Nothing of the window is left but the file and what was stored. */
    const reload = (blocks: string[], between = () => {}) => {
      dispose()
      between()
      handle.loadBlocks(blocks.map(block))
      history = { active: 0, next: 0, conversations: [] }
      dispose = mount()
    }
    return { host, page, handle, history, start, reload, onResumed, stop, onWorking, write, complete, text: () => handle.toMarkdown().trim(),
      leave: () => { afterUiEvent(() => setActive(false)); handle.loadBlocks(other) },
      back: (blocks: string[]) => { handle.loadBlocks(blocks.map(block)); afterUiEvent(() => setActive(true)) },
      remount: () => { dispose(); dispose = mount() } }
  }
  const answer = (revision: object) => JSON.stringify({ answer: '好了', revision })

  it('shows the text in its place in the document, and changes the document only at the end', async () => {
    const { page, write, complete, text } = await begin(['第一段', '第二段'])
    const whole = answer({ blocks: { from: 1, to: 1 }, placement: 'below', reference: null, text: '## 小标题\n\n很**重要**' })
    write(whole.slice(0, -6))
    await vi.waitFor(() => expect(page.querySelector('.editor-ai-live h2')?.textContent).toBe('小标题'))
    expect(page.querySelector('.editor-ai-live')!.previousElementSibling?.textContent).toBe('第一段')
    expect(text()).toBe('第一段\n\n第二段')
    expect(page.querySelector('.editor-ai-live')!.nextElementSibling?.textContent).toBe('AI 正在写…')
    expect(page.querySelectorAll('.editor-ai-place')).toHaveLength(1)
    complete(whole)
    expect(page.querySelector('.editor-ai-live')).toBeNull()
    expect(text()).toBe('第一段\n\n## 小标题\n\n很**重要**\n\n第二段')
  })

  describe('when the connection breaks', () => {
    const intro = '# 报告\n\n' + '已经写好的内容。'.repeat(60) + '\n\n'
    const rest = '## 第二节\n\n后面的内容。'
    const head = { blocks: { from: 1, to: 1 }, placement: 'below', reference: null }
    const send = (method: 'error' | 'delta' | 'end', turn: string, value = '') => {
      const params = { threadId: 'thread', turnId: turn }
      if (method === 'error') receive({ method, params: { ...params, willRetry: true, error: { message: 'Reconnecting... 1/5' } } })
      else if (method === 'delta') receive({ method: 'item/agentMessage/delta', params: { ...params, itemId: turn + value.length, delta: value } })
      else {
        if (value) receive({ method: 'item/completed', params: { ...params, item: { id: 'm', type: 'agentMessage', text: value } } })
        receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turn, status: value ? 'completed' : 'interrupted' } } })
      }
    }

    it('keeps what is written and asks only for the rest', async () => {
      const { host, page, stop, write, text } = await begin(['第一段'])
      const start = vi.mocked(ai.start).mockResolvedValue('turn2')
      write(answer({ ...head, text: intro + '## 第二' }).slice(0, -3))
      await vi.waitFor(() => expect(page.querySelector('.editor-ai-live h1')).toBeTruthy())
      send('error', 'turn')
      expect(stop).toHaveBeenCalledWith('thread', 'turn')
      expect(host.textContent).toContain('接着写')
      // Codex already writes everything again. None of it may show.
      send('delta', 'turn', '{"answer":"重来","revision":{')
      send('end', 'turn')
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
      const input = JSON.parse(start.mock.calls[1]![1])
      expect(input.written).toBe(intro)
      expect(input.document).toBeUndefined()
      expect(start.mock.calls[1]!.slice(2)).toEqual(start.mock.calls[0]!.slice(2))
      const whole = answer({ ...head, blocks: null, text: rest })
      // The document is redrawn at most every 80 ms.
      await new Promise(resolve => setTimeout(resolve, 90))
      send('delta', 'turn2', whole.slice(0, -5))
      await vi.waitFor(() => expect(page.querySelector('.editor-ai-live h2')?.textContent).toBe('第二节'))
      expect(page.querySelector('.editor-ai-live h1')).toBeTruthy()
      send('end', 'turn2', whole)
      expect(text()).toBe('第一段\n\n' + intro + rest)
      expect(host.textContent).not.toContain('接着写')
    })

    it('lets Codex start again when hardly anything was written, or it cannot be stopped', async () => {
      const { stop, write, text } = await begin(['第一段'])
      write(answer({ ...head, text: '开头' }).slice(0, -4))
      send('error', 'turn')
      expect(stop).not.toHaveBeenCalled()
      stop.mockRejectedValue(new Error('gone'))
      send('delta', 'turn', answer({ ...head, text: intro + '尾' }).slice(0, -3))
      send('error', 'turn')
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
      await Promise.resolve()
      send('end', 'turn', answer({ ...head, text: '重新写好' }))
      expect(text()).toBe('第一段\n\n重新写好')
      expect(ai.start).toHaveBeenCalledOnce()
    })

    it('stops for good when the user stops it meanwhile', async () => {
      const { host, write, text } = await begin(['第一段'])
      write(answer({ ...head, text: intro + '尾' }).slice(0, -3))
      send('error', 'turn')
      afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-send-stop')!.click())
      send('end', 'turn')
      expect(ai.start).toHaveBeenCalledOnce()
      expect(text()).toBe('第一段')
      expect(host.textContent).toContain('已停止')
    })

    it('joins the parts cleanly', () => {
      const kept = keepAiAnswer(answer({ ...head, text: intro + '| a | b' }).slice(0, -3))!
      expect(kept.text).toBe(intro)
      const joined = (value: string) => JSON.parse(continueAiAnswer(kept, answer({ ...head, text: value }))).revision.text
      expect(joined(rest)).toBe(intro + rest)
      expect(joined('\n\n' + rest)).toBe(intro + rest)
      expect(joined('已经写好的内容。\n\n' + rest)).toBe(intro + rest)
      expect(joined(intro + '全新的版本')).toBe(intro + '全新的版本')
      expect(joined('')).toBe(intro)
      const long = keepAiAnswer(answer({ ...head, text: '完整的一句话。'.repeat(80) + '半句' }).slice(0, -3))!
      expect(long.text).toBe('完整的一句话。'.repeat(80))
      expect(keepAiAnswer(answer({ ...head, text: '太短。' }))).toBeUndefined()
      expect(keepAiAnswer('{"answer":"还没')).toBeUndefined()
    })
  })

  describe('when the window is reloaded meanwhile', () => {
    const first = '# 报告\n\n' + '已经写好的内容。'.repeat(60) + '\n\n'
    const begun = { blocks: null, placement: 'below', reference: null, text: first + '写到一' }
    const rest = '## 第二节\n\n后面的内容。'
    const button = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('.ai-reply-actions button')].find(node => node.textContent === name)
    const end = (turn: string, text: string) => {
      receive({ method: 'item/completed', params: { threadId: 'thread', turnId: turn, item: { id: 'm', type: 'agentMessage', text } } })
      receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turn, status: 'completed' } } })
    }
    const written = async (page: HTMLElement, write: (delta: string) => void) => {
      write(answer(begun).slice(0, -3))
      await vi.waitFor(() => expect(page.querySelector('.editor-ai-live h1')).toBeTruthy())
    }

    it('goes on by itself from where it was, in the same place', async () => {
      const { page, start, reload, onResumed, write, text } = await begin(['第一段', '第二段'])
      await written(page, write)
      start.mockResolvedValue('turn2')
      // The file was edited elsewhere before.
      reload(['第一段', '新的', '第二段'])
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
      expect(onResumed).toHaveBeenCalledOnce()
      const input = JSON.parse(start.mock.calls[1]![1])
      expect(input.written).toBe(first)
      expect(input.request).toContain('分析')
      expect(page.querySelector('.editor-ai-live h1')).toBeTruthy()
      end('turn2', answer({ ...begun, text: rest }))
      expect(text()).toBe('第一段\n\n新的\n\n第二段\n\n' + first + rest)
      expect(aiUnfinished.load('/文.md')).toBeUndefined()
      // Nothing comes again after the next start.
      reload(['第一段'])
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(start).toHaveBeenCalledTimes(2)
    })

    it('asks first when that was long ago, and shows what there is', async () => {
      const { host, page, start, reload, write, text } = await begin(['第一段'])
      await written(page, write)
      const now = Date.now()
      reload(['第一段'], () => vi.spyOn(Date, 'now').mockReturnValue(now + 3600_000))
      await vi.waitFor(() => expect(button(host, '接着写')).toBeTruthy())
      await vi.waitFor(() => expect(page.querySelector('.editor-ai-place')?.textContent).toBe('AI 写到这里中断了'))
      expect(page.querySelector('.editor-ai-live h1')).toBeTruthy()
      expect(start).toHaveBeenCalledOnce()
      expect(text()).toBe('第一段')
      start.mockResolvedValue('turn2')
      await vi.waitFor(() => expect(button(host, '接着写')!.disabled).toBe(false))
      afterUiEvent(() => button(host, '接着写')!.click())
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
      end('turn2', answer({ ...begun, text: rest }))
      expect(text()).toBe('第一段\n\n' + first + rest)
    })

    it('keeps what is written after a failure until it is thrown away', async () => {
      const { host, page, start, reload, write, complete, text } = await begin(['第一段'])
      await written(page, write)
      complete(answer(begun).slice(0, -3), 'failed')
      await vi.waitFor(() => expect(page.querySelector('.editor-ai-place')?.textContent).toBe('AI 写到这里中断了'))
      // It failed in front of the reader, so it does not begin again by itself.
      reload(['第一段'])
      await vi.waitFor(() => expect(button(host, '接着写')).toBeTruthy())
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(start).toHaveBeenCalledOnce()
      afterUiEvent(() => button(host, '放弃')!.click())
      expect(page.querySelector('.editor-ai-live, .editor-ai-place')).toBeNull()
      expect(button(host, '接着写')).toBeUndefined()
      expect(aiUnfinished.load('/文.md')).toBeUndefined()
      expect(text()).toBe('第一段')
    })

    it('offers to go on after Stop, and writes an answer that was complete', async () => {
      const { host, page, write, complete, reload, leave, back, text } = await begin(['第一段'])
      await written(page, write)
      complete(answer(begun).slice(0, -3), 'interrupted')
      expect(page.querySelector('.editor-ai-live')).toBeNull()
      expect(button(host, '接着写')).toBeTruthy()
      expect(aiUnfinished.load('/文.md')).toBeUndefined()
      vi.mocked(ai.start).mockResolvedValue('turn2')
      afterUiEvent(() => button(host, '接着写')!.click())
      await vi.waitFor(() => expect(ai.start).toHaveBeenCalledTimes(2))
      // It is finished while another document is open, and the window is closed before this one is seen again.
      leave()
      end('turn2', answer({ ...begun, text: rest }))
      expect(aiUnfinished.load('/文.md')?.progress.state).toBe('done')
      reload(['另一篇'])
      back(['第一段'])
      await vi.waitFor(() => expect(text()).toBe('第一段\n\n' + first + rest))
      expect(ai.start).toHaveBeenCalledTimes(2)
      expect(aiUnfinished.load('/文.md')).toBeUndefined()
    })
  })

  it('leaves nothing behind when it is stopped halfway', async () => {
    const { page, write, complete, text } = await begin([''])
    const whole = answer({ blocks: null, placement: 'below', reference: null, text: '写到一半' })
    write(whole.slice(0, -4))
    await vi.waitFor(() => expect(page.querySelector('.editor-ai-live')?.textContent).toBe('写到一'))
    expect(page.querySelector('.editor-ai-filled')).not.toBeNull()
    complete(whole, 'interrupted')
    expect(page.querySelector('.editor-ai-live, .editor-ai-filled')).toBeNull()
    expect(text()).toBe('')
  })

  it('goes on in the background, and writes into its own document when that is open again', async () => {
    const { host, handle, stop, onWorking, leave, back, write, complete, remount, text } = await begin(['第一段', '第二段', ''])
    expect(onWorking).toHaveBeenLastCalledWith(true, expect.any(Function))
    leave()
    expect(host.querySelector<HTMLElement>('aside')!.hidden).toBe(true)
    const whole = answer({ blocks: { from: 2, to: 2 }, placement: 'replace', reference: null, text: '改好的第二段' })
    write(whole.slice(0, -6))
    complete(whole)
    expect(onWorking).toHaveBeenLastCalledWith(false, undefined)
    expect(stop).not.toHaveBeenCalled()
    expect(text()).toBe('另一篇')
    // Its sidebar is gone by now. The conversation holds the answer.
    remount()
    expect(text()).toBe('另一篇')
    handle.editor.setEditable(false, false)
    back(['第一段', '第二段'])
    expect(text()).toBe('第一段\n\n第二段')
    handle.editor.setEditable(true, false)
    await vi.waitFor(() => expect(text()).toBe('第一段\n\n改好的第二段'))
    expect(host.querySelector('.ai-change')?.textContent).toContain('已应用到文档')
    remount()
    expect(text()).toBe('第一段\n\n改好的第二段')
  })

  it('shows the rest when the reader comes back in time, and spares a passage that changed on disk', async () => {
    const { page, leave, back, write, complete, text } = await begin(['第一段', '第二段'])
    leave()
    back(['新的开头', '第一段', '第二段'])
    const whole = answer({ blocks: { from: 2, to: 2 }, placement: 'below', reference: null, text: '补充' })
    write(whole.slice(0, -3))
    await vi.waitFor(() => expect(page.querySelector('.editor-ai-live')?.textContent).toBe('补充'))
    leave()
    back(['新的开头', '第一段', '第二段改了'])
    complete(whole)
    expect(text()).toBe('新的开头\n\n第一段\n\n第二段改了')
  })

  it('shows the differences, closes them, and finds them again after another document and further writing', async () => {
    const { host, page, handle, leave, back, complete, remount, text } = await begin(['第一段没有变', '这个产品的下载速度很快'])
    complete(answer({ blocks: { from: 2, to: 2 }, placement: 'replace', reference: null, text: '这个产品的下载速度很慢\n\n补充一段' }))
    const button = () => [...host.querySelectorAll<HTMLButtonElement>('.ai-change-title button')].at(-1)!
    expect(button().textContent).toBe('查看差异')
    afterUiEvent(() => button().click())
    const inPage = (selector: string) => [...page.querySelectorAll(selector)].map(node => node.textContent)
    expect(inPage('.editor-diff-removed')).toHaveLength(1)
    expect(inPage('.editor-diff-added')).toHaveLength(1)
    // Blocks out of view are drawn without their text.
    expect(inPage('.editor-diff-added-block')).toHaveLength(1)
    expect(button().textContent).toBe('隐藏差异')
    afterUiEvent(() => button().click())
    expect(page.querySelector('.editor-diff-added')).toBeNull()

    leave()
    remount()
    // The file on disk differs a little inside of the answer.
    back(['第一段没有变', '这个产品的下载速度 很慢', '补充一段'])
    handle.editor.view.dispatch(handle.editor.state.tr.insertText('新', handle.editor.state.doc.content.size - 1))
    afterUiEvent(() => button().click())
    expect(inPage('.editor-diff-added-block')).toHaveLength(1)
    // Writing on closes them. They would no longer be right.
    afterUiEvent(() => handle.editor.view.dispatch(handle.editor.state.tr.insertText('的', handle.editor.state.doc.content.size - 1)))
    expect(page.querySelector('.editor-diff-added')).toBeNull()
    afterUiEvent(() => button().click())
    afterUiEvent(() => [...host.querySelectorAll<HTMLElement>('.ai-change-title button')].find(node => node.textContent === '恢复原文')!.click())
    expect(text()).toBe('第一段没有变\n\n这个产品的下载速度很快')
    expect(host.querySelector('.ai-change')?.textContent).toContain('已恢复原文')
  })

  it('takes the button away quietly when the change is no longer in the document', async () => {
    const { host, handle, complete, text } = await begin(['第一段'])
    complete(answer({ blocks: { from: 1, to: 1 }, placement: 'below', reference: null, text: '补充' }))
    handle.editor.commands.undo()
    expect(text()).toBe('第一段')
    afterUiEvent(() => host.querySelector<HTMLButtonElement>('.ai-change-title button')!.click())
    expect(host.querySelector('.ai-change-title button, .ai-notice')).toBeNull()
  })
})
