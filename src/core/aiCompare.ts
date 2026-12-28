import { diffArrays } from 'diff'
import { Fragment, type Node as DocumentNode, type Slice } from '@tiptap/pm/model'

/** What to draw over the new text. Positions count from the start of the compared passage. */
export type CompareMark =
  | { kind: 'text' | 'block'; from: number; to: number }
  | { kind: 'removed'; at: number; nodes: DocumentNode[]; block: boolean }
export type Comparison = { marks: CompareMark[]; places: number[]; added: number; removed: number }

type Token = { node: DocumentNode; text: string; size: number }
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const words = (text: string) => Array.from(segmenter.segment(text), part => part.segment)
const letters = (text: string) => Array.from(text.replace(/\s/gu, '')).length
const minor = /^[\s\p{P}]*$/u

function tokens(content: Fragment): Token[] {
  const found: Token[] = []
  content.forEach(node => {
    if (!node.isText) found.push({ node, text: '', size: node.nodeSize })
    else for (const text of words(node.text!)) found.push({ node: node.type.schema.text(text, node.marks), text, size: text.length })
  })
  return found
}

/** How much of two texts is the same, from 0 to 1. */
function likeness(before: string, after: string) {
  if (before === after) return 1
  const known = new Map<string, number>()
  let total = 0
  for (const word of words(before)) if (!minor.test(word)) { known.set(word, (known.get(word) ?? 0) + word.length); total += word.length }
  let same = 0
  for (const word of words(after)) if (!minor.test(word)) {
    total += word.length
    const left = known.get(word) ?? 0
    if (left > 0) { same += word.length; known.set(word, left - word.length) }
  }
  return total ? 2 * same / total : 0
}

const alike = (before: DocumentNode, after: DocumentNode) => before.type === after.type && !after.isLeaf && !after.type.spec.code &&
  likeness(before.textContent, after.textContent) >= 0.35

