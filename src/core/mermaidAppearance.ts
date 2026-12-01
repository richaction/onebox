import type { MermaidConfig } from 'mermaid'

// The light fills and outlines are the Redux Color ER entity palette.
const swatches = [
  { edge: '#E879F9', light: '#FDF4FF', dark: '#352238' },
  { edge: '#2DD4BF', light: '#F0FDFA', dark: '#183531' },
  { edge: '#FB923C', light: '#FFF7ED', dark: '#38291F' },
  { edge: '#22D3EE', light: '#ECFEFF', dark: '#17353B' },
  { edge: '#4ADE80', light: '#F0FDF4', dark: '#1D3527' },
  { edge: '#A78BFA', light: '#F5F3FF', dark: '#2D273C' },
  { edge: '#F87171', light: '#FEF2F2', dark: '#392326' },
  { edge: '#FACC15', light: '#FEFCE8', dark: '#38321D' },
  { edge: '#818CF8', light: '#EEF2FF', dark: '#252B3D' },
  { edge: '#A3E635', light: '#F7FEE7', dark: '#2B351F' },
  { edge: '#38BDF8', light: '#F0F9FF', dark: '#1B303C' },
  { edge: '#FB7185', light: '#FFF1F2', dark: '#39232C' },
]
const ink = (dark: boolean) => dark ? '#ECEAF4' : '#28253D'

export function mermaidAppearance(dark: boolean): MermaidConfig {
  const text = ink(dark)
  const surface = dark ? '#191919' : '#FFFFFF'
  const grid = dark ? '#565362' : '#D7D5E0'
  const fills = swatches.map(color => dark ? color.dark : color.light)
  const edges = swatches.map(color => color.edge)
  const [pink, teal, orange, cyan, green, violet, red, yellow] = fills
  const c4: Record<string, string> = {}
  for (const [index, role] of ['person', 'system', 'container', 'component'].entries()) {
    for (const suffix of role === 'person' ? [''] : ['', '_db', '_queue']) {
      for (const prefix of ['', 'external_']) {
        const slot = prefix ? index + 4 : index
        const type = prefix + role + suffix
        c4[type + '_bg_color'] = fills[slot]
        c4[type + '_border_color'] = edges[slot]
      }
    }
  }

  const flowchartNode = '.node[id*="-flowchart-"][data-look="neo"]'
  const stateNode = '.node.statediagram-state[data-look="neo"]'
  const nodeStyles = swatches.map(({ edge }, index) => {
    const slot = `:nth-of-type(${swatches.length}n+${index + 1})`
    return `.nodes > ${flowchartNode}${slot} > .label-container,
      .nodes > ${stateNode}${slot} rect:is(.basic, .title-state),
      .block > .node.default${slot} > .label-container,
      rect.task-type-${index}, rect.section-type-${index} { fill: ${fills[index]}; stroke: ${edge}; }`
  }).join('\n')

  return {
    theme: dark ? 'redux-dark-color' : 'redux-color', look: 'neo',
    c4,
    journey: { actorColours: edges, sectionFills: fills, sectionColours: [text] },
    railroad: {
      terminalFill: teal, terminalStroke: edges[1], terminalTextColor: text,
      nonTerminalFill: violet, nonTerminalStroke: edges[5], nonTerminalTextColor: text,
      specialFill: orange, specialStroke: edges[2], commentFill: yellow, commentStroke: edges[7],
      commentTextColor: text, ruleNameColor: text, markerFill: text, lineColor: text,
    },
    themeVariables: {
      ...Object.fromEntries(edges.map((edge, i) => [`cScale${i}`, edge])),
      faceColor: yellow, pieStrokeColor: surface, pieOuterStrokeColor: grid,
      treeView: {
        labelColor: text, lineColor: grid, iconColor: edges[5], descriptionColor: dark ? '#BBB6CB' : '#635E74',
        highlightBg: yellow, highlightStroke: edges[7],
      },
      taskBkgColor: teal, taskBorderColor: edges[1], activeTaskBkgColor: cyan, activeTaskBorderColor: edges[3],
      doneTaskBkgColor: green, doneTaskBorderColor: edges[4], critBkgColor: red, critBorderColor: edges[6],
      taskTextColor: text, taskTextDarkColor: text, taskTextLightColor: text, taskTextOutsideColor: text,
      sectionBkgColor: violet, sectionBkgColor2: cyan, altSectionBkgColor: surface,
      quadrant1Fill: teal, quadrant2Fill: violet, quadrant3Fill: orange, quadrant4Fill: cyan,
      xyChart: { plotColorPalette: edges.join(',') },
      packet: { blockFillColor: teal, blockStrokeColor: edges[1], labelColor: text, titleColor: text, startByteColor: text, endByteColor: text },
      wardley: { componentFill: teal, componentStroke: edges[1], axisColor: text, linkStroke: text, evolutionStroke: edges[2] },
      cynefin: { complexBg: green, complicatedBg: cyan, clearBg: yellow, chaoticBg: red, confusionBg: violet, textColor: text, labelColor: text, boundaryColor: grid, arrowColor: text, cliffColor: edges[6] },
      radar: { graticuleColor: grid, axisColor: text },
      emUiFill: pink, emUiStroke: edges[0], emProcessorFill: violet, emProcessorStroke: edges[5],
      emReadModelFill: green, emReadModelStroke: edges[4], emCommandFill: cyan, emCommandStroke: edges[3],
      emEventFill: orange, emEventStroke: edges[2], emSwimlaneBackgroundOdd: surface,
      emSwimlaneBackgroundStroke: grid, emArrowhead: text, emRelationStroke: text,
    },
    themeCSS: nodeStyles + `
      :is([aria-roledescription="journey"] text) { fill: ${text}; }
      :is([aria-roledescription="journey"] circle[fill="#666"]) { stroke: ${text}; fill: ${text}; }
      :is([aria-roledescription="journey"] .mouth) { stroke: ${text}; }
      .ishikawa .ishikawa-label-box, .ishikawa .ishikawa-head { fill: ${teal}; stroke: ${edges[1]}; }
      line.actor-line { stroke: ${dark ? '#748091' : '#9aa4b1'}; stroke-width: 1px; stroke-dasharray: 5 4; }
      line.loopLine { stroke: ${dark ? '#8993a1' : '#8993a0'}; stroke-width: 1px; stroke-dasharray: 2 3; }
      text.messageText, text.loopText, text.loopText > tspan {
        paint-order: stroke fill;
        stroke: ${dark ? '#191919' : '#fff'};
        stroke-width: 4px;
        stroke-linejoin: round;
      }
      :is(svg[aria-roledescription^="flowchart"] .cluster-label) > g { translate: 0 10px; }
      .nodes > ${flowchartNode} > rect.label-container:is(:not([rx]), [rx="0"]) { rx: 5px; ry: 5px; }
      .root:has(> .edgePaths .flowchart-link) > .edgeLabels .edgeLabel rect.background {
        fill: ${dark ? '#27252e' : '#fffdfa'};
        opacity: 1;
        rx: 4px;
      }
      .grid .tick line { opacity: 0.25; }
      line.today { stroke: ${dark ? '#a5b4fc' : '#5163a3'}; stroke-width: 1px; stroke-dasharray: 4 3; }
    `,
  }
}

