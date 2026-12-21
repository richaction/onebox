import { expect, it } from 'vitest'
import { styleMermaidDefaults } from '../src/core/mermaidAppearance'

function diagram(type: string, body: string) {
  const doc = new DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" aria-roledescription="${type}">${body}</svg>`, 'image/svg+xml',
  )
  return doc.querySelector('svg')!
}

it('gives default pastel C4 nodes readable labels and preserves explicitly styled nodes', () => {
  const node = (fill: string, ink: string) => `<g class="c4-shape">
    <rect class="label-container" style="fill:${fill} !important"/>
    <g class="label" style="color:${ink} !important"><text style="fill:${ink} !important">Editor</text></g>
  </g>`
  const svg = diagram('c4', node('#F0FDFA', '#FFFFFF') + node('#222222', '#FFFFFF') + node('#F0FDFA', '#124578'))
  const labels = Array.from(svg.querySelectorAll('text'), element => element.getAttribute('style'))
  styleMermaidDefaults(svg, false)
  const texts = svg.querySelectorAll('text')
  expect(texts[0].style.fill.toLowerCase()).toBe('#28253d')
  expect(texts[1].getAttribute('style')).toBe(labels[1])
  expect(texts[2].getAttribute('style')).toBe(labels[2])
})

it('keeps Sankey gradient stops paired with the corresponding nodes in the serialized preview', () => {
  const svg = diagram('sankey', `<g class="node"><rect fill="#4e79a7"/></g>
    <g class="link"><linearGradient><stop stop-color="#4e79a7"/><stop stop-color="#f28e2c"/></linearGradient></g>`)
  styleMermaidDefaults(svg, true)
  expect(svg.querySelector('rect')?.getAttribute('fill')).toBe('#E879F9')
  expect(Array.from(svg.querySelectorAll('stop'), stop => stop.getAttribute('stop-color'))).toEqual(['#E879F9', '#2DD4BF'])
  expect(svg.querySelector<SVGElement>('.link')?.style.mixBlendMode).toBe('normal')
})

it.each([false, true])('styles Mermaid 13 flowchart defaults without overriding authored colors (dark=%s)', dark => {
  const svg = diagram('flowchart', `<g class="node default"><rect fill="var(--_mb)" stroke="var(--_nb)"/></g>
    <g class="node"><rect fill="#abcdef" stroke="#123456"/></g>`)
  styleMermaidDefaults(svg, dark)
  const nodes = svg.querySelectorAll('rect')
  expect(nodes[0].getAttribute('fill')).toBe(dark ? '#352238' : '#FDF4FF')
  expect(nodes[0].getAttribute('stroke')).toBe('#E879F9')
  expect(nodes[1].getAttribute('fill')).toBe('#abcdef')
  expect(nodes[1].getAttribute('stroke')).toBe('#123456')
})
