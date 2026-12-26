import { t, locale } from '../i18n'
import { createMemo, For, Show } from 'solid-js'
import type { AiAccount, AiModel, AiUsage } from '../io/ai'
import AiComposerMenu, { type ComposerMenu } from './AiComposerMenu'
import { quotaWindows } from '../core/aiQuota'
import { fastTier, reasoningLabel, reasoningTiers, supportedReasoningEffort } from '../core/aiReasoning'

/** Codex describes Fast in English ("2x speed, increased usage"); show it in the app's language. */
function fastHint(description: string) {
  const speed = /(\d+(?:\.\d+)?)x speed/iu.exec(description)?.[1]
  const usage = /increased usage/iu.test(description)
  if (!speed) return description
  return t('Fast: {0}× speed{1}', speed, usage ? t(', higher usage') : '')
}

function planName(plan: string) {
  return plan.replace(/(^|_)([a-z])/gu, (_match, prefix: string, letter: string) => (prefix ? ' ' : '') + letter.toUpperCase())
}

function Battery(props: { level?: number }) {
  return <span class={['ai-battery', { 'ai-battery-low': (props.level ?? 100) <= 15 }]} aria-hidden="true">
    <i style={{ width: `${props.level ?? 0}%` }} />
  </span>
}

function modelFamily(model: AiModel) {
  const name = `${model.model} ${model.displayName ?? ''}`.toLowerCase().replace(/_/gu, '-')
  if (/\b(?:gpt|chatgpt|codex|openai|o\d+)\b/u.test(name)) return 'openai'
  if (/\b(?:claude|opus|sonnet|haiku|anthropic)\b/u.test(name)) return 'claude'
  if (/\bgemini\b/u.test(name)) return 'gemini'
  if (/\bgrok\b/u.test(name)) return 'grok'
  if (/\bdeepseek\b/u.test(name)) return 'deepseek'
  return 'other'
}

function FastIcon() {
  return <svg class="ai-fast-icon" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
    <path fill="currentColor" d="M9.3 1.2 3.4 8.6c-.3.4 0 .9.5.9h3.2l-1 5.2c-.1.6.6.9 1 .4l5.9-7.4c.3-.4 0-.9-.5-.9H9.3l1-5.2c.1-.6-.6-.9-1-.4Z" />
  </svg>
}

/** Codex's model button: ⚡ in place of the brand mark when Fast is on, the effort in grey after the name. */
function ModelLabel(props: { text: string; model?: AiModel; fast?: boolean; effort?: string }) {
  return <span class="ai-model-label">
    <Show when={props.fast} fallback={
      <Show when={props.model} keyed>{(model) => {
        const family = modelFamily(model)
        return <span class={`ai-model-icon ai-model-icon-${family}`} aria-hidden="true" />
      }}</Show>
    }><FastIcon /></Show>
    <span class="ai-model-name">{props.text}</span>
    <Show when={props.effort}><span class="ai-model-effort">{props.effort}</span></Show>
  </span>
}

