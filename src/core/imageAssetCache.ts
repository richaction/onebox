export type ImageReader = (href: string, document?: string | null) => Promise<Blob | undefined>
export type ImageVersion = (href: string, document?: string | null) => Promise<string>

export type ImageAsset = {
  url: string
  bytes: number
  dimensions?: { width: number; height: number }
}

type Listener = (asset: ImageAsset | undefined) => void
export type WatchImage = (href: string, document: string | null | undefined, listener: Listener) => () => void

type Entry = {
  listeners: Set<Listener>
  document: string | null | undefined
  asset?: ImageAsset
  version?: string
  pending?: Promise<void>
  refreshRequested?: boolean
}

export class ImageAssetCache {
  private entries = new Map<string, Entry>()

  constructor(private read: ImageReader, private version?: ImageVersion, private budget = 64 * 1024 * 1024) {}

  watch(href: string, document: string | null | undefined, listener: Listener) {
    // Relative attachments are resolved against the parent directory. A rename
    // changes the document passed to native reads, but not the attachment URL.
    const folder = document?.slice(0, Math.max(document.lastIndexOf('/'), document.lastIndexOf('\\')) + 1)
    const key = JSON.stringify([folder ?? null, href])
    const entry: Entry = this.entries.get(key) ?? { document, listeners: new Set() }
    if (entry.document !== document) {
      entry.document = document
      if (entry.pending) entry.refreshRequested = true
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    entry.listeners.add(listener)
    listener(entry.asset)
    const refresh = (recheck = false) => {
      if (recheck && entry.pending && this.version) entry.refreshRequested = true
      if (!entry.pending && this.entries.get(key) === entry && (!entry.asset || this.version)) {
        entry.pending = this.refresh(key, entry, href, entry.document).finally(() => {
          entry.pending = undefined
          if (entry.refreshRequested) {
            entry.refreshRequested = false
            if (entry.listeners.size) refresh()
          }
          this.trim()
        })
      }
    }
    refresh()
    return {
      refresh: () => refresh(true),
      release: () => {
        entry.listeners.delete(listener)
        this.trim()
      },
    }
  }

  private async refresh(key: string, entry: Entry, href: string, document: string | null | undefined) {
    let asset: ImageAsset | undefined
    let version: string | undefined
    try {
      version = await this.version?.(href, document).catch(() => undefined)
      if (this.entries.get(key) !== entry || entry.document !== document) return
      if (entry.asset && version !== undefined && entry.version === version) return
      const blob = await this.read(href, document)
      if (blob && this.entries.get(key) === entry && entry.document === document) {
        asset = { url: URL.createObjectURL(blob), bytes: blob.size }
      }
    } catch { /* An unavailable or removed attachment has no preview. */ }
    if (this.entries.get(key) !== entry || entry.document !== document) return
    const previous = entry.asset
    entry.asset = asset
    entry.version = version
    if (previous !== asset) {
      for (const listener of entry.listeners) listener(asset)
      if (previous) URL.revokeObjectURL(previous.url)
    }
  }

  private drop(key: string, entry: Entry) {
    this.entries.delete(key)
    if (entry.asset) URL.revokeObjectURL(entry.asset.url)
  }

  private trim() {
    let bytes = 0
    const size = (entry: Entry) => {
      const asset = entry.asset
      const dims = asset?.dimensions
      return (asset?.bytes ?? 0) + (dims ? dims.width * dims.height * 4 : 0)
    }
    for (const entry of this.entries.values()) bytes += size(entry)
    for (const [key, entry] of this.entries) {
      if (entry.listeners.size || entry.pending) continue
      if (entry.asset && bytes <= this.budget && this.entries.size <= 128) continue
      bytes -= size(entry)
      this.drop(key, entry)
    }
  }

  clear() {
    for (const [key, entry] of this.entries) this.drop(key, entry)
  }
}
