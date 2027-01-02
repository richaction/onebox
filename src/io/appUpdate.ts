import { Channel, isTauri } from '@tauri-apps/api/core'
import { invoke } from './invoke'

export type FoundUpdate = { version: string; notes: string; notes_en: string }
/** `blocked`: it is ready, but something has to be finished first. `problem` is what went wrong. */
export type UpdateState = { version: string; supported: boolean; checked?: number
  step: 'idle' | 'checking' | 'current' | 'found' | 'loading' | 'ready' | 'installing' | 'failed'
  found?: FoundUpdate; progress?: number; blocked?: string; problem?: 'offline' | 'signature' | 'install' }

export const updateSource = {
  enabled: isTauri,
  status: () => invoke<{ version: string; supported: boolean }>('update_status'),
  find: () => invoke<FoundUpdate | null>('update_find'),
  load: (progress: (part: { received: number; total?: number | null }) => void) => invoke<string>('update_load', { updates: new Channel(progress) }),
  /** Starts the new version, and only comes back when that failed. */
  install: () => invoke<void>('update_install'),
}

const checkedKey = 'onebox.update.checked'
const automaticKey = 'onebox.update.automatic'
const day = 86400000
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string) => { try { localStorage.setItem(key, value) } catch { /* Session only. */ } }

/** Looks once a day whether there is a newer Onebox. Nothing is loaded or changed before the reader asks for it. */
export function createAppUpdate() {
  let state: UpdateState = { version: '', supported: false, step: 'idle', checked: Number(stored(checkedKey)) || undefined }
  const listeners = new Set<(state: UpdateState) => void>()
  const set = (next: Partial<UpdateState>) => { state = { ...state, ...next }; for (const listener of listeners) listener(state) }
  const busy = () => state.step === 'checking' || state.step === 'loading' || state.step === 'installing'

  async function check(byHand = true) {
    if (!state.supported || busy() || state.step === 'ready') return
    const before = state.found ? 'found' as const : 'idle' as const
    if (byHand) set({ step: 'checking', problem: undefined })
    try {
      const found = await updateSource.find()
      if (busy() && state.step !== 'checking') return
      const checked = Date.now()
      store(checkedKey, String(checked))
      set({ checked, found: found ?? undefined, step: found ? 'found' : byHand ? 'current' : 'idle', problem: undefined })
    } catch {
      // Nobody asked, so nobody has to hear of it.
      if (byHand) set({ step: 'failed', problem: 'offline' })
      else if (state.step === 'checking') set({ step: before })
    }
  }

  /** Loads the new version, then saves everything with `leave` and starts it. Goes on from where an earlier try ended. */
  async function run(leave: () => Promise<void>) {
    if (busy() || (!state.found && state.step !== 'ready')) return
    if (state.step !== 'ready') {
      set({ step: 'loading', progress: undefined, problem: undefined, blocked: undefined })
      try {
        const version = await updateSource.load(({ received, total }) => { if (state.step === 'loading' && total) set({ progress: Math.min(1, received / total) }) })
        set({ step: 'ready', found: { ...state.found!, version } })
      } catch (error) {
        set({ step: 'failed', problem: String(error).includes('signature') ? 'signature' : 'offline' })
        return
      }
    }
    set({ blocked: undefined, problem: undefined })
    try { await leave() } catch (error) {
      set({ blocked: error instanceof Error ? error.message : String(error) })
      return
    }
    set({ step: 'installing' })
    try { await updateSource.install() } catch { set({ step: 'ready', problem: 'install' }) }
  }

  const automatic = () => stored(automaticKey) !== 'off'
  const tick = () => { if (automatic() && Date.now() - (state.checked ?? 0) >= day) void check(false) }
  /** Begins to look now and then. Returns what ends it. */
  function start() {
    if (!updateSource.enabled()) return () => {}
    let timer: ReturnType<typeof setInterval> | undefined
    let first: ReturnType<typeof setTimeout> | undefined
    let ended = false
    void updateSource.status().then(status => {
      if (ended) return
      set(status)
      if (!status.supported) return
      // Not while the window is still being filled.
      first = setTimeout(tick, 20000)
      timer = setInterval(tick, 3600000)
    }).catch(() => {})
    return () => { ended = true; clearTimeout(first); clearInterval(timer) }
  }
  return { state: () => state, check, run, start, automatic, setAutomatic: (on: boolean) => store(automaticKey, on ? 'on' : 'off'),
    listen: (listener: (state: UpdateState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
}
export type AppUpdate = ReturnType<typeof createAppUpdate>
export const appUpdate = createAppUpdate()
