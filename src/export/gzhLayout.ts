import { t } from '../i18n'
import DOMPurify from 'dompurify'
import { ai } from '../io/ai'
import { skillFile, themeLibrary, type WechatTheme } from './gzh'
import { taskRow } from './wechatTasks'
import { portableArticle } from './wechat'
import { addReferences } from './wewrite/paste'

export function layoutInput(body: HTMLElement) {
  const source = body.cloneNode(true) as HTMLElement
  const images = [...source.querySelectorAll('img')].map((img, i) => {
    const copy = img.cloneNode(true) as HTMLImageElement
    img.src = 'onebox-image-' + i
    for (const attr of [...img.attributes]) if (!['alt', 'src'].includes(attr.name)) img.removeAttribute(attr.name)
    return copy
  })
  return { source, images }
}

const allowedTags = 'section p span h1 h2 h3 h4 h5 h6 strong b em i s del u mark blockquote code pre ul ol li table thead tbody tr th td a sup sub br hr img'.split(' ')
const safeStyles = /^(?:background(?:-color)?|color|font(?:-(?:family|weight|size|style|variant-numeric))?|line-height|letter-spacing|text-(?:align|indent|decoration(?:-line)?|transform)|margin(?:-(?:top|left|bottom|right))?|padding(?:-(?:top|left|bottom|right))?|border(?:-[a-z-]+)?|box-(?:shadow|sizing)|display|(?:min-|max-)?(?:width|height)|flex(?:-(?:grow|shrink|basis|direction|wrap))?|align-items|justify-content|gap|white-space|overflow-wrap|word-break|vertical-align|table-layout|opacity)$/

export function finishLayout(raw: string, body: HTMLElement, images: HTMLImageElement[], accent: string) {
  // Inert template keeps resources unloaded even while checking untrusted model output.
  const template = document.createElement('template')
  template.innerHTML = raw.trim()
  const clean = DOMPurify.sanitize(template.content, { ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: ['style', 'leaf', 'src', 'alt', 'href', 'rowspan', 'colspan', 'data-checked'], ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true })
  const root = clean?.firstElementChild as HTMLElement | null
  if (clean?.children.length !== 1 || root?.tagName !== 'SECTION' || !root.textContent.trim()) throw new Error(t('Incomplete AI layout'))
  const links = new Set([...body.querySelectorAll('a[href]')].map(a => a.getAttribute('href')))
  for (const link of root.querySelectorAll('a')) if (!links.has(link.getAttribute('href'))) link.replaceWith(...link.childNodes)
  const seen = new Set<number>()
  for (const img of root.querySelectorAll('img')) {
    const match = /^onebox-image-(\d+)$/.exec(img.getAttribute('src') ?? '')
    if (!match || !images[+match[1]] || seen.has(+match[1])) throw new Error(t('Images in the AI layout differ from the original'))
    seen.add(+match[1])
    img.setAttribute('src', images[+match[1]].getAttribute('src')!)
    img.alt = images[+match[1]].alt
  }
  if (seen.size !== images.length) throw new Error(t('Missing images in the AI layout'))
  for (const el of [root, ...root.querySelectorAll<HTMLElement>('[style]')]) {
    const safe = el.ownerDocument.createElement('span').style
    for (const property of Array.from(el.style)) {
      const value = el.style.getPropertyValue(property)
      if (safeStyles.test(property) && !/[\\@]|url\s*\(|image\s*\(|image-set\s*\(|var\s*\(|gradient\s*\(/i.test(value)) safe.setProperty(property, value)
    }
    el.style.cssText = safe.cssText
  }
  // Extra navigation is allowed, but a decorative rewrite must never silently drop source prose.
  const normalize = (text: string) => text.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, '')
  const rendered = normalize(root.textContent)
  let offset = 0
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const original = normalize(walker.currentNode.textContent ?? '')
    if (!original) continue
    const found = rendered.indexOf(original, offset)
    if (found < 0) throw new Error(t('AI layout changed the text. Keeping the local layout.'))
    offset = found + original.length
  }
  const originalTasks = [...body.querySelectorAll('li[data-checked]')]
  const tasks = [...root.querySelectorAll<HTMLElement>('li[data-checked]')]
  if (tasks.length !== originalTasks.length || tasks.some((item, i) =>
    item.getAttribute('data-checked') !== originalTasks[i].getAttribute('data-checked'))) {
    throw new Error(t('AI layout changed task states. Keeping the local layout.'))
  }
  for (const list of new Set(tasks.map(item => item.parentElement))) {
    if (list?.matches('ul,ol') && [...list.children].every(item => item.matches('li[data-checked]'))) {
      list.style.cssText += ';padding:0;list-style:none'
    }
  }
  for (const item of tasks.reverse()) {
    const row = taskRow(item, accent)
    item.style.cssText = 'display:block;margin:0;padding:0;list-style:none'
    item.replaceChildren(row)
  }
  addReferences(root, accent)
  return portableArticle(root)
}

export async function refineLayout(body: HTMLElement, theme: WechatTheme, signal: AbortSignal) {
  const [skill, index, library, common, models] = await Promise.all([
    skillFile('SKILL.md'), skillFile('references/theme-index.md'),
    themeLibrary(theme.id),
    skillFile('references/common-components.md'), ai.models(),
  ])
  signal.throwIfAborted()
  const model = models.find(m => m.isDefault) ?? models[0]
  if (!model) throw new Error(t('Sign in from the Onebox AI sidebar first'))
  const { source, images } = layoutInput(body)
  const text = JSON.stringify({ theme: theme.name, skill, index, library, common, article: source.innerHTML })
  if (new TextEncoder().encode(text).length > 130000) throw new Error(t('Article too long for AI layout. Use local formatting.'))
  const thread = await ai.newThread('layout')
  let unsubscribe: (() => void) | undefined
  let turn: string | undefined
  let final = ''
  try {
    signal.throwIfAborted()
    const result = new Promise<string>((resolve, reject) => {
      const abort = () => reject(new Error(t('AI layout canceled')))
      signal.addEventListener('abort', abort, { once: true })
      void (async () => {
        const unlisten = await ai.events(event => {
          if (event.method === 'disconnected') { reject(new Error(t('AI disconnected'))); return }
          if (!('params' in event) || !('threadId' in event.params) || event.params.threadId !== thread) return
          if (event.method === 'item/completed' && event.params.item.type === 'agentMessage' && event.params.item.phase !== 'commentary') final = event.params.item.text
          if (event.method === 'turn/started') turn = event.params.turn.id
          if (event.method === 'turn/completed') {
            if (event.params.turn.status === 'completed') resolve(final)
            else reject(new Error(event.params.turn.error?.message ?? t('AI layout interrupted')))
          }
        })
        if (signal.aborted) { unlisten(); return }
        unsubscribe = unlisten
        turn = await ai.start(thread, text, model.model, model.defaultReasoningEffort, { purpose: 'layout' })
        if (signal.aborted) void ai.stop(thread, turn).catch(() => {})
      })().catch(reject)
    })
    const raw = JSON.parse(await result).html
    if (typeof raw !== 'string') throw new Error(t('Could not load AI layout'))
    return finishLayout(raw, body, images, theme.accent)
  } finally {
    unsubscribe?.()
    if (turn && signal.aborted) await ai.stop(thread, turn).catch(() => {})
    await ai.closeThread(thread).catch(() => {})
  }
}
