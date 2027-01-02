import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { ai } from './ai'

const preference = 'onebox.ai.automatic'
const [enabled, setEnabled] = createSignal(localStorage.getItem(preference) !== 'false')
export const automaticAi = enabled
export function setAutomaticAi(value: boolean) {
  localStorage.setItem(preference, String(value))
  setEnabled(value)
}

type State = 'unknown' | 'ready' | 'signedOut' | 'expired' | 'limited' | 'offline'
export type AiSession = ReturnType<typeof createAiSession>

export function aiFailure(error: unknown) {
  const message = String(error)
  if (/\b401\b|unauthorized|invalid (?:token|credentials)|(?:token|session).*expired|sign in (?:with|to) chatgpt|请先.*登录/i.test(message)) return 'expired'
  if (/\b429\b|rate.limit|usage.limit|quota|额度.*(?:不足|用完)/i.test(message)) return 'limited'
  if (/disconnected|断开连接|连接已断开/i.test(message)) return 'offline'
}

// One account check for all scheduled work. Account events wake sleeping jobs
// immediately. The deadline also lets local content through if Codex is stalled.
export function createAiSession() {
  const [state, setState] = createSignal<State>('unknown')
  const resumed = new Set<() => void>()
  const paused = new Set<() => void>()
  let until = 0
  let version = 0
  let pending: Promise<boolean> | undefined
  let disposed = false
  let off: (() => void) | undefined

  function update(next: State) {
    const previous = untrack(state)
    until = Date.now() + (next === 'limited' ? 15 : 5) * 60000
    setState(next)
    if (next === 'ready' && previous !== 'ready' && previous !== 'unknown') {
      for (const fn of resumed) fn()
    } else if (previous === 'ready' && next !== 'ready') {
      for (const fn of paused) fn()
    }
  }

  function block(reason: 'expired' | 'limited' | 'offline') {
    version++
    pending = undefined
    update(reason)
  }

  // A thread can reject before the service emits a turn completion event.
  function report(error: unknown): undefined {
    const reason = aiFailure(error)
    if (!disposed && reason && untrack(state) === 'ready') block(reason)
  }

  function check(force = false): Promise<boolean> {
    if (disposed) return Promise.resolve(false)
    if (!force && pending) return pending
    if (!force && Date.now() < until) return Promise.resolve(untrack(state) === 'ready')
    const id = ++version
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 3000) })
    pending = Promise.race([ai.account(), timeout]).then(
      account => account ? 'ready' as const : 'signedOut' as const,
      error => aiFailure(error) ?? 'offline',
    ).then(next => {
      if (disposed) return false
      if (version !== id) return pending ?? untrack(state) === 'ready'
      update(next)
      return next === 'ready'
    }).finally(() => {
      clearTimeout(timer)
      if (version === id) pending = undefined
    })
    return pending
  }

  onSettled(() => {
    void ai.events(event => {
      if (disposed) return
      if (event.method === 'disconnected') block('offline')
      if (event.method === 'account/updated' || (event.method === 'account/login/completed' && event.params.success)) void check(true)
      if (event.method === 'turn/completed' && event.params.turn.error) report(event.params.turn.error.message)
    }).then(close => { if (disposed) close(); else off = close }).catch(() => {})
  })
  onCleanup(() => { disposed = true; off?.() })
  return {
    state, check, report,
    // Unknown still needs a first account check. Signed-out jobs sleep until an account event.
    automatic: () => automaticAi() && state() !== 'signedOut' && state() !== 'expired',
    onReady(fn: () => void) { resumed.add(fn); onCleanup(() => resumed.delete(fn)) },
    onPause(fn: () => void) { paused.add(fn); onCleanup(() => paused.delete(fn)) },
  }
}
