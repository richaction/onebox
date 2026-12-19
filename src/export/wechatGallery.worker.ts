import { t } from '../i18n'
import { pairedGalleryTail } from '../core/imageGallery'

const width = 1440
const gap = 24 // 6 CSS pixels at a 360px reading width.
const maxHeight = Math.floor(8_000_000 / width)
const maxBytes = 12 * 1024 * 1024

async function loadPhoto(src: string, signal: AbortSignal) {
  if (!/^(?:data:image\/|https?:\/\/)/i.test(src)) throw Error(t('Image URL unavailable'))
  const response = await fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer', signal })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) throw Error(t('Could not read image'))
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > maxBytes) { await reader.cancel(); throw Error(t('Image too large')) }
    chunks.push(value)
  }
  const blob = new Blob(chunks, { type: response.headers.get('content-type') ?? '' })
  const buffer = await blob.arrayBuffer()
  const header = new DataView(buffer)
  const tag = (pos: number) => header.getUint32(pos)
  // Inspect the file itself, including remote files served without a MIME type.
  if (tag(0) === 0x89504e47) {
    for (let pos = 8; pos + 12 <= bytes; pos += 12 + tag(pos)) {
      if (tag(pos + 4) === 0x6163544c) throw Error(t('Keep animated image')) // acTL
      if (tag(pos + 4) === 0x49444154) break // IDAT
    }
  } else if (tag(0) === 0x52494646 && tag(8) === 0x57454250) {
    if (tag(12) === 0x56503858 && (header.getUint8(20) & 2)) throw Error(t('Keep animated image'))
  } else if (header.getUint16(0) !== 0xffd8 && header.getUint16(0) !== 0x424d) {
    // GIF, SVG and other potentially animated formats keep their original images.
    throw Error(t('Keep original format'))
  }
  return createImageBitmap(blob)
}

async function compose(sources: string[]) {
  const signal = AbortSignal.timeout(12000)
  const tail = pairedGalleryTail(sources.length)
  const tiles: { tile: OffscreenCanvas; x: number; y: number }[] = []
  let y = 0
  for (let offset = 0; offset < sources.length;) {
    const columns = sources.length - offset <= tail ? 2 : 3
    const tileWidth = (width - gap * (columns - 1)) / columns
    let rowHeight = 0
    for (let col = 0; col < columns; col++) {
      const bitmap = await loadPhoto(sources[offset++], signal)
      try {
        const height = Math.max(1, Math.round(tileWidth * bitmap.height / bitmap.width))
        if (y + height > maxHeight) throw Error(t('Collage too long'))
        const tile = new OffscreenCanvas(tileWidth, height)
        const context = tile.getContext('2d')!
        context.imageSmoothingQuality = 'high'
        context.drawImage(bitmap, 0, 0, tileWidth, height)
        tiles.push({ tile, x: col * (tileWidth + gap), y })
        rowHeight = Math.max(rowHeight, height)
      } finally { bitmap.close() }
    }
    y += rowHeight + gap
  }
  const canvas = new OffscreenCanvas(width, y - gap)
  const context = canvas.getContext('2d')!
  for (const { tile, x, y } of tiles) {
    context.drawImage(tile, x, y)
    tile.width = tile.height = 1
  }
  const png = await canvas.convertToBlob({ type: 'image/png' })
  if (png.size > maxBytes) throw Error(t('Collage too large'))
  return png
}

self.onmessage = async ({ data }: MessageEvent<string[]>) => {
  try { self.postMessage(await compose(data)) }
  catch { self.postMessage(null) }
}
