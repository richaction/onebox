import type { MediaResource } from '../core/attachmentLinks'
import { locale, t } from '../i18n'
import type { MediaDetails } from '../io/tauri'
import { createDialog, dialogButton } from './dialogKit'
import './mediaDetails.css'

const codecs: Record<string, string> = { h264: 'H.264', hevc: 'H.265 (HEVC)', av1: 'AV1', vp8: 'VP8', vp9: 'VP9', mpeg4: 'MPEG-4', prores: 'ProRes',
  aac: 'AAC', mp3: 'MP3', opus: 'Opus', vorbis: 'Vorbis', alac: 'ALAC', flac: 'FLAC' }
const codec = (name: string) => codecs[name] ?? name.toUpperCase()

/** 0:07, 12:34 or 1:02:03. */
export function clock(seconds: number) {
  const total = Math.max(1, Math.round(seconds))
  const two = (n: number) => String(n).padStart(2, '0')
  const minutes = Math.floor(total / 60)
  return (minutes < 60 ? String(minutes) : Math.floor(minutes / 60) + ':' + two(minutes % 60)) + ':' + two(total % 60)
}

/** Counted like Finder, in thousands. */
export function fileSize(bytes: number) {
  const unit = bytes < 1e3 ? 0 : bytes < 1e6 ? 1 : bytes < 1e9 ? 2 : 3
  return `${Number((bytes / 1000 ** unit).toFixed(unit === 3 ? 2 : 1)).toLocaleString(locale)} ${['B', 'KB', 'MB', 'GB'][unit]}`
}

const sides = (width?: number | null, height?: number | null) => width && height ? `${width} × ${height}` : undefined

export function detailRows({ kind }: MediaResource, file: MediaDetails): [string, string | undefined][] {
  const type = /\.([^.]+)$/u.exec(file.name)?.[1].toUpperCase() ?? ''
  const video = kind === 'video'
  return [
    [t('Name'), file.name],
    [t('Type'), t(video ? '{0} video' : '{0} image', type)],
    [t('File size'), fileSize(file.bytes)],
    [t('Resolution'), sides(file.width, file.height)],
    [t('Length'), file.duration ? clock(file.duration) : undefined],
    [t('Frame rate'), file.fps ? t('{0} fps', file.fps) : undefined],
    [t('Encoding'), [file.video, file.audio].filter(name => !!name).map(name => codec(name!)).join(' · ') + (video && file.video && !file.audio ? ' · ' + t('no sound') : '')],
    // Of the whole file, sound included.
    [t('Bit rate'), file.duration ? `${(file.bytes * 8 / file.duration / 1e6).toFixed(1)} Mbps` : undefined],
    [t('Created'), file.created ? new Date(file.created).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : undefined],
    [t('Location'), file.path],
  ]
}

/** An image shown from the web has no file here. Its size in pixels is all there is to tell. */
function remoteRows(href: string) {
  return new Promise<[string, string | undefined][]>(resolve => {
    const image = new Image()
    const done = () => resolve([[t('Type'), t('Online image, not saved here')], [t('Resolution'), sides(image.naturalWidth, image.naturalHeight)], [t('Address'), href]])
    image.onload = image.onerror = done
    image.src = href
  })
}

export function showMediaDetails(media: MediaResource, read: () => Promise<MediaDetails>, reveal: (path: string) => Promise<unknown>) {
  const { dialog, body, footer } = createDialog({ className: 'media-details', title: t('Properties'), onClose: () => dialog.close() })
  const status = document.createElement('p')
  status.className = 'ob-field-hint'
  status.setAttribute('role', 'status')
  status.textContent = t('Reading…')
  body.append(status)
  footer.append(dialogButton(t('Close'), () => dialog.close()))
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
  const show = (rows: [string, string | undefined][]) => {
    const list = document.createElement('dl')
    for (const [name, value] of rows) {
      if (!value) continue
      const term = document.createElement('dt')
      term.textContent = name
      const text = document.createElement('dd')
      text.textContent = value
      list.append(term, text)
    }
    status.replaceWith(list)
  }
  if (/^https?:/iu.test(media.href)) return void remoteRows(media.href).then(show)
  void read().then(file => {
    show(detailRows(media, file))
    footer.prepend(dialogButton(t('Reveal in Finder'), () => {
      void reveal(file.path).then(() => dialog.close(), () => {
        if (!status.isConnected) body.append(status)
        status.textContent = t('Cannot reveal file')
      })
    }))
  }, () => { status.textContent = t('The file is missing or cannot be read.') })
}
