import { t } from '../i18n'
import type { Node as DocNode } from '@tiptap/pm/model'
import {
  AlignmentType, Document, ExternalHyperlink, FootnoteReferenceRun, HeadingLevel, ImageRun, LevelFormat,
  Packer, Paragraph, TableBorders, Tab, TabStopType, Table, TableCell, TableRow, TextRun, WidthType,
  type IParagraphOptions, type INumberingOptions, type ParagraphChild,
} from 'docx'
import { listMarkerCharacters } from '../core/listLayout'
import { exportFont } from './fonts'
import { richLanguage } from '../core/richBlock'
import type { ExportDocument } from './document'

const font = { ascii: 'Noto Sans SC', hAnsi: 'Noto Sans SC', eastAsia: 'Noto Sans SC' }
const headingLevels = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6]
const children = (n: DocNode) => Array.from({ length: n.childCount }, (_, i) => n.child(i))

const mono = { ...font, ascii: 'Liberation Mono', hAnsi: 'Liberation Mono' }
const codeFont = { ...font, ascii: 'Courier New', hAnsi: 'Courier New' }
const gridLine = { style: 'single', color: 'E4E3E1', size: 4 } as const

function taskImage(checked: boolean) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const ctx = canvas.getContext('2d')!
  ctx.lineWidth = 5
  ctx.strokeStyle = checked ? '#2383e2' : '#93928e'
  ctx.fillStyle = checked ? '#2383e2' : '#ffffff'
  ctx.beginPath()
  ctx.roundRect(3, 3, 58, 58, 9)
  ctx.fill()
  ctx.stroke()
  if (checked) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 6
    ctx.beginPath()
    ctx.moveTo(14, 32)
    ctx.lineTo(27, 44)
    ctx.lineTo(50, 19)
    ctx.stroke()
  }
  return canvas.toDataURL('image/png')
}

async function wordImage(img: HTMLImageElement, maxWidth: number) {
  const bitmap = new Image()
  bitmap.src = img.src
  await bitmap.decode()
  const width = img.style.width ? maxWidth * parseFloat(img.style.width) / 100 : Math.min(bitmap.naturalWidth, maxWidth)
  const scale = Math.min(width / bitmap.naturalWidth, 860 / bitmap.naturalHeight)
  const transformation = { width: Math.max(1, Math.round(bitmap.naturalWidth * scale)), height: Math.max(1, Math.round(bitmap.naturalHeight * scale)) }
  const altText = { title: img.alt, description: img.alt, name: img.alt || t('Image') }
  const svg = img.src.startsWith('data:image/svg+xml')
  if (!svg && /^data:image\/(png|jpeg|gif|bmp);/i.test(img.src)) {
    const type = img.src.match(/^data:image\/(\w+)/)![1].replace('jpeg', 'jpg') as 'png' | 'jpg' | 'gif' | 'bmp'
    return new ImageRun({ type, data: img.src, transformation, altText })
  }
  const canvas = document.createElement('canvas')
  canvas.width = transformation.width * 2
  canvas.height = transformation.height * 2
  const context = canvas.getContext('2d')
  if (!context) throw new Error(t('Could not generate Word image'))
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  // Office renderers differ on SVG styles and embedded fonts. Use the decoded
  // artwork at twice its display resolution for consistent Word output.
  return new ImageRun({ type: 'png', data: canvas.toDataURL('image/png'), transformation, altText })
}

