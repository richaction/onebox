import { createSignal } from 'solid-js'

const visibilityKey = 'onebox.showAssets'
const cleanupKey = 'onebox.autoCleanAssets'
const [visible, setVisible] = createSignal(localStorage.getItem(visibilityKey) === 'true')
export const showAssets = visible
export function setShowAssets(show: boolean) {
  localStorage.setItem(visibilityKey, String(show))
  setVisible(show)
}

export const autoCleanAssets = () => localStorage.getItem(cleanupKey) !== 'false'
export const setAutoCleanAssets = (enabled: boolean) => localStorage.setItem(cleanupKey, String(enabled))

// The native scanner persists the weekly deadline across restarts. Poll only
// while idle, including when a laptop wakes up after missing that deadline.
export function scheduleAssetMaintenance(ready: () => boolean, run: () => Promise<void>) {
  const minute = 60_000
  let stopped = false
  let lastActivity = Date.now()
  let timer: ReturnType<typeof setTimeout>
  const schedule = (delay: number) => {
    timer = setTimeout(async () => {
      const check = Date.now() - lastActivity >= minute && autoCleanAssets() && ready()
      if (check) await run().catch(console.warn)
      if (!stopped) schedule(check ? 60 * minute : minute)
    }, delay)
  }
  const activity = () => { lastActivity = Date.now() }
  window.addEventListener('keydown', activity, true)
  window.addEventListener('pointerdown', activity, true)
  schedule(minute)
  return () => {
    stopped = true
    clearTimeout(timer)
    window.removeEventListener('keydown', activity, true)
    window.removeEventListener('pointerdown', activity, true)
  }
}
