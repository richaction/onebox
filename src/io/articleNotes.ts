import { articleNote, noteFile, noteMarkdown, noteTitle, remoteImages, withImages } from '../core/articleNote'
import type { Post, Source } from '../core/reader'
import { t } from '../i18n'
import { readerSource, readerStore } from './reader'
import { desktopAttachments, desktopDocuments, desktopWorkspace } from './tauri'

const mostImages = 30
const parallel = 3

/** Saves one post as a note of its own, below `root`. No AI is involved. Resolves as soon as the text is safe; the pictures follow. */
export async function saveArticle(post: Post, source: Source | undefined, root: string) {
  const html = await readerStore.html(post.id).catch(() => '')
    || (post.source.startsWith('x:') ? '' : await readerSource.article(post.url).then(page => page.html).catch(() => ''))
  const date = new Date(post.at).toLocaleDateString('sv')
  const doc = articleNote(post, source, date, t('Original'), html ? { url: post.url, html } : undefined)
  const name = t('Saved articles')
  const folder = `${root.replace(/\/$/, '')}/${name}`
  // It is there from the second article on.
  await desktopWorkspace.create(root, root, name, true).catch(() => {})
  const title = noteTitle(post, source?.name ?? '')
  let copy = 1
  while (await desktopDocuments.version(`${folder}/${noteFile(title, copy)}`) !== null) if (++copy > 50) throw new Error('Too many copies')
  const { path } = await desktopWorkspace.create(root, folder, noteFile(title, copy), false)
  const version = await desktopDocuments.write(path, noteMarkdown(doc))
  return { path, pictures: keepImages(path, doc, version).catch(() => {}) }
}

/** Copies the pictures beside the note. One that cannot be copied keeps its address on the web. */
async function keepImages(path: string, doc: ReturnType<typeof articleNote>, version: string) {
  const waiting = remoteImages(doc).slice(0, mostImages)
  const local = new Map<string, string>()
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let url; (url = waiting.shift());) {
      try {
        const [image] = await desktopAttachments.downloadImages(path, url, crypto.randomUUID(), () => {}, { hrefs: [], inlineBytes: 0 })
        if (image) local.set(url, image.href)
      } catch { /* Stays on the web. */ }
    }
  }))
  // If the reader has changed the note meanwhile, theirs is the one that counts.
  if (local.size) await desktopDocuments.write(path, noteMarkdown(withImages(doc, local)), version)
}
