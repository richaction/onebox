import { invoke } from './invoke'
import { listen } from '@tauri-apps/api/event'

export type AiAccount = { email: string; plan: string }
export type AiModel = {
  model: string
  displayName?: string
  isDefault?: boolean
  defaultReasoningEffort?: string | null
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[] | null
  serviceTiers?: { id: string; name: string; description?: string }[] | null
}
type UsageWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
export type AiUsage = { limitId?: string | null; primary?: UsageWindow | null; secondary?: UsageWindow | null }
type AssistantItem = { type: string; id: string; text: string; phase?: string }
/** One thing the AI did on the way to its answer: the text is a summary, a query or an address. */
export type AiStep = { id: string; kind: 'thinking' | 'search' | 'page' | 'find'; text: string; done: boolean; failed?: boolean }
/** Adds a step, or brings one that was announced before up to date. */
export function addStep(steps: AiStep[], step: AiStep | { id: string; delta: string }) {
  const known = steps.find(({ id }) => id === step.id)
  if (!('delta' in step)) {
    if (known) Object.assign(known, step, { text: step.text || known.text })
    else steps.push(step)
  } else if (known) known.text += step.delta
  else steps.push({ id: step.id, kind: 'thinking', text: step.delta, done: false })
}
export type AiEvent =
  | { method: 'account/updated' | 'disconnected' }
  | { method: 'account/login/completed'; params: { loginId: string | null; success: boolean; error?: string } }
  | { method: 'account/rateLimits/updated'; params: { rateLimits: AiUsage } }
  | { method: 'turn/started' | 'turn/completed'; params: { threadId: string; turn: { id: string; status: string; error?: { message: string } } } }
  | { method: 'error'; params: { threadId: string; turnId: string; willRetry: boolean; error: { message: string } } }
  | { method: 'item/agentMessage/delta'; params: { threadId: string; turnId: string; itemId: string; delta: string } }
  | { method: 'item/completed'; params: { threadId: string; turnId: string; item: AssistantItem } }
  | { method: 'item/step'; params: { threadId: string; turnId: string; step: AiStep | { id: string; delta: string } } }

export type Purpose = 'layout' | 'subtitles' | 'translation' | 'queries' | 'briefing' | 'match' | 'topic' | 'posts' | 'digest' | 'senses' | 'accounts' | 'feeds' | 'updates' | 'discover' | 'extract' | 'research' | 'review' | 'notequeries' | 'noteanswer'

export const ai = {
  account: () => invoke<AiAccount | null>('ai_account'),
  models: () => invoke<AiModel[]>('ai_models'),
  async usage() {
    const usage = await invoke<{ rateLimits: AiUsage; rateLimitsByLimitId?: { codex?: AiUsage } }>('ai_usage')
    return usage.rateLimitsByLimitId?.codex ?? usage.rateLimits
  },
  login: () => invoke<string>('ai_login'),
  cancelLogin: (loginId: string) => invoke('ai_cancel_login', { loginId }),
  logout: () => invoke('ai_logout'),
  newThread: (purpose?: Purpose) => invoke<string>('ai_new_thread', { purpose }),
  closeThread: (threadId: string) => invoke('ai_close_thread', { threadId }),
  start: (threadId: string, text: string, model: string, effort?: string | null, options: { purpose?: Purpose; serviceTier?: string } = {}) =>
    invoke<string>('ai_start_turn', { threadId, text, model, effort, ...options }),
  stop: (threadId: string, turnId: string) => invoke('ai_stop_turn', { threadId, turnId }),
  events: (callback: (event: AiEvent) => void) => listen<AiEvent>('onebox-ai', ({ payload }) => callback(payload)),
}
