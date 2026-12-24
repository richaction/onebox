// The window holds up to three columns: the workspace, the document and a side panel. Each has a width of
// its own. The workspace and browser dividers resize their left column. The AI divider resizes the
// sidebar within the existing window.

export const narrowestDocument = 400
export const narrowestSide = 260
export type Side = 'ai' | 'wechat' | 'browser'

// The WeChat preview fits a 375px phone page, the browser a page's desktop layout.
export const wechatWidth = 400
const sides: Record<Exclude<Side, 'wechat'>, { key: string; initial: number; least: number }> = {
  ai: { key: 'onebox:ai-sidebar-width', initial: 306, least: narrowestSide },
  browser: { key: 'onebox:browser-width', initial: 720, least: 360 },
}
const documentKey = 'onebox:document-width'

function saved(key: string, least: number) {
  try {
    const width = Number(localStorage.getItem(key))
    if (Number.isFinite(width) && width >= least && width <= 4000) return width
  } catch { /* Storage can be unavailable. */ }
}
function save(key: string, width: number) {
  try { localStorage.setItem(key, String(Math.round(width))) } catch { /* Keep the session width. */ }
}
export const savedSideWidth = (side: Side) => side === 'wechat' ? wechatWidth : saved(sides[side].key, sides[side].least) ?? sides[side].initial
export const saveSideWidth = (side: keyof typeof sides, width: number) => save(sides[side].key, Math.max(sides[side].least, width))
export const savedDocumentWidth = () => saved(documentKey, narrowestDocument)
export const saveDocumentWidth = (width: number) => save(documentKey, Math.max(narrowestDocument, width))

/** Shares `window` out. `side` is 0 without a panel; the last column takes what is over. */
export function share(window: number, first: number, document: number, side: number) {
  const room = window - first
  if (!side) return { document: room, side: 0 }
  const main = Math.max(Math.min(narrowestDocument, room - narrowestSide), Math.min(document, room - side))
  return { document: main, side: room - main }
}

export type Columns = { first: number; document: number; side: number }
/** How wide the window may get while a divider moves. A full-screen one keeps its size. */
export type Room = { most: number; fixed: boolean }
const clamp = (value: number, least: number, most: number) => Math.round(Math.max(least, Math.min(most, value)))

/**
 * The divider right of the workspace. `start` holds the widths the columns should have, which they get
 * back as soon as there is room again.
 */
export function dragFirst(start: Columns, width: number, room: Room, least: number, most: number) {
  const smallest = start.side ? narrowestDocument + narrowestSide : narrowestDocument
  const first = clamp(width, least, Math.max(least, Math.min(most, room.most - smallest)))
  const window = room.fixed ? room.most : Math.min(first + start.document + start.side, room.most)
  return { first, window, content: window - first, document: share(window, first, start.document, start.side).document }
}

/** Below the two-column minimum the AI sidebar overlays the document. */
export function dragAi(room: number, width: number) {
  const overlay = room < narrowestDocument + narrowestSide
  const side = clamp(width, Math.min(room, narrowestSide), overlay ? room : room - narrowestDocument)
  return { side, document: overlay ? undefined : room - side }
}

/** The browser divider. The panel keeps its width as long as the window can grow. */
export function dragDocument(start: Columns, width: number, room: Room) {
  const document = clamp(width, narrowestDocument, Math.max(narrowestDocument, room.most - start.first - narrowestSide))
  const window = room.fixed ? room.most : Math.min(start.first + document + start.side, room.most)
  return { document, window, content: window - start.first }
}
