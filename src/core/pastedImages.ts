import { t } from '../i18n'
import { Fragment, Slice, type Node } from '@tiptap/pm/model'
import { isRelativeResource } from './attachmentLinks'

export function clipboardFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files)
  if (!files.length) {
    for (const item of data.items ?? []) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) files.push(file)
    }
  }
  return files
}

export function pastedImageSources(slice: Slice) {
  const sources = new Map<string, string>()
  slice.content.descendants(node => {
    if (node.type.name !== 'image') return
    const src = node.attrs.src as string
    if (src.startsWith('data:image/') || isRelativeResource(src)) sources.set(src, node.attrs.alt || t('Image'))
  })
  return sources
}

export function replacePastedImageSources(slice: Slice, hrefs: Map<string, string>) {
  function replace(content: Fragment): Fragment {
    const children: Node[] = []
    content.forEach(node => {
      const src = node.type.name === 'image' && hrefs.get(node.attrs.src)
      children.push(src ? node.type.create({ ...node.attrs, src }, null, node.marks) :
        node.isLeaf ? node : node.copy(replace(node.content)))
    })
    return Fragment.fromArray(children)
  }
  return new Slice(replace(slice.content), slice.openStart, slice.openEnd)
}