// These renderers emit literal SVG colors outside Mermaid's theme configuration.
// Adjust only their defaults, before the sanitized SVG is cached or opened in preview.
export function styleMermaidDefaults(svg: SVGSVGElement, dark: boolean) {
  const type = svg.getAttribute('aria-roledescription')
  const text = ink(dark)
  if (type === 'c4') {
    const defaultFills = new Set(swatches.map(s => dark ? s.dark : s.light))
    for (const node of svg.querySelectorAll('.c4-shape')) {
      const body = node.querySelector<SVGElement>('.label-container[style], .label-container [style]')
      const fill = body?.getAttribute('style')?.match(/(?:^|;)\s*fill:\s*(#[0-9a-f]{6})/i)?.[1]
      if (!fill || !defaultFills.has(fill.toUpperCase())) continue
      for (const label of node.querySelectorAll<SVGElement>('.label, .label text')) {
        const property = label.tagName === 'text' ? 'fill' : 'color'
        if (['#ffffff', 'rgb(255, 255, 255)'].includes(label.style.getPropertyValue(property).toLowerCase())) {
          label.style.setProperty(property, text, 'important')
        }
      }
    }
    if (dark) {
      for (const line of svg.querySelectorAll('[stroke="#444444"], marker path[stroke="#000000"]')) line.setAttribute('stroke', text)
      for (const label of svg.querySelectorAll('[fill="#444444"], marker path:not([fill]), marker path[fill="black"]')) label.setAttribute('fill', text)
    }
  } else if (type === 'journey') {
    // Journey captures actorColours when its module loads. The class keeps the
    // legend and every occurrence of an actor consistent across theme changes.
    for (const actor of svg.querySelectorAll('circle[class^="actor-"]')) {
      const index = Number(actor.getAttribute('class')?.slice(6))
      if (!Number.isInteger(index) || index < 0) continue
      const edge = swatches[index % swatches.length].edge
      actor.setAttribute('fill', edge)
      actor.setAttribute('stroke', edge)
    }
  } else if (type === 'sankey') {
    // Mermaid uses D3 Tableau10 for both nodes and the endpoints of flow gradients.
    const tableau = ['#4e79a7', '#f28e2c', '#e15759', '#76b7b2', '#59a14f', '#edc949', '#af7aa1', '#ff9da7', '#9c755f', '#bab0ab']
    for (const element of svg.querySelectorAll('.node rect, .link stop')) {
      const attr = element.tagName === 'stop' ? 'stop-color' : 'fill'
      const slot = tableau.indexOf(element.getAttribute(attr)?.toLowerCase() ?? '')
      if (slot >= 0) element.setAttribute(attr, swatches[slot].edge)
    }
    if (dark) {
      for (const link of svg.querySelectorAll<SVGElement>('.link')) link.style.mixBlendMode = 'normal'
    }
  } else if (type === 'architecture') {
    // Only the built-in icons have this blue tile and white glyph.
    for (const tile of svg.querySelectorAll<SVGElement>('rect[style*="#087ebf"]')) {
      tile.style.fill = dark ? swatches[1].dark : swatches[1].light
      tile.style.stroke = swatches[1].edge
      tile.style.strokeWidth = '2px'
      for (const glyph of tile.parentElement!.querySelectorAll<SVGElement>('[style*="#fff"]')) {
        if (glyph.matches('[style*="stroke: #fff"]')) glyph.style.stroke = text
        if (glyph.matches('[style*="fill: #fff"]')) glyph.style.fill = text
      }
    }
  }
}
