import { articleNote, noteMarkdown, remoteImages, withImages } from '../core/articleNote'
import type { Post, Source } from '../core/reader'
import { flatQuestion, isQuestion } from '../core/reader'
import { t } from '../i18n'
import { invoke } from './invoke'
import { readerSource, readerStore } from './reader'
import { desktopAttachments, desktopDocuments } from './tauri'

const mostImages = 60
const parallel = 3

export const inbox = {
  /** Where notes of today go, as shown to the reader. */
  folder: (root: string) => `${/(?:^|[\\/])inbox$/i.test(root) ? '' : root.split(/[\\/]/).at(-1) + '/'}Inbox/${today()}`,
  create: (root: string, date: string, name: string, content: string) => invoke<string>('create_inbox_note', { root, date, name, content }),
}
const today = () => new Date().toLocaleDateString('sv')

/** Saves one post as `Inbox/<today>/<name>.md`. No AI is involved. Resolves as soon as the text is safe. `pictures` follows
 *  with how many of them could not be copied. */
export async function saveArticle(post: Post, source: Source | undefined, root: string, name: string) {
  const html = flatQuestion(post) || await readerStore.html(post.id).catch(() => '')
    || (post.source.startsWith('x:') ? '' : await readerSource.article(post.url).then(page => page.html).catch(() => ''))
  const comments = await readerStore.comments(post.id).catch(() => null)
  const doc = articleNote(post, source, new Date(post.at).toLocaleDateString('sv'), t('Original'), html ? { url: post.url, html } : undefined,
    comments ? { title: isQuestion(post.url) ? t('Top answers') : t('Comments'), comments } : undefined)
  const path = await inbox.create(root, today(), name, noteMarkdown(doc))
  return { path, pictures: keepImages(path, doc) }
}

/** Copies the pictures into `assets` beside the note. One that cannot be copied keeps its address on the web. */
async function keepImages(path: string, doc: ReturnType<typeof articleNote>) {
  const all = remoteImages(doc)
  const waiting = all.slice(0, mostImages)
  const version = await desktopDocuments.version(path)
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
  if (local.size && version) await desktopDocuments.write(path, noteMarkdown(withImages(doc, local)), version)
  return all.length - local.size
}
