import { articleNote, noteFile, noteMarkdown, noteTitle, remoteImages, withImages, type ArticlePage } from '../core/articleNote'
import { thin, type Post, type Source } from '../core/reader'
import { t } from '../i18n'
import { invoke } from './invoke'
import { desktopAttachments, desktopDocuments, desktopWorkspace } from './tauri'

export const articlePage = { read: (url: string, key: string, feed?: string) => invoke<ArticlePage>('reader_page', { url, key, feed }) }
const mostImages = 30
const parallel = 3

/** Saves one post as a note of its own, below `root`. No AI is involved. Resolves as soon as the text is safe; the pictures follow. */
export async function saveArticle(post: Post, source: Source | undefined, root: string) {
  const page = post.source.startsWith('x:') ? undefined : await articlePage.read(post.url, post.key, post.whole || thin(post) ? undefined : post.source).catch(() => undefined)
  const date = new Date(post.at).toLocaleDateString('sv')
  const doc = articleNote(post, source, date, t('Original'), page)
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
