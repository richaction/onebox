import { t } from '../i18n'

export async function developmentServerReady() {
  try {
    const response = await fetch('/src/index.tsx', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    return response.ok && !!response.headers.get('content-type')?.includes('javascript')
  } catch { return false }
}

// Vite awaits the reload listeners but ignores their return value. Keep the editor
// usable while offline, and only let navigation proceed after a successful save.
export async function guardDevelopmentReload(save: () => Promise<void>, disconnected: boolean) {
  const notice = document.createElement('div')
  notice.setAttribute('role', 'status')
  notice.style.cssText = 'position:fixed;bottom:36px;left:50%;transform:translateX(-50%);z-index:2147483647;padding:9px 14px;border-radius:9px;background:#292929;color:white;font:13px system-ui;box-shadow:0 2px 12px #0002'
  if (disconnected) {
    notice.textContent = t('Development server disconnected. You can keep editing while Onebox reconnects.')
    document.body.append(notice)
    let delay = 1000
    while (true) {
      await new Promise(resolve => setTimeout(resolve, delay))
      if (await developmentServerReady()) break
      delay = Math.min(5000, delay * 2)
    }
  }
  for (;;) {
    try {
      await save()
      notice.remove()
      return
    } catch (error) {
      console.error('[onebox] Paused development reload', error)
      notice.textContent = t('Reload paused because the document could not be saved. Check the document.')
      const retry = document.createElement('button')
      retry.textContent = t('Retry')
      retry.style.cssText = 'color:white;text-decoration:underline;cursor:pointer;padding:0 6px'
      notice.append(retry)
      document.body.append(notice)
      await new Promise<void>(resolve => { retry.onclick = () => resolve() })
      retry.disabled = true
    }
  }
}
