import type { Node, ResolvedPos } from '@tiptap/pm/model'
import { NodeSelection, Plugin, Selection, TextSelection, type SelectionBookmark } from '@tiptap/pm/state'
import type { Mappable } from '@tiptap/pm/transform'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { ListRowsSelection } from './listSelection'
import { selectionType } from './selectionType'

const isGroup = (node: Node) => node.type.name === 'viewportGroup'

function documentBlock($pos: ResolvedPos) {
  const depth = $pos.depth > 0 && isGroup($pos.node(1)) ? 1 : 0
  return $pos.doc.resolve($pos.posAtIndex($pos.index(depth), depth))
}

function isDocumentBlockStart($pos: ResolvedPos) {
  return ($pos.depth === 0 || ($pos.depth === 1 && isGroup($pos.parent))) &&
    $pos.nodeAfter && !isGroup($pos.nodeAfter) && NodeSelection.isSelectable($pos.nodeAfter)
}

export type BlockRangeSelection = typeof BlockRangeSelection.prototype
export const BlockRangeSelection = selectionType('oneboxBlockRange', class BlockRangeSelection extends Selection {
  visible = false

  private constructor(readonly first: ResolvedPos, readonly last: ResolvedPos) {
    super(first, last.doc.resolve(last.pos + last.nodeAfter!.nodeSize))
  }

  static between(first: ResolvedPos, last: ResolvedPos): Selection | undefined {
    if (first.pos > last.pos) return this.between(last, first)
    if (!isDocumentBlockStart(first) || !isDocumentBlockStart(last)) return
    return first.pos === last.pos ? new NodeSelection(first) : new BlockRangeSelection(first, last)
  }

  map(doc: Node, mapping: Mappable) {
    return this.getBookmark().map(mapping).resolve(doc)
  }

  eq(other: Selection) {
    return other instanceof BlockRangeSelection && this.from === other.from && this.to === other.to
  }

  getBookmark() { return new BlockRangeBookmark(this.first.pos, this.last.pos) }

  toJSON() { return { type: 'oneboxBlockRange', first: this.first.pos, last: this.last.pos } }

  static fromJSON(doc: Node, json: { first: number; last: number }) {
    return new BlockRangeBookmark(json.first, json.last).resolve(doc)
  }
})

class BlockRangeBookmark implements SelectionBookmark {
  constructor(readonly first: number, readonly last: number) {}

  map(mapping: Mappable) {
    return new BlockRangeBookmark(mapping.map(this.first, 1), mapping.map(this.last, 1))
  }

  resolve(doc: Node): Selection {
    const first = doc.resolve(this.first)
    return BlockRangeSelection.between(first, doc.resolve(this.last)) ?? Selection.near(first)
  }
}

export function extendBlockSelection(anchor: NodeSelection, target: NodeSelection) {
  if (anchor.from === target.from) return anchor
  return ListRowsSelection.between(anchor.$from, target.$from)
    ?? BlockRangeSelection.between(documentBlock(anchor.$from), documentBlock(target.$from))
}

export function isBlockSelection(selection: Selection) {
  return selection instanceof BlockRangeSelection || selection instanceof ListRowsSelection ||
    (selection instanceof NodeSelection && selection.node.isBlock)
}

// A native selection can span image paragraphs (including their margins) or
// part of an inline gallery. Decorate the individual image nodes in either case.
function imageRangeDecorations(selection: Selection) {
  if (selection.empty || !(selection instanceof BlockRangeSelection || selection instanceof TextSelection ||
    selection instanceof NodeSelection && selection.node.type.name === 'paragraph')) return
  const { from, to } = selection
  const images: Decoration[] = []
  let onlyImages = true
  selection.$from.doc.nodesBetween(from, to, (node, pos) => {
    if (!onlyImages) return false
    if (isGroup(node) || node.type.name === 'paragraph') return true
    if (node.type.name === 'image') {
      images.push(Decoration.node(pos, pos + node.nodeSize, { 'data-image-range-selected': '' }))
    } else if (node.type.name !== 'hardBreak' &&
      !(node.isText && !node.text!.slice(Math.max(0, from - pos), to - pos).trim())) {
      onlyImages = false
    }
    return false
  })
  // One image counts too: otherwise WebKit tints a lone image with the native selection colour.
  if (onlyImages && images.length) return DecorationSet.create(selection.$from.doc, images)
}

export function imageRangeSelectionPlugin() {
  let cache: { selection: Selection; decorations?: DecorationSet } | undefined
  function selectedImages(selection: Selection) {
    if (cache?.selection !== selection) cache = { selection, decorations: imageRangeDecorations(selection) }
    return cache.decorations
  }
  return new Plugin({
    props: {
      attributes({ selection }): Record<string, string> {
        return selectedImages(selection) ? { 'data-image-range': '' } : {}
      },
      decorations({ selection }) { return selectedImages(selection) },
    },
  })
}

export function blockRangeSelectionPlugin() {
  let cache: { selection: BlockRangeSelection; decorations: DecorationSet } | undefined
  return new Plugin({
    props: {
      attributes(state): Record<string, string> {
        return isBlockSelection(state.selection) ? { 'data-block-selection': '' } : {}
      },
      decorations({ doc, selection }) {
        if (!(selection instanceof BlockRangeSelection)) return null
        if (cache?.selection === selection) return cache.decorations
        const blocks: Decoration[] = []
        doc.nodesBetween(selection.from, selection.to, (node, pos) => {
          if (isGroup(node)) return true
          const edge = pos === selection.first.pos ? 'start' : pos === selection.last.pos ? 'end' : 'middle'
          blocks.push(Decoration.node(pos, pos + node.nodeSize, { 'data-block-range-selected': edge }))
          return false
        })
        const decorations = DecorationSet.create(doc, blocks)
        cache = { selection, decorations }
        return decorations
      },
    },
  })
}
