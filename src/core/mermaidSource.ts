import { t } from '../i18n'
import { parseDocument, stringify } from 'yaml'
import { mermaidOpeningFence, unwrapMermaidFence } from './mermaidFence'

const layouts = new Set(['dagre', 'elk'])
const separator = /^---[ \t]*$/u

export function prepareMermaidSource(source: string) {
  const lines = source.split(/\r?\n/u)
  const end = lines.findIndex((line, index) => index > 0 && separator.test(line))
  if (end < 0) throw new Error(t('Missing closing --- in Mermaid configuration'))
  const header = parseDocument(lines.slice(1, end).join('\n'))
  if (header.errors.length) {
    const position = header.errors[0].linePos?.[0]
    throw new Error(position ? t('Line {0} · Invalid YAML', position.line + 1) : t('Mermaid configuration requires valid YAML'))
  }
  const data: unknown = header.toJS({ mapAsMap: true, maxAliasCount: 0 })
  if (data !== null && !(data instanceof Map)) throw new Error(t('Mermaid configuration requires key-value pairs'))

  // Apply Onebox's theme consistently, while honoring diagram-specific layout.
  const style: unknown = data?.get('config')
  const layout: unknown = style instanceof Map ? style.get('layout') : undefined
  const title: unknown = data?.get('title')
  const body = lines.slice(end + 1).join('\n')
  const safe = {
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof layout === 'string' && layouts.has(layout) ? { config: { layout } } : {}),
  }
  return Object.keys(safe).length ? `---\n${stringify(safe, { lineWidth: 0 })}---\n${body}` : body
}

export function mermaidErrorMessage(error: unknown, source: string) {
  const unwrapped = unwrapMermaidFence(source)
  const fence = source.split(/\r\n?|\n/u).findIndex((line) => unwrapped === undefined
    ? /(?:`{3,}|~{3,})[ \t]*mermaid[ \t]*$/iu.test(line) : mermaidOpeningFence.test(line))
  if (unwrapped === undefined && fence >= 0) return t('Line {0} · Remove the Markdown fence from the source', fence + 1)
  const message = error instanceof Error ? error.message : String(error)
  const match = /\berror on line (\d+)/i.exec(message)
  if (!match) {
    if (/no diagram type detected|unknown diagram type/i.test(message)) return t('Unknown Mermaid diagram type. Check the first line.')
    if (message.startsWith('Parsing failed:')) return t('Mermaid syntax error. Check the source.')
    return message.split('\n', 1)[0].slice(0, 160) || t('Mermaid preview failed')
  }

  const lines = (unwrapped ?? source).replace(/\r\n?/gu, '\n').trimEnd().split('\n')
  const fenceOffset = unwrapped === undefined ? 0 : fence + 1
  const start = lines.findIndex((line) => line.trim())
  const end = separator.test(lines[start]?.trimStart() ?? '')
    ? lines.findIndex((line, index) => index > start && separator.test(line)) : -1
  const body = lines.slice(Math.max(start, end + 1))
  const firstLine = Math.max(start, end + 1) + 1
  const comment = /^\s*%%(?!\{).+/u
  const preserveComments = /^(?:agentflow|eventmodeling)\b/i.test(body.find((line) => line.trim() && !comment.test(line))?.trim() ?? '')
  const lineMap: number[] = []
  for (const [index, line] of body.entries()) {
    if (!preserveComments && comment.test(line)) {
      // Mermaid removes comment lines and the adjacent blank lines above them.
      while (lineMap.length && !lines[lineMap[lineMap.length - 1] - 1].trim()) lineMap.pop()
    } else if (preserveComments || lineMap.length || line.trim()) {
      lineMap.push(firstLine + index)
    }
  }
  const reported = lineMap[Math.min(Number(match[1]), lineMap.length) - 1]
  return reported ? t('Line {0} · Mermaid syntax error', reported + fenceOffset) : t('Mermaid syntax error. Check the source.')
}
