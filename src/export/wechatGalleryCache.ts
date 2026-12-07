export type ComposeGallery = (sources: string[], signal?: AbortSignal) => Promise<string | undefined>

// Cache by ordered source contents so edits to the article text reuse the PNG,
// while replacing or reordering any local image invalidates just that group.
export function createGalleryComposer(): ComposeGallery {
  const entries: { sources: string[]; png: string; size: number }[] = []
  const limit = 24 * 1024 * 1024
  let used = 0
  return async (sources, signal) => {
    signal?.throwIfAborted()
    const cacheable = sources.every(src => src.startsWith('data:'))
    const hit = cacheable ? entries.findIndex(entry => entry.sources.length === sources.length &&
      entry.sources.every((src, i) => src === sources[i])) : -1
    if (hit >= 0) {
      const entry = entries.splice(hit, 1)[0]
      entries.push(entry)
      return entry.png
    }
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return
    let worker: Worker | undefined
    let abort: (() => void) | undefined
    try {
      worker = new Worker(new URL('./wechatGallery.worker.ts', import.meta.url), { type: 'module' })
      const blob = await new Promise<Blob | null>((resolve, reject) => {
        abort = () => reject(signal?.reason)
        signal?.addEventListener('abort', abort, { once: true })
        worker!.onmessage = (event: MessageEvent<Blob | null>) => resolve(event.data)
        worker!.onerror = () => resolve(null)
        worker!.postMessage(sources)
      })
      if (!blob) return
      const { dataUrl } = await import('./document')
      const png = await dataUrl(blob)
      signal?.throwIfAborted()
      const size = png.length + sources.reduce((sum, src) => sum + src.length, 0)
      if (cacheable && size <= limit) {
        while (used + size > limit || entries.length >= 8) used -= entries.shift()!.size
        entries.push({ sources, png, size })
        used += size
      }
      return png
    } catch { signal?.throwIfAborted() }
    finally {
      if (abort) signal?.removeEventListener('abort', abort)
      worker?.terminate()
    }
  }
}
