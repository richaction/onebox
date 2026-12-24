// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { gzhThemes } from '../src/export/gzh'
import { renderWechat } from '../src/export/wechat'
import { layoutInput } from '../src/export/gzhLayout'

function fixture() {
  const body = document.createElement('article')
  body.innerHTML = '<h2>章节<strong>标题</strong></h2><p>++重点++与==高亮==</p><p><img alt="配图" src="data:image/png;base64,AQ=="></p><pre><code><span style="color:#773ba3">字面量</span> ++code++</code></pre>'
  return body
}

describe('公众号排版', () => {
  const read = (file: string) => readFileSync('public/gzh-design/references/' + file + '.md', 'utf8')
  it.each(gzhThemes)('renders the $id chapter template with the original inline content', theme => {
    const body = fixture()
    const result = document.createElement('div')
    result.innerHTML = renderWechat(body, theme, { library: read('theme-' + theme.id), index: read('theme-index') })
    expect(result.textContent).toContain('章节标题')
    expect(result.querySelector('strong')?.textContent).toBe('标题')
    expect(result.textContent).toContain('重点与高亮')
    expect(result.textContent).not.toMatch(/\{\{|CHAPTER ONE/)
    expect(result.querySelector('code')?.textContent).toBe('字面量 ++code++')
    const block = result.querySelector('pre')!
    expect(block.style.backgroundColor).toBe('#f6f8fa')
    expect(block.style.color).toBe('#24292f')
    expect(block.querySelector<HTMLElement>('code > span')?.style.color).toBe('#773ba3')
    expect(result.querySelector('img')?.alt).toBe('配图')
    expect(body.textContent).toContain('++重点++')
  })
  it.each(gzhThemes)('keeps $id chapter spacing compact and distinguishes deeper heading levels', theme => {
    const body = document.createElement('article')
    body.innerHTML = '<h1>文章</h1><p>前文</p><h2>章节</h2><p>下文</p><h3>小节<strong>重点</strong></h3><h4>细目</h4><h5>详情</h5><h6>附注</h6>'
    const host = document.createElement('div')
    host.innerHTML = renderWechat(body, theme, { library: read('theme-' + theme.id), index: read('theme-index') })
    const chapter = host.firstElementChild!.children[2] as HTMLElement
    expect(chapter.style.marginTop).toBe('16px')
    expect(chapter.style.marginBottom).toBe('8px')
    expect(chapter.querySelector('[aria-level="2"]')?.textContent.trim()).toBe('章节')
    expect(host.querySelector('strong')?.textContent).toBe('重点')
    const sizes = [...host.querySelectorAll<HTMLElement>('h4,h5,h6')].map(h => h.style.fontSize)
    expect(sizes).toEqual(['15px', '14px', '13px'])
  })
  it.each(gzhThemes)('uses only authored chapter numbers for $id', theme => {
    const body = document.createElement('article')
    body.innerHTML = '<h2>导语</h2><h2>１、<strong>开始</strong></h2><h2>中场</h2>' +
      '<h2><em>十</em><strong>二、跳号</strong></h2><h2>3.14 的意义</h2><h2>2026 年回顾</h2>' +
      '<h2>（七）附录</h2><h2>结语</h2><h2>第三章：重启</h2><h2>9. Last</h2>'
    const original = body.innerHTML
    const host = document.createElement('div')
    host.innerHTML = renderWechat(body, theme, { library: read('theme-' + theme.id), index: read('theme-index') })
    const chapters = [...host.firstElementChild!.children]
    expect(chapters.map(chapter => chapter.textContent.replace(/\s/g, ''))).toEqual([
      '导语', '01开始', '中场', '12跳号', '3.14的意义', '2026年回顾', '07附录', '结语', '03重启', '09Last',
    ])
    expect(chapters[3].querySelector('strong')?.textContent).toBe('跳号')
    expect(body.innerHTML).toBe(original)
  })
  it('sends a placeholder while keeping the original image available locally', () => {
    const body = document.createElement('article')
    body.innerHTML = '<p>原文</p><img src="data:image/png;base64,AQ==" alt="配图">'
    const { source, images } = layoutInput(body)
    expect(source.innerHTML).not.toContain('base64')
    expect(source.querySelector('img')?.getAttribute('src')).toBe('onebox-image-0')
    expect(images[0].src).toBe(body.querySelector('img')!.src)
    expect(images[0].alt).toBe('配图')
  })
})
