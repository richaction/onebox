import type { JSONContent } from '@tiptap/core'
import { schema } from './schema'
import { serializeDocument } from './serializeDocument'
import { isAnimation, resolveSourceVideo, sourceByline, videoLink, videoWatchPage, type SearchItem } from '../io/siteSearch'
import { desktopAttachments } from '../io/tauri'
import { videoParagraph } from './video'
import type { ImageReferences } from './attachmentLinks'
import { t } from '../i18n'
import { invoke } from '../io/invoke'

// Construct document nodes instead of treating scraped content as Markdown or HTML.
export function sourceBlocks(items: SearchItem[]): JSONContent[] {
  return items.flatMap(item => {
    const { name, date } = sourceByline(item)
    return [
      { type: 'heading', attrs: { level: 2 }, content: [
        { type: 'text', text: t('Source · ') },
        { type: 'text', text: name, marks: [{ type: 'link', attrs: { href: item.href } }] },
        ...(date ? [{ type: 'text', text: ' · ' + date }] : []),
      ] },
      ...item.excerpt.split(/\n+/).filter(line => line.trim()).map(text => ({
        type: 'paragraph', content: [{ type: 'text', text }],
      })),
    ]
  })
}

export type SourceDownload = {
  signal: AbortSignal
  progress: (message: string) => void
  unavailable?: () => void
  attached?: Map<string, string[]>
}

export async function downloadSourceBlocks(items: SearchItem[], document: string, job: SourceDownload,
  references: ImageReferences = { hrefs: [], inlineBytes: 0 }) {
  const blocks: JSONContent[] = []
  const pending = items.map(item => ({
    item,
    media: (item.media ?? []).map(media => ({
      media, key: JSON.stringify([item.href, media.kind, media.kind === 'image' ? media.url : media.page ?? media.index]),
    })).filter(({ key }) => !job.attached?.has(key)),
  }))
  const total = pending.reduce((count, row) => count + row.media.length, 0)
  let current = 0
  for (const { item, media: attachments } of pending) {
    blocks.push(...sourceBlocks([item]))
    for (const { media, key } of attachments) {
      job.signal.throwIfAborted()
      const id = crypto.randomUUID()
      const cancel = () => void desktopAttachments.cancelMediaImport(id).catch(() => {})
      job.signal.addEventListener('abort', cancel, { once: true })
      const label = t('Downloading media {0}/{1}', ++current, total)
      job.progress(label)
      const progress = (update: { bytes: number; total?: number | null }) => {
        if (update.total) job.progress(label + ' · ' + Math.floor(100 * update.bytes / update.total) + '%')
      }
      try {
        if (media.kind === 'image') {
          const url = new URL(media.url)
          if (item.site === 'x' && url.pathname.startsWith('/media/')) url.searchParams.set('name', 'orig')
          const images = await desktopAttachments.downloadImages(document, url.href, id, progress, references)
          if (!images.length) throw new Error(t('Could not save'))
          job.attached?.set(key, images.map(image => image.href))
          for (const { href, name } of images) {
            references.hrefs.push(href)
            blocks.push({ type: 'paragraph', content: [{ type: 'image', attrs: { src: href, alt: name } }] })
          }
        } else {
          const page = videoWatchPage(media)
          if (page) {
            if (page !== item.href) blocks.push({ type: 'paragraph', content: [
              { type: 'text', text: media.title || t('View source video'), marks: [{ type: 'link', attrs: { href: page } }] },
            ] })
            throw new Error(t('Video unavailable. View the original.'))
          }
          const link = item.site === 'x' ? videoLink(item, media) : await resolveSourceVideo(item, media)
          job.signal.throwIfAborted()
          if (!link) throw new Error(t('Video unavailable. View the original.'))
          const video = await desktopAttachments.downloadVideo(document, link, id, progress)
          job.attached?.set(key, video.poster ? [video.href, video.poster] : [video.href])
          blocks.push(videoParagraph({ ...video, animated: video.animated || isAnimation(media), name: video.poster ? '' : video.name }))
        }
      } catch (error) {
        job.signal.throwIfAborted()
        if (!job.unavailable) throw error
        // A single unavailable asset should not discard the selection or its source.
        job.unavailable()
      } finally {
        job.signal.removeEventListener('abort', cancel)
      }
      job.signal.throwIfAborted()
    }
  }
  return blocks
}

const noteDate = (now: Date) => [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')

export function prepareSourceNote(keyword: string, root?: string, now = new Date()) {
  return invoke<string>('append_source_note', { root, date: noteDate(now), keyword, content: '' })
}

export async function appendSourceNotes(items: SearchItem[], root?: string, now = new Date(), job?: SourceDownload) {
  const date = noteDate(now)
  const topics = new Map<string, SearchItem[]>()
  for (const item of items) {
    const group = topics.get(item.keyword) ?? []
    group.push(item)
    topics.set(item.keyword, group)
  }
  const paths: string[] = []
  for (const [keyword, group] of topics) {
    const append = (content: string) => invoke<string>('append_source_note', { root, date, keyword, content })
    job?.signal.throwIfAborted()
    const blocks = job && group.some(row => row.media?.length)
      ? await downloadSourceBlocks(group, await append(''), job)
      : sourceBlocks(group)
    const content = await serializeDocument(schema.nodeFromJSON({ type: 'doc', content: blocks }))
    job?.signal.throwIfAborted()
    paths.push(await append(content))
  }
  return paths
}
