import type { JSONContent } from '@tiptap/core'
import type { Attrs, Node } from '@tiptap/pm/model'
import { serializeMarkdownForFile } from './markdown'
import { schema } from './schema'

const blocks: Node[] = []

self.onmessage = ({ data }: MessageEvent<JSONContent[] | { attrs: Attrs }>) => {
  try {
    if (!Array.isArray(data)) {
      const text = serializeMarkdownForFile(schema.topNodeType.createChecked(data.attrs, blocks))
      blocks.length = 0
      self.postMessage({ text })
      return
    }
    for (const block of data) blocks.push(schema.nodeFromJSON(block))
  } catch (error) {
    blocks.length = 0
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
