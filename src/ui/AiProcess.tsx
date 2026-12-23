import { createEffect, createSignal, For, Show } from 'solid-js'
import type { AiStep } from '../io/ai'
import { t } from '../i18n'

const spent = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? t('{0} s', seconds) : t('{0} min {1} s', Math.floor(seconds / 60), seconds % 60)
}

const address = (url: string) => {
  try {
    const { host, pathname } = new URL(url)
    return host.replace(/^www\./, '') + (pathname === '/' ? '' : decodeURI(pathname))
  } catch { return url }
}

const label = (step: AiStep) => step.kind === 'search' ? t('Searched the web') : step.kind === 'page'
  ? step.failed ? t('Could not open the page') : t('Read a page') : step.kind === 'find' ? t('Looked for text in the page') : t('Thought')

/** Reasoning summaries come in parts, each led by a bold line. */
const thoughts = (text: string) => text.split(/\n{2,}(?=\*\*)/u).map(part => {
  const [, title, rest] = /^\s*\*\*(.+?)\*\*\s*([\s\S]*)$/u.exec(part) ?? [undefined, '', part]
  return { title: title!, text: rest!.replaceAll('**', '').trim() }
}).filter(part => part.title || part.text)

/** What the AI is doing while it works on an answer, folded to one line once it is done. */
export default function AiProcess(props: { steps: readonly AiStep[]; working: boolean; writing: boolean; started: number; ended?: number }) {
  const [now, setNow] = createSignal(Date.now())
  // Undefined follows the work: open while it runs, folded afterwards.
  const [chosen, setChosen] = createSignal<boolean>()
  createEffect(() => props.working, working => {
    if (!working) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  })
  const open = () => chosen() ?? props.working
  // A thought without a summary says nothing that the heading does not.
  const shown = () => props.steps.filter(step => step.text.trim())
  const heading = () => {
    if (!props.working) return t('Worked for {0}', spent((props.ended ?? props.started) - props.started))
    const last = props.steps.findLast(step => !step.done)
    const doing = props.writing ? t('Writing the answer…') : last?.kind === 'search' ? t('Searching the web…')
      : last?.kind === 'page' || last?.kind === 'find' ? t('Reading a page…') : t('Thinking…')
    return doing + ' ' + spent(now() - props.started)
  }
  return <Show when={props.working || shown().length}>
    <div class="ai-process" data-working={props.working ? '' : undefined}>
      <button type="button" class="ai-process-heading" aria-expanded={open() && shown().length ? 'true' : 'false'}
        disabled={!shown().length} onClick={() => setChosen(!open())}>
        <span>{heading()}</span>
        <Show when={shown().length}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
        </Show>
      </button>
      <Show when={open() && shown().length}>
        <ol>
          <For keyed={false} each={shown()}>{step =>
            <li data-kind={step().kind}>
              <Show when={step().kind === 'thinking'} fallback={
                <><span class="ai-process-label">{label(step())}</span> <span title={step().text}>{step().kind === 'page' ? address(step().text) : step().text}</span></>
              }>
                <For keyed={false} each={thoughts(step().text)}>{part =>
                  <div><Show when={part().title}><strong>{part().title}</strong></Show><Show when={part().text}><p>{part().text}</p></Show></div>
                }</For>
              </Show>
            </li>
          }</For>
        </ol>
      </Show>
    </div>
  </Show>
}