export async function exportWord(doc: DocNode, { body, title }: ExportDocument) {
  const images = [...body.querySelectorAll('img')]
  const formulas = [...body.querySelectorAll('[data-math]')]
  const mathConverter = formulas.length ? await import('docx/html') : undefined
  const css = getComputedStyle(document.documentElement)
  const ratio = (name: string) => Number(css.getPropertyValue('--md-' + name))
  const contentWidth = parseFloat(css.getPropertyValue('--md-content-width'))
  const pageWidth = 11906 // A4 in twips
  const pageInset = Math.round((pageWidth - contentWidth * 15) / 2)
  const bodyTwips = 240
  const paragraphSpace = Math.round(bodyTwips * ratio('paragraph-inset') * 2)
  const bodyLine = Math.round(bodyTwips * ratio('body-leading'))
  const headingSpace = Math.round(bodyTwips * (ratio('heading-inset') + ratio('paragraph-inset')))
  const figureSpace = Math.round(bodyTwips * ratio('figure-inset'))
  const gutter = Math.round(bodyTwips * (listMarkerCharacters(doc) * ratio('marker-advance') + ratio('marker-gap')))
  const codeParagraphs = new WeakMap<Table, Paragraph>()
  const codeTableSpace = Math.round(bodyTwips * (ratio('code-end') + ratio('table-inset')))
  const codeBlocks = [...body.querySelectorAll('pre > code')]
  const checkboxes = new Map<boolean, string>()
  let picture = 0, formula = 0, codeIndex = 0
  const noteIds = new Map<string, number>()
  const notes: Record<number, { children: Paragraph[] }> = {}
  const lists: Array<INumberingOptions['config'][number]> = []
  doc.descendants(n => {
    if (n.type.name === 'footnoteDefinition') noteIds.set(n.attrs.label, noteIds.size + 1)
  })
  async function inline(n: DocNode, width: number, completed = false): Promise<ParagraphChild[]> {
    let runs: ParagraphChild[]
    if (n.type.name === 'image') runs = [await wordImage(images[picture++], width)]
    else if (n.type.name === 'math') {
      const math = formulas[formula++]?.querySelector('math')
      runs = math && mathConverter ? [...mathConverter.htmlToRuns(math.outerHTML)] : [new TextRun(String(n.attrs.latex))]
    }
    else if (n.type.name === 'footnoteReference' && noteIds.has(n.attrs.label)) runs = [new FootnoteReferenceRun(noteIds.get(n.attrs.label)!)]
    else if (n.type.name === 'hardBreak') runs = [new TextRun({ break: 1 })]
    else {
      const marks = n.marks.map(mark => mark.type.name)
      const code = marks.includes('code')
      runs = [new TextRun({ text: n.text ?? '[' + n.attrs.label + ']', bold: marks.includes('bold') || undefined, italics: marks.includes('italic'),
        strike: completed || marks.includes('strike'), underline: marks.includes('underline') || marks.includes('link') ? {} : undefined,
        shading: code || marks.includes('highlight') ? { fill: code ? 'EDECEB' : 'FFF0AE' } : undefined,
        size: code ? 20 : undefined,
        font: code ? mono : undefined,
        color: completed ? '777671' : code ? 'EB5757' : undefined })]
    }
    const href = n.marks.find(m => m.type.name === 'link')?.attrs.href
    return href && !/^\s*(?:javascript|data|vbscript):/i.test(href)
      ? [new ExternalHyperlink({ link: href, children: runs })] : runs
  }
  type Block = Paragraph | Table
  async function block(n: DocNode, width = contentWidth, para: IParagraphOptions = {}, level = 0, listOffset = 0): Promise<Block[]> {
    const type = n.type.name
    if (type === 'table') {
      const rows: TableRow[] = []
      // Prefer space for prose over short IDs or status columns.
      const tableRows = children(n)
      const weights = children(tableRows[0]).map((_, i) => {
        let weight = 4
        for (const row of tableRows) {
          const text = row.maybeChild(i)?.textContent ?? ''
          let units = 0
          for (const char of text) units += char.codePointAt(0)! > 255 ? 2 : 1
          weight = Math.max(weight, Math.min(54, units + 2))
        }
        return weight
      })
      const total = weights.reduce((sum, weight) => sum + weight, 0)
      const columnWidths = weights.map(weight => Math.round(width * 15 * weight / total))
      for (const [rowIndex, row] of tableRows.entries()) {
        const cells: TableCell[] = []
        const header = row.firstChild?.type.name === 'tableHeader'
        for (const [index, cell] of children(row).entries()) {
          cells.push(new TableCell({ width: { size: columnWidths[index], type: WidthType.DXA }, shading: { fill: header ? 'F7F6F3' : rowIndex % 2 === 0 ? 'FAF9F6' : 'FFFFFF' },
            children: await blocks(cell, columnWidths[index] / 15, { style: header ? 'MDTableHeader' : 'MDTableCell', alignment: cell.attrs.align || undefined, spacing: { before: 0, after: 0 } }) }))
        }
        rows.push(new TableRow({ children: cells, tableHeader: header }))
      }
      return [new Table({ rows, columnWidths, alignment: AlignmentType.CENTER, width: { size: 100, type: WidthType.PERCENTAGE },
        borders: { top: gridLine, bottom: gridLine, left: gridLine, right: gridLine, insideHorizontal: gridLine, insideVertical: gridLine },
        margins: { top: 55, bottom: 55, left: 95, right: 95 } })]
    }
    if (type === 'orderedList' || type === 'bulletList') {
      const nesting = Math.min(level, 8)
      const reference = 'list-' + lists.length
      const numbered = type === 'orderedList'
      const start = Number(n.attrs.start ?? 1)
      const left = listOffset + gutter
      lists.push({ reference, levels: Array.from({ length: nesting + 1 }, (_, i) => ({ level: i,
        format: numbered ? (nesting ? LevelFormat.LOWER_LETTER : LevelFormat.DECIMAL) : LevelFormat.BULLET, text: numbered ? '%' + (i + 1) + '.' : i === 0 ? '•' : '◦',
        start: numbered ? start : 1, alignment: AlignmentType.LEFT,
        style: { run: { font: mono, size: numbered ? 22 : 18 }, paragraph: { leftTabStop: left, indent: { left, hanging: gutter } } } })) })
      const result: Block[] = []
      for (const item of children(n)) {
        for (const [index, child] of children(item).entries()) {
          const checked = item.attrs.checked
          const first = index === 0 && child.type.name === 'paragraph'
          if (first && checked != null) {
            const runs = (await Promise.all(children(child).map(node => inline(node, width, checked)))).flat()
            if (!checkboxes.has(checked)) checkboxes.set(checked, taskImage(checked))
            const icon = new ImageRun({ type: 'png', data: checkboxes.get(checked)!, transformation: { width: 15, height: 15 },
              altText: { name: t('Task status'), title: t('Task status'), description: checked ? t('Completed') : t('To do') } })
            result.push(new Paragraph({ indent: { left, hanging: gutter }, spacing: { after: 38, line: bodyLine, lineRule: 'exact' },
              tabStops: [{ type: TabStopType.LEFT, position: left }],
              children: [icon, new TextRun({ children: [new Tab()] }), ...runs] }))
          } else result.push(...await block(child, width, first ? { numbering: { reference, level: nesting }, spacing: { after: 38, line: bodyLine, lineRule: 'exact' } } : { indent: { left } }, level + 1, left))
        }
      }
      return result
    }
    if (type === 'footnoteDefinition') {
      const content = await blocks(n, width)
      notes[noteIds.get(n.attrs.label)!] = { children: content.flatMap(block => block instanceof Paragraph ? [block] : codeParagraphs.get(block) ?? []) }
      return []
    }
    if (type === 'codeBlock') {
      if (richLanguage(String(n.attrs.language ?? ''))) return [new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: figureSpace, after: figureSpace, line: 240, lineRule: 'auto' }, children: [await wordImage(images[picture++], width)] })]
      const code = codeBlocks[codeIndex++]
      const runs: TextRun[] = []
      for (const part of code.childNodes) {
        const color = part instanceof HTMLElement ? part.dataset.ink : undefined
        for (const [i, line] of (part.textContent ?? '').split('\n').entries()) {
          runs.push(new TextRun({ text: line, break: i ? 1 : undefined, font: codeFont, size: 21, color, noProof: true }))
        }
      }
      // Shading the cell keeps the background flush with the document edges.
      // The row can split across pages, including within a long code paragraph.
      const horizontal = Math.round(bodyTwips * ratio('code-padding')) + 15 // includes the 1 px frame
      const vertical = Math.round(bodyTwips * ratio('code-block-inset')) + 15
      const paragraph = new Paragraph({ children: runs, keepLines: false, widowControl: false,
        spacing: { before: 0, after: 0, line: 336, lineRule: 'exact' } })
      const cell = new TableCell({ shading: { fill: 'F7F6F3' },
        margins: { left: horizontal, right: horizontal, top: vertical, bottom: vertical },
        children: [paragraph] })
      const table = new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, columnWidths: [Math.round(width * 15)],
        alignment: AlignmentType.CENTER, borders: TableBorders.NONE, rows: [new TableRow({ children: [cell] })] })
      codeParagraphs.set(table, paragraph)
      return [table]
    }
    if (type === 'horizontalRule') return [new Paragraph({ border: { bottom: gridLine }, spacing: { before: 70, after: 70, line: 20, lineRule: 'exact' } })]
    if (type === 'blockquote') {
      const note = n.attrs.variant === 'note'
      const cell = new TableCell({ shading: { fill: note ? 'F7F6F3' : 'F8F8F5' },
        margins: { left: 240, right: 204, top: 156, bottom: 156 },
        children: await blocks(n, width - 30, { spacing: { before: 0, after: 0 } }) })
      return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [new TableRow({ children: [cell] })],
        borders: { ...TableBorders.NONE, left: { style: 'single', size: 18, color: note ? '2383E2' : '787D70' } } })]
    }
    if (!n.isTextblock) return blocks(n, width, para, level)
    const runs: ParagraphChild[] = []
    for (const child of children(n)) runs.push(...await inline(child, width))
    return [new Paragraph({ ...para, widowControl: true, heading: type === 'heading' ? headingLevels[n.attrs.level - 1] : undefined,
      ...(children(n).some(child => ['image','math'].includes(child.type.name)) ? { spacing: { after: paragraphSpace, line: 240, lineRule: 'auto' as const } } : {}),
      ...(n.childCount === 1 && n.firstChild?.type.name === 'image' ? { alignment: AlignmentType.CENTER, spacing: { before: figureSpace, after: figureSpace, line: 240, lineRule: 'auto' as const } } : {}), children: runs })]
  }
  async function blocks(n: DocNode, width: number, para?: IParagraphOptions, level?: number) {
    const result: Block[] = []
    for (const child of children(n)) {
      const next = await block(child, width, para, level)
      const previous = result.at(-1)
      // Word joins adjacent tables unless there is a paragraph between them.
      if (previous instanceof Table && next[0] instanceof Table && (codeParagraphs.has(previous) || codeParagraphs.has(next[0]))) {
        result.push(new Paragraph({ spacing: { before: 0, after: 0, line: codeTableSpace, lineRule: 'exact' } }))
      }
      result.push(...next)
    }
    return result
  }
  const content = await blocks(doc, contentWidth)
  const headings = Object.fromEntries([45, 36, 30, 27, 24, 23].map((size, i) => ['heading' + (i + 1), {
    run: { font, size, bold: true, color: '37352F' }, paragraph: { keepNext: true, spacing: { before: headingSpace, after: headingSpace, line: Math.round(size * 10 * ratio('heading-leading')), lineRule: 'exact' } },
  }]))
  const text = body.textContent ?? ''
  const regular = await exportFont(text, 400)
  const bold = await exportFont(text, 700)
  // docx types these as Node Buffers. The browser packer accepts Uint8Array bytes.
  type FontBytes = NonNullable<ConstructorParameters<typeof Document>[0]['fonts']>[number]['data']
  return Packer.toBlob(new Document({ title, fonts: [{ name: 'Noto Sans SC', data: regular as FontBytes, bold: bold as FontBytes }], creator: 'Onebox', footnotes: notes, numbering: { config: lists },
    styles: { default: { document: { run: { font, size: 24, color: '37352F', language: { value: 'en-US', eastAsia: 'zh-CN' } },
      paragraph: { spacing: { after: paragraphSpace, line: bodyLine, lineRule: 'exact' } } }, ...headings }, paragraphStyles: [
        { id: 'MDTableHeader', name: 'Markdown Table Header', basedOn: 'Normal', run: { bold: true, size: 21 } },
        { id: 'MDTableCell', name: 'Markdown Table Cell', basedOn: 'Normal', run: { size: 21 } },
      ] },
    sections: [{ properties: { page: { size: { width: pageWidth, height: 16838 },
      margin: { top: 907, bottom: 907, left: pageInset, right: pageInset } } }, children: content }] }))
}
