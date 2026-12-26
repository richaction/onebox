import { t } from '../i18n'
import type { AiModel } from '../io/ai'

export const reasoningTiers = [
  { label: t('Low'), values: ['low', 'minimal'] },
  { label: t('Medium'), values: ['medium'] },
  { label: t('High'), values: ['high'] },
  { label: t('X-high'), values: ['xhigh'], costly: true },
  // Codex also lists "ultra" and "persistent". They delegate and go on by themselves, which suits no sidebar answer.
  { label: t('Max'), values: ['max'], costly: true },
] as readonly { label: string; values: readonly string[]; costly?: true }[]

type ReasoningTier = (typeof reasoningTiers)[number]

function reasoningTier(value?: string | null) {
  return reasoningTiers.find((tier) => tier.values.some((effort) => effort === value))
}

export function reasoningLabel(value?: string | null) {
  return reasoningTier(value)?.label
}

export function supportedReasoningEffort(model: AiModel | undefined, tier: ReasoningTier) {
  for (const effort of tier.values) {
    const option = model?.supportedReasoningEfforts?.find(({ reasoningEffort }) => reasoningEffort === effort)
    if (option) return option
  }
}

export function resolveSavedReasoningEffort(model: AiModel | undefined, value?: string | null) {
  const tier = reasoningTier(value)
  return tier ? supportedReasoningEffort(model, tier)?.reasoningEffort : undefined
}

const fastKey = 'onebox.ai.fast'

/** The model's Fast service tier, as Codex lists it ("priority", named "Fast"). */
export function fastTier(model: AiModel | undefined) {
  return model?.serviceTiers?.find(({ id, name }) => /^fast$/iu.test(name) || id === 'priority' || id === 'fast')
}

/** Fast mode is one switch for every model, like Codex's. */
export function savedFast() {
  try { return localStorage.getItem(fastKey) === '1' } catch { return false }
}

export function saveFast(on: boolean) {
  try {
    if (on) localStorage.setItem(fastKey, '1')
    else localStorage.removeItem(fastKey)
  } catch { /* Keep the session choice. */ }
}

/** Service tier to request: the model's Fast tier when Fast mode is on and the model has one. */
export function serviceTier(model: AiModel | undefined, fast: boolean) {
  return fast ? fastTier(model)?.id : undefined
}
