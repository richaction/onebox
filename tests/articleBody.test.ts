import { afterEach, expect, it, vi } from 'vitest'
import { articleBody, plainBody } from '../src/ui/articleBody'

afterEach(() => { document.body.replaceChildren() })
const show = (html: string, title = 'Title', open = vi.fn()) => {
  const made = articleBody(html, title, open)
  const host = document.body.appendChild(document.createElement('div'))
  host.append(made.body)
  return { host, open, highlight: made.highlight }
}
const html = (source: string, title?: string) => show(source, title).host.innerHTML

it('takes over the structure and nothing that could act on its own', () => {
  const { host } = show(`<p onclick="alert(1)" style="position:fixed" id="x">Hi <b class="y">there</b><script>alert(1)</script></p><img src="x" onerror="alert(1)"><img src="javascript:alert(1)">
    <a href="javascript:alert(1)">fine text</a><form action="https://a.b"><input value="1"></form><svg onload="alert(1)"><a href="https://a.b">s</a></svg><object data="https://a.b"></object><style>*{display:none}</style><iframe srcdoc="<script>1</script>"></iframe><math><mi>x</mi></math>`)
  expect(host.querySelector('p')!.outerHTML).toBe('<p>Hi <b>there</b></p>')
  expect(host.querySelector('script, style, img, form, input, svg, iframe, object, math')).toBeNull()
  for (const element of host.querySelectorAll('*')) for (const { name } of element.attributes) expect(['href', 'title', 'class']).toContain(name)
  expect(host.innerHTML).not.toContain('javascript:')
})

it('opens links in the browser, and shows embedded pages as links', () => {
  const { host, open } = show('<p><a href="https://a.example/b">b</a> <a href="#note">1</a></p><h2>Part <a href="https://a.example/#part">#</a></h2><iframe src="https://www.youtube.com/embed/x"></iframe>')
  const links = host.querySelectorAll('a')
  expect([...links].map(link => link.textContent)).toEqual(['b', '▶ 打开 youtube.com 上的内嵌内容'])
  links[0].click()
  links[1].click()
  expect(open.mock.calls.flat()).toEqual(['https://a.example/b', 'https://www.youtube.com/embed/x'])
  expect(host.querySelector('h2')!.textContent).toBe('Part ')
})

it('makes paragraphs of text that has none, and drops what is empty', () => {
  expect(html('One<br><br>Two<br>three<p>&nbsp;</p><div><span>Four</span></div><section><section><p>Five</p></section>Six</section>')).toBe('<p>One</p><p>Two<br>three</p><p>Four</p><p>Five</p><p>Six</p>')
  expect(html('<ul><li>a<ul><li>b</li></ul></li><li></li></ul>')).toBe('<ul><li><p>a</p><ul><li>b</li></ul></li></ul>')
  expect(html('<table><tr><td><p>Only layout</p></td></tr></table>')).toBe('<p>Only layout</p>')
})

it('does not repeat the title, nor who wrote it and when', () => {
  expect(html('<h1>Title</h1><h1>Part</h1><p>Text</p>')).toBe('<h2>Part</h2><p>Text</p>')
  expect(html('<p><strong><a href="https://a.b">title</a></strong></p><p>Text</p>')).toBe('<p>Text</p>')
  expect(html('<p>原创 关注前沿科技 2026-12-26 11:30 北京</p><p>正文</p>')).toBe('<p>正文</p>')
  expect(html('<p>正文</p><p><a href="https://mp.weixin.qq.com/s">跳转微信打开</a></p>')).toBe('<p>正文</p>')
  expect(html('<p>会议在 2026-12-26 11:30 北京召开，欢迎参加</p><p>正文</p>')).toContain('会议在')
})

it('sets pictures by themselves with their caption, without portraits and counting pixels', () => {
  const { host } = show('<p><img src="https://a.b/1.png" alt="One" width="800"></p><figure><img src="https://a.b/2.png"><figcaption>Two</figcaption></figure><p>Text <img src="https://a.b/3.png"> more</p><img src="https://a.b/p.gif" width="1"><img src="https://a.b/me.jpg" alt="My avatar"><img src="http://a.b/plain.png">')
  expect([...host.querySelectorAll('img')].map(image => image.src)).toEqual(['https://a.b/1.png', 'https://a.b/2.png', 'https://a.b/3.png'])
  expect(host.querySelectorAll('figure')).toHaveLength(2)
  expect(host.querySelector('figcaption')!.textContent).toBe('Two')
  const first = host.querySelector('img')!
  expect([first.referrerPolicy, first.alt]).toEqual(['no-referrer', 'One'])
  // They are part of the text, and nothing opens.
  expect(host.querySelector('button')).toBeNull()
  first.dispatchEvent(new Event('error'))
  expect(host.querySelectorAll('figure')).toHaveLength(1)
})

it('keeps the lines of code, and colours it', async () => {
  const { host, highlight } = show('<pre><code>let a = 1</code><code>let b = 2</code></pre><pre class="language-rust">fn main() {<br>}</pre>')
  expect([...host.querySelectorAll('pre')].map(node => node.textContent)).toEqual(['let a = 1\nlet b = 2', 'fn main() {\n}'])
  await highlight()
  expect(host.querySelector('[data-tone=keyword]')?.textContent).toBeTruthy()
  expect(host.querySelectorAll('pre')[1].textContent).toBe('fn main() {\n}')
})

it('shows stored text without structure as paragraphs', () => {
  const host = document.createElement('div')
  host.append(plainBody('# Part\nOne <b>\n\nTwo'))
  expect(host.innerHTML).toBe('<h2>Part</h2><p>One &lt;b&gt;</p><p>Two</p>')
})
