import { expect, it } from 'vitest'
import { splitParagraphs } from '../src/core/paragraphs'

const split = (html: string) => {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  splitParagraphs(body)
  return body.innerHTML
}
const long = '观察者网从北京司法机关获悉，此前备受关注的百万粉丝汽车博主损害商品声誉案，经法院二审开庭审理，已作出维持原判的判决。'

it('makes paragraphs of long lines, with what is marked in them', () => {
  expect(split(`<p>${long}<br>据<b>了解</b>，${long}<br/>${long}</p>`)).toBe(`<p>${long}</p><p>据<b>了解</b>，${long}</p><p>${long}</p>`)
  // A short one among them is no exception.
  expect(split(`<div>${long}<br>为什么？<br>${long}</div>`)).toBe(`<p>${long}</p><p>为什么？</p><p>${long}</p>`)
})

it('leaves short lines together, and parts them only where a line is left empty', () => {
  const menu = '<p>早餐：一个包子<br>午餐：外卖<br>晚餐：不吃</p>'
  expect(split(menu)).toBe(menu)
  expect(split('<p>先说结论：<br>可以<br><br>配置如下<br>8 张卡</p>')).toBe('<p>先说结论：<br>可以</p><p>配置如下<br>8 张卡</p>')
})

it('does not touch anything else', () => {
  for (const html of [`<p>${long}</p>`, `<p>${long}<br></p>`, `<ul><li>${long}<br>${long}</li></ul>`, `<pre>a<br>b</pre>`, `<div><p>${long}</p><br><p>${long}</p></div>`]) expect(split(html)).toBe(html)
})
