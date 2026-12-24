// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseMarkdown } from '../src/core/markdown'
import { schema } from '../src/core/schema'
import { prepareWechat, renderWechat, wechatThemes } from '../src/export/wechat'

async function preview(md: string, theme = 'moyu-green') {
  const body = await prepareWechat(parseMarkdown(md, schema), '稿件', () => Promise.reject('unexpected attachment'))
  const host = document.createElement('div')
  host.innerHTML = renderWechat(body, wechatThemes.find(t => t.id === theme)!, {
    library: readFileSync('public/gzh-design/references/theme-' + theme + '.md', 'utf8'),
    index: readFileSync('public/gzh-design/references/theme-index.md', 'utf8'),
  })
  return host
}

describe('WeWrite article layout', () => {
  it('keeps wide tables scrollable independently of the WeChat article after copying', async () => {
    const article = await preview([
      '前文', '', '| 项目名称 | 本季度实际销售收入 | 上季度实际销售收入 | 同比增长率 |',
      '| --- | --- | --- | --- |', '| 订阅 | 120 万元 | 100 万元 | 20% |', '', '下文',
    ].join('\n'))
    const table = article.querySelector('table')!
    const wrap = table.parentElement!
    expect(wrap.tagName).toBe('SECTION')
    expect(wrap.style.overflowX).toBe('auto')
    expect(wrap.style.maxWidth).toBe('100%')
    expect(wrap.previousElementSibling?.textContent).toBe('前文')
    expect(wrap.nextElementSibling?.textContent).toBe('下文')
    expect(table.style.width).toBe('max-content')
    expect(table.style.minWidth).toBe('100%')
    expect(table.style.tableLayout).toBe('auto')
    expect(table.rows[1].cells[3].textContent).toBe('20%')
  })
  it('exports circled list numbers, with independent nested and continued numbering', async () => {
    const article = await preview([
      '1. 第一步', '2. 第二步', '   1. 嵌套步骤', '   2. 下一步骤', '3. 第三步',
      '', '继续', '', '50. 五十', '51. 五十一',
    ].join('\n'))
    expect(article.textContent).toContain('①第一步②第二步①嵌套步骤②下一步骤③第三步')
    expect(article.textContent).toContain('㊿五十51五十一')
    expect(article.querySelector('[style*="border-radius: 999px"]')?.textContent).toBe('51')
  })
  it('keeps completion styling on the task label across wrapped text and nested tasks', async () => {
    const article = await preview('- [x] 已完成 **排版**\n  - [ ] 保留子任务\n- [ ] 下一项', 'red-white')
    const boxes = [...article.querySelectorAll<HTMLElement>('[role="img"]')]
    expect(boxes.map(box => box.getAttribute('aria-label'))).toEqual(['已完成', '待办', '待办'])
    expect(boxes.map(box => box.style.width)).toEqual(['1em', '1em', '1em'])
    expect(boxes[0].parentElement?.style.textDecoration).toBe('none')
    const label = boxes[0].nextElementSibling as HTMLElement
    expect(label.style.textDecoration).toContain('line-through')
    expect(label.querySelector('strong')?.textContent).toBe('排版')
    expect(label.textContent).not.toContain('保留子任务')
    expect(boxes[1].closest('[style*="line-through"]')).toBeNull()
  })
  it('keeps marked step content, links, consecutive blocks and literal code', async () => {
    const article = await preview([
      '# 原标题', '', ':::steps', '**第一步**', '[第二步](https://example.org/path)', ':::',
      '', ':::label pill', '小结', ':::', '', ':::timeline', '春', '夏', ':::',
      '', '```text', ':::steps', '示例', ':::', '```', '', '收尾',
    ].join('\n'))
    expect(article.querySelector('h1')?.textContent).toBe('原标题')
    expect(article.querySelector('strong')?.textContent).toBe('第一步')
    expect(article.querySelector('sup')?.textContent).toBe('[1]')
    expect(article.querySelector('pre')?.textContent).toContain(':::steps')
    expect(article.querySelector('pre [leaf]')).toBeTruthy()
    article.querySelector('pre')!.remove()
    expect(article.textContent).not.toContain(':::')
    for (const text of ['小结', '春', '夏', '收尾', '参考链接', 'https://example.org/path']) expect(article.textContent).toContain(text)
  })
  it('keeps surrounding text and rich content across component and paragraph boundaries', async () => {
    const article = await preview([
      '前文', ':::dialogue', '提问', '> 回答', ':::', '', ':::highlight', '重点', '', '详情', ':::',
      ':::pullquote', '引文', ':::', '后文', '', ':::label pill', '标题', ':::',
      '', ':::summary', '摘要', ':::', '', ':::callout warning', '复核', ':::', '', ':::quote', '尾声', ':::',
    ].join('\n'))
    expect(article.textContent).not.toContain(':::')
    for (const text of ['前文', '提问', '回答', '重点', '详情', '引文', '后文', '标题', '摘要', '注意', '复核', '尾声']) {
      expect(article.textContent?.split(text)).toHaveLength(2)
    }
  })
  it('round-trips an unfinished block and leaves Markdown links inside code alone', async () => {
    const article = await preview(':::summary\n还在写\n\n`https://example.org/`', 'moyu-ticket')
    expect(article.textContent).toContain(':::summary')
    expect(article.textContent).not.toContain('参考链接')
    expect(article.querySelector('section')?.style.background).toBeTruthy()
  })
})
