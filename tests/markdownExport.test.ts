import { expect, it } from 'vitest'
import { parseMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { prepareExport } from '../src/export/document'

it('retains ordered list starts and numbers each nested list independently', async () => {
  const doc = parseMarkdown('9. 九\n   1. 子项 A\n   2. 子项 B\n10. 十', schema)
  const { body } = await prepareExport(doc, '序号', async () => { throw Error('unexpected image') })
  expect(body.style.getPropertyValue('--md-marker-chars')).toBe('3') // reserve room for 10.
  expect(body.querySelector('ol')?.start).toBe(9)
  expect(body.querySelector('ol ol')?.children.length).toBe(2)
})

it('exports grouped model content with static tasks, a repeating table header and footnotes', async () => {
  const original = parseMarkdown('# 中文标题\n\n- [x] done\n\n| 表头 |\n|---|\n| 数据 |\n\n见脚注[^n]。\n\n[^n]: 注释', schema)
  const grouped = schema.topNodeType.create(null, schema.nodes.viewportGroup.create(null, original.content))
  const { body } = await prepareExport(grouped, '文档', async () => { throw Error('unexpected image') })
  expect(body.querySelector('h1')?.textContent).toBe('中文标题')
  expect(body.querySelector('.viewport-group,button')).toBeNull()
  expect(body.querySelector('li')?.textContent).toBe('done')
  expect(body.querySelector('li > input[type="checkbox"][checked][disabled]')).not.toBeNull()
  expect(body.querySelector('thead th')?.textContent).toBe('表头')
  expect(body.querySelector('tbody td')?.textContent).toBe('数据')
  expect(body.querySelector('[role="doc-noteref"]')?.getAttribute('href')).toBe('#fn-n')
  expect(body.querySelector('#fn-n')?.textContent).toContain('注释')
})
