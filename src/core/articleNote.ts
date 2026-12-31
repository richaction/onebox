// Turns an article into a note of its own: the title, who wrote it and where, and the text as it was published.
import { DOMParser as NodeParser, type Node } from '@tiptap/pm/model'
import { splitParagraphs } from './paragraphs'
import { byline, leadsAway, type Comments, type Post, type Source } from './reader'
import { serializeMarkdown, serializeMarkdownForFile } from './markdown'
import { schema } from './schema'

const { nodes, marks } = schema
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
const paragraph = (text: string) => nodes.paragraph.create(null, schema.text(text))

/** Posts on X have no title. Their first sentence serves as one. */
export function noteTitle(post: Post, author: string) {
  const text = flat(post.title) || flat(post.text.replace(/https?:\/\/\S+/g, '').split('\n').find(line => flat(line)) ?? '').split(/(?<=[。！？!?])|(?<=\.) /u, 1)[0]
  return (text || author).slice(0, 120)
}

/** A name that every file system takes. */
export function noteName(title: string) {
  return flat(title.replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ')).replace(/^\.+/, '').slice(0, 60).replace(/[.\s]+$/, '')
}

/** Leaves only what belongs to the text, with addresses that work outside of the page. */
function tidy(html: string, base: string, title: string) {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  splitParagraphs(body)
  const address = (value: string | null, schemes: RegExp) => {
    try {
      let url = new URL(value ?? '', base)
      // See `direct` in web_page.rs. Articles stored before it came still have the proxy in them.
      const original = url.hostname === 'wechat2rss.xlab.app' && url.pathname.endsWith('-proxy/') && url.searchParams.get('u')
      if (original) url = new URL(original)
      return schemes.test(url.protocol) ? url.href : undefined } catch { return undefined }
  }
  for (const image of body.querySelectorAll('img')) {
    // Pictures that load late keep their address elsewhere.
    const src = address(image.getAttribute('data-src') || image.getAttribute('data-original') || image.getAttribute('src'), /^https:$/)
    const small = ['width', 'height'].some(side => { const size = Number(image.getAttribute(side)); return size > 0 && size < 40 })
    if (!src || small) { image.remove(); continue }
    const alt = flat(image.getAttribute('alt') ?? '')
    for (const { name } of [...image.attributes]) image.removeAttribute(name)
    image.setAttribute('src', src)
    if (alt) image.setAttribute('alt', alt)
  }
  for (const link of body.querySelectorAll('a')) {
    const raw = link.getAttribute('href') ?? ''
    const href = raw.startsWith('#') ? undefined : address(raw, /^(?:https?|mailto):$/)
    // Marks beside a heading that link to the heading itself.
    if (/^[#¶§]?$/.test(flat(link.textContent ?? '')) && !link.querySelector('img')) link.remove()
    else if (href) link.setAttribute('href', href)
    else link.replaceWith(...link.childNodes)
  }
  // The note has its title already.
  for (const heading of body.querySelectorAll('h1, h2')) if (flat(heading.textContent ?? '').toLowerCase() === flat(title).toLowerCase()) heading.remove()
  // Who wrote it and when stands above already.
  for (const line of [...body.querySelectorAll('p')].slice(0, 2)) if (!flat(line.textContent ?? '').replace(byline, '') && !line.querySelector('img')) line.remove()
  for (const line of [...body.querySelectorAll('p')].slice(-2)) if (leadsAway.test(flat(line.textContent ?? ''))) line.remove()
  return body
}

function fromHtml(html: string, base: string, title: string) {
  const content: Node[] = []
  NodeParser.fromSchema(schema).parse(tidy(html, base, title)).forEach(node => {
    let empty = !node.textContent.trim() && node.type !== nodes.horizontalRule
    node.descendants(child => { if (child.type === nodes.image) empty = false })
    if (!empty) content.push(node)
  })
  return content
}

const fromText = (text: string) => text.split(/\n+/).filter(line => line.trim()).map(line => {
  // The reader marks headings this way when it takes the text from a page.
  const heading = /^(#{1,6}) (.+)$/.exec(line)
  return heading ? nodes.heading.create({ level: heading[1].length }, schema.text(heading[2])) : paragraph(line.trim())
})

const paragraphOf = (name: string, likes: number) => nodes.paragraph.create(null, [schema.text(name, [marks.bold.create()]), ...(likes ? [schema.text(` · 👍 ${likes}`)] : [])])

export type ArticlePage = { url: string; html: string }
export function articleNote(post: Post, source: Pick<Source, 'name' | 'handle'> | undefined, date: string, link: string, page?: ArticlePage, answers?: { title: string; comments: Comments }): Node {
  const author = source ? source.name + (source.handle ? ` (@${source.handle})` : '') : new URL(post.url).hostname
  const title = noteTitle(post, author)
  let content = page ? fromHtml(page.html, page.url, title) : []
  // A page that shows less than the feed did is a sign-in page or a notice.
  const size = content.reduce((sum, node) => sum + node.textContent.length, 0)
  if (size < Math.min(200, post.text.length) || size < post.text.length / 2) {
    content = fromText(post.text)
    if (post.data.quote) content.push(nodes.blockquote.create(null, fromText((post.data.quote.handle ? `@${post.data.quote.handle}: ` : '') + post.data.quote.text)))
    for (const { image } of post.data.media ?? []) content.push(nodes.paragraph.create(null, nodes.image.create({ src: image })))
  }
  return nodes.doc.create(null, [
    nodes.heading.create({ level: 1 }, schema.text(title)),
    nodes.blockquote.create(null, nodes.paragraph.create(null, [schema.text(`${author} · ${date} · `), schema.text(link, [marks.link.create({ href: post.url })])])),
    ...content,
    ...(answers?.comments.rows.length ? [nodes.heading.create({ level: 2 }, schema.text(answers.title)), ...answers.comments.rows.flatMap(row => {
      const said = fromHtml(row.html, post.url, '')
      return said.length ? [paragraphOf(row.name, row.likes), nodes.blockquote.create(null, said)] : []
    })] : []),
  ])
}

export function noteMarkdown(doc: Node) {
  try { return serializeMarkdownForFile(doc) } catch { return serializeMarkdown(nodes.doc.create(null, [doc.child(0), doc.child(1), ...fromText(doc.textBetween(doc.child(0).nodeSize + doc.child(1).nodeSize, doc.content.size, '\n'))])) }
}

/** The pictures that are still on the web. */
export function remoteImages(doc: Node) {
  const found = new Set<string>()
  doc.descendants(node => { if (node.type === nodes.image && /^https:/.test(node.attrs.src)) found.add(node.attrs.src) })
  return [...found]
}

export function withImages(node: Node, local: ReadonlyMap<string, string>): Node {
  if (node.type === nodes.image) return local.has(node.attrs.src) ? node.type.create({ ...node.attrs, src: local.get(node.attrs.src) }, null, node.marks) : node
  if (!node.childCount) return node
  const children: Node[] = []
  node.forEach(child => { children.push(withImages(child, local)) })
  return node.type.create(node.attrs, children, node.marks)
}
