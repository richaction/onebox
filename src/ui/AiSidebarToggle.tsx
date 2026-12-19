import { t } from '../i18n'
export default function AiSidebarToggle(props: {
  open: boolean
  onOpen: () => void
  onClose: () => void
  ref?: (button: HTMLButtonElement) => void
}) {
  return <div class="file-preview-actions ai-toggle-slot">
    <button type="button" class="ai-toggle" ref={props.ref} data-activate-on-release aria-expanded={props.open ? 'true' : 'false'}
      aria-label={t('AI sidebar')} title={props.open ? t('Collapse AI sidebar') : t('Open AI sidebar')} aria-controls="onebox-ai-sidebar"
      onClick={() => (props.open ? props.onClose : props.onOpen)()}
      onKeyDown={(event) => {
        if (!props.open || event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
        event.preventDefault()
        props.onClose()
      }}>
      <span class="ai-toggle-spark" aria-hidden="true">✨</span>AI
    </button>
  </div>
}