export default function AiComposerControls(props: {
  account?: AiAccount | null
  models: readonly AiModel[]
  model?: AiModel
  usage?: AiUsage
  loadingAccount: boolean
  loadingModels: boolean
  loadingUsage: boolean
  signingIn: boolean
  canCancelLogin: boolean
  working: boolean
  effort?: string
  fast: boolean
  menu?: ComposerMenu | 'conversations'
  accountError: string
  modelError: string
  usageError: string
  onChooseModel: (model: AiModel) => void
  onChooseEffort: (effort: string) => void
  onChooseFast: (fast: boolean) => void
  onMenu: (menu: ComposerMenu | undefined) => void
  onSignIn: () => void
  onCancelSignIn: () => void
  onSignOut: () => void
  onRefreshModels: () => void
  onRefreshUsage: () => void
  onRefreshAccount: () => void
}) {
  const quota = createMemo(() => quotaWindows(props.usage))
  const usageLabel = () => {
    const limiting = quota().limiting
    return limiting ? t('Codex usage, {0} {1}% remaining', limiting.label, limiting.remaining) : t('Codex usage')
  }
  const effort = () => reasoningLabel(props.effort ?? props.model?.defaultReasoningEffort)
  const fastOption = () => fastTier(props.model)
  const fast = () => props.fast && !!fastOption()
  const toggle = (menu: ComposerMenu) => {
    if (props.menu === menu) props.onMenu(undefined)
    else open(menu)
  }
  const open = (menu: ComposerMenu) => props.onMenu(menu)
  const dismiss = (menu: ComposerMenu) => { if (props.menu === menu) props.onMenu(undefined) }
  const modelLabel = () => props.model?.displayName || props.model?.model
    || (props.loadingAccount ? t('Connecting…') : props.account ? t('Choose model') : t('Sign in'))
  const signIn = (label: string) => <Show when={props.signingIn} fallback={
    <button class="ai-popup-option" type="button" disabled={props.loadingAccount || props.working}
      onClick={props.onSignIn}>{label}</button>
  }>
    <p class="ai-popup-hint">{t('Finish signing in to ChatGPT in your browser')}</p>
    <button class="ai-popup-option" type="button" disabled={!props.canCancelLogin} onClick={props.onCancelSignIn}>{t('Cancel sign-in')}</button>
  </Show>

  return (
    <div class="ai-composer-settings">
      <AiComposerMenu kind="usage" open={props.menu === 'usage'} label={usageLabel()}
        onToggle={() => toggle('usage')} onDismiss={() => dismiss('usage')}
        trigger={<Battery level={quota().limiting?.remaining} />}>
        <section aria-label={t('Usage details')}>
          <strong>{t('Codex usage')}</strong>
          <Show when={props.account} fallback={
            <button class="ai-popup-option" type="button" onClick={() => open('model')}>{t('Sign in to see usage')}</button>
          }>
            <For each={quota().windows}>
              {(window) => <div class="ai-quota">
                <div>
                  <span>{window.label}</span>
                  <Show when={window.resetsAt}>
                    {(timestamp) => <small>{t('Resets at')} {new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(timestamp() * 1000)}</small>}
                  </Show>
                </div>
                <span class="ai-quota-level"><Battery level={window.remaining} /> {t('{0}% remaining', window.remaining)}</span>
              </div>}
            </For>
            <Show when={props.usageError}>
              <p class="ai-popup-error" role="status">{props.usageError}</p>
            </Show>
            <Show when={!quota().windows.length && !props.usageError}>
              <p class="ai-popup-hint">{props.loadingUsage ? t('Loading usage…') : t('No usage data yet')}</p>
            </Show>
            <button class="ai-popup-option" type="button" disabled={props.loadingUsage} onClick={props.onRefreshUsage}>{t('Refresh usage')}</button>
          </Show>
        </section>
      </AiComposerMenu>
      <AiComposerMenu kind="model" open={props.menu === 'model'}
        label={t('AI model, {0}{1}{2}', modelLabel(), effort() ? t(', reasoning effort {0}', effort()) : '', fast() ? t(', Fast mode') : '')}
        onToggle={() => toggle('model')} onDismiss={() => dismiss('model')}
        trigger={<><ModelLabel text={modelLabel()} model={props.model} fast={fast()} effort={props.model ? effort() : undefined} /><i aria-hidden="true" /></>}>
        <section aria-label={t('Model and account')}>
          <Show when={props.account} keyed fallback={signIn(t('Sign in with ChatGPT'))}>
            {(account) => <>
              <div class="ai-model-account">
                <span title={account.email}>ChatGPT {planName(account.plan)}</span>
                <button class="ai-subtle" type="button" disabled={props.working} onClick={props.onSignOut}>{t('Sign out')}</button>
              </div>
              <div class="ai-model-options" aria-label={t('Available models')}>
                <For each={props.models}>{(model) =>
                  <button class="ai-popup-option ai-model-option" type="button"
                    aria-pressed={model.model === props.model?.model ? 'true' : 'false'} disabled={props.working}
                    onClick={() => props.onChooseModel(model)}>
                    <ModelLabel text={model.displayName || model.model} model={model} />
                    <Show when={model.model === props.model?.model}><span aria-hidden="true">✓</span></Show>
                  </button>
                }</For>
              </div>
              <Show when={props.model && reasoningTiers.some((tier) => supportedReasoningEffort(props.model, tier))}>
                <div class="ai-reasoning">
                  <div class="ai-reasoning-label">{t('Reasoning effort')}</div>
                  <div class="ai-effort-options" role="group" aria-label={t('Reasoning effort')}>
                    <For each={reasoningTiers.filter((tier) => supportedReasoningEffort(props.model, tier))}>{(tier) => {
                      const option = () => supportedReasoningEffort(props.model, tier)
                      return <button class="ai-composer-trigger" type="button" aria-pressed={!!option() && effort() === tier.label ? 'true' : 'false'}
                        disabled={props.working || !option()} title={option()?.description} onClick={() => {
                          const next = option()
                          if (next) props.onChooseEffort(next.reasoningEffort)
                        }}>{tier.label}</button>
                    }}</For>
                  </div>
                  <Show when={reasoningTiers.find((tier) => tier.label === effort())?.costly}>
                    <p class="ai-speed-hint">{t('Thinks longer: slower, and uses more of your quota')}</p>
                  </Show>
                </div>
              </Show>
              <Show when={fastOption()}>{(option) =>
                <div class="ai-reasoning">
                  <div class="ai-reasoning-label">{t('Speed')}</div>
                  <div class="ai-effort-options ai-speed-options" role="group" aria-label={t('Speed')}>
                    <button class="ai-composer-trigger" type="button" aria-pressed={fast() ? 'false' : 'true'}
                      disabled={props.working} onClick={() => props.onChooseFast(false)}>{t('Standard')}</button>
                    <button class="ai-composer-trigger" type="button" aria-pressed={fast() ? 'true' : 'false'}
                      disabled={props.working} title={option().description} onClick={() => props.onChooseFast(true)}>
                      <FastIcon />{option().name}
                    </button>
                  </div>
                  <Show when={option().description}>
                    <p class="ai-speed-hint">{fastHint(option().description!)}</p>
                  </Show>
                </div>
              }</Show>
              <Show when={!props.models.length}>
                <p class="ai-popup-hint">{props.loadingModels ? t('Loading models…') : props.modelError || t('No models available for this account')}</p>
                <Show when={!props.loadingModels}>
                  <button class="ai-popup-option" type="button" onClick={props.onRefreshModels}>{t('Reload models')}</button>
                  {signIn(t('Reauthorize ChatGPT'))}
                </Show>
              </Show>
            </>}
          </Show>
          <Show when={props.accountError}>
            <p class="ai-popup-error" role="status">{props.accountError}</p>
            <button class="ai-popup-option" type="button" disabled={props.loadingAccount} onClick={props.onRefreshAccount}>{t('Check sign-in again')}</button>
          </Show>
        </section>
      </AiComposerMenu>
    </div>
  )
}