/** Compares a passage word by word where it was reworded, and block by block where it was not. */
export function comparePassage(before: Slice, after: Slice, inline: boolean): Comparison {
  const marks: CompareMark[] = []

  function compareText(old: Fragment, now: Fragment, start: number) {
    const from = tokens(old)
    const to = tokens(now)
    const parts = diffArrays(from, to, { comparator: (a, b) => a.node.eq(b.node), timeout: 40 })
      ?? [{ value: from, removed: true, added: false }, { value: to, added: true, removed: false }]
    // A comma or a space between two changes is not worth an interruption.
    const runs: { old: Token[]; now: Token[]; same: boolean }[] = []
    parts.forEach((part, index) => {
      const same = !part.added && !part.removed
      const bridge = same && index > 0 && index < parts.length - 1 && part.value.every(token => token.node.isText && minor.test(token.text))
      const last = runs.at(-1)
      const run = last && (bridge || (!same && !last.same)) ? last : { old: [], now: [], same: same && !bridge }
      if (run !== last) runs.push(run)
      if (!part.added) run.old.push(...part.value)
      if (!part.removed) run.now.push(...part.value)
    })
    let at = start
    for (const run of runs) {
      const size = run.now.reduce((sum, token) => sum + token.size, 0)
      if (!run.same) {
        // The same words in another format do not need to be there twice.
        const reworded = run.old.some(token => !token.text) || run.old.map(token => token.text).join('') !== run.now.map(token => token.text).join('')
        if (reworded && run.old.length) marks.push({ kind: 'removed', at, nodes: run.old.map(token => token.node), block: false })
        if (size) marks.push({ kind: 'text', from: at, to: at + size })
      }
      at += size
    }
  }

  function compareNode(old: DocumentNode, now: DocumentNode, at: number) {
    const count = marks.length
    if (now.isTextblock) compareText(old.content, now.content, at + 1)
    else compareBlocks(children(old), children(now), at + 1)
    // Only its kind changed, such as the level of a heading.
    if (marks.length === count) marks.push({ kind: 'block', from: at, to: at + now.nodeSize })
  }

  const remove = (nodes: DocumentNode[], at: number) => {
    for (const node of nodes) if (node.isLeaf || node.textContent.trim() || holdsLeaf(node)) marks.push({ kind: 'removed', at, nodes: [node], block: true })
  }

  /** Whole blocks get a surface of their own. In a list that is still there, marking the text is enough. */
  function add(node: DocumentNode, at: number) {
    const texts: CompareMark[] = []
    let plain = node.type.name === 'listItem'
    if (plain) node.descendants((child, offset) => {
      if (child.isTextblock) {
        if (child.type.spec.code) plain = false
        else if (child.content.size) texts.push({ kind: 'text', from: at + offset + 2, to: at + offset + 2 + child.content.size })
        return false
      }
      if (child.isLeaf) plain = false
      return true
    })
    if (plain && texts.length) marks.push(...texts)
    else marks.push({ kind: 'block', from: at, to: at + node.nodeSize })
  }

  function replaceBlocks(old: DocumentNode[], now: DocumentNode[], at: number) {
    // Pair each new block with the old one it was made from.
    const partner: (number | undefined)[] = []
    let next = 0
    if (old.length * now.length <= 4000) {
      for (const [index, node] of now.entries()) {
        const found = old.findIndex((other, position) => position >= next && alike(other, node))
        if (found < 0) continue
        partner[index] = found
        next = found + 1
      }
    }
    let shown = 0
    for (const [index, node] of now.entries()) {
      const own = partner[index]
      const until = own ?? partner.slice(index).find(position => position !== undefined) ?? old.length
      remove(old.slice(shown, until), at)
      shown = Math.max(shown, until)
      if (own !== undefined) {
        compareNode(old[own], node, at)
        shown = own + 1
      } else add(node, at)
      at += node.nodeSize
    }
    remove(old.slice(shown), at)
  }

  function compareBlocks(old: DocumentNode[], now: DocumentNode[], start: number) {
    const parts = diffArrays(old, now, { comparator: (a, b) => a.eq(b), timeout: 40 })
    if (!parts) { replaceBlocks(old, now, start); return }
    let at = start
    let gone: DocumentNode[] = []
    let come: DocumentNode[] = []
    const flush = () => {
      replaceBlocks(gone, come, at)
      at += come.reduce((sum, node) => sum + node.nodeSize, 0)
      gone = []
      come = []
    }
    for (const part of parts) {
      if (part.removed) gone.push(...part.value)
      else if (part.added) come.push(...part.value)
      else {
        flush()
        at += part.value.reduce((sum, node) => sum + node.nodeSize, 0)
      }
    }
    flush()
  }

  if (inline) compareText(before.content, after.content, 0)
  else compareBlocks(nodesOf(before.content), nodesOf(after.content), -after.openStart)

  const places: number[] = []
  let end = -Infinity
  let added = 0
  let removed = 0
  for (const mark of marks) {
    const from = mark.kind === 'removed' ? mark.at : mark.from
    // Changes right beside each other are one place to look at.
    if (from > end) places.push(from)
    end = Math.max(end, mark.kind === 'removed' ? mark.at : mark.to)
    if (mark.kind === 'removed') removed += mark.nodes.reduce((sum, node) => sum + letters(node.textContent), 0)
    else added += letters(textIn(after, inline, mark.from, mark.to))
  }
  return { marks, places, added, removed }
}

function nodesOf(content: Fragment) {
  const nodes: DocumentNode[] = []
  content.forEach(node => nodes.push(node))
  return nodes
}
const children = (node: DocumentNode) => nodesOf(node.content)

function holdsLeaf(node: DocumentNode) {
  let found = false
  node.descendants(child => { found ||= child.isLeaf && !child.isText && child.type.name !== 'hardBreak' })
  return found
}

function textIn(slice: Slice, inline: boolean, from: number, to: number) {
  const shift = inline ? 0 : slice.openStart
  return slice.content.textBetween(from + shift, Math.min(slice.content.size, to + shift), ' ')
}
