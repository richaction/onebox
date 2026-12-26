import { createSignal } from 'solid-js'

/** Where a brief was left: the story at the top of the window, and the open ones. */
interface Place { story?: string; offset?: number; open?: string[] }
interface Saved { last?: number; newest?: number; briefs: Record<string, Place> }

const kept = 30

function read(key: string): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '') as Saved
    if (saved && typeof saved.briefs === 'object' && saved.briefs) return saved
  } catch { /* Nothing readable was saved. */ }
  return { briefs: {} }
}

/** Remembers the reading place of every brief of one platform. */
export function createReadingPlaces(platform: 'zhihu' | 'x') {
  const key = 'onebox.daily-news.places.' + platform
  const saved = read(key)
  const [open, setOpen] = createSignal<Record<string, string[]>>(
    Object.fromEntries(Object.entries(saved.briefs).map(([slot, place]) => [slot, place.open ?? []])))
  function write() {
    try { localStorage.setItem(key, JSON.stringify(saved)) } catch { /* Session only. */ }
  }
  function change(slot: number, place: Place) {
    saved.briefs[slot] = { ...saved.briefs[slot], ...place }
    const old = Object.keys(saved.briefs).map(Number).sort((a, b) => b - a).slice(kept)
    for (const slot of old) delete saved.briefs[slot]
    write()
  }
  return {
    /** The brief that was open last, unless a newer one has come out since. */
    last: (newest?: number) => saved.newest === newest ? saved.last : undefined,
    visit(slot: number, newest?: number) {
      saved.last = slot
      saved.newest = newest
      write()
    },
    isOpen: (slot: number | undefined, story: string) => !!slot && !!open()[slot]?.includes(story),
    toggle(slot: number, story: string) {
      const before = saved.briefs[slot]?.open ?? []
      const next = before.includes(story) ? before.filter(value => value !== story) : [...before, story]
      change(slot, { open: next })
      setOpen(all => ({ ...all, [slot]: next }))
    },
    leave(slot: number, scroller: HTMLElement) {
      const top = scroller.getBoundingClientRect().top
      const cards = articles(scroller)
      if (!cards.length) return
      const card = scroller.scrollTop > 0 ? cards.find(node => node.getBoundingClientRect().bottom > top) : undefined
      change(slot, { story: card && storyOf(card), offset: card && Math.round(card.getBoundingClientRect().top - top) })
    },
    /** Keeps the story at the top of the window in place after others above it have grown. */
    hold(slot: number, scroller: HTMLElement) {
      const { story, offset = 0 } = saved.briefs[slot] ?? {}
      const card = story && scroller.scrollTop > 0 && articles(scroller).find(node => storyOf(node) === story)
      return card ? holdCard(scroller, card, offset) : undefined
    },
    /** Scrolls to where the brief was left, or to its top. Returns a function that stops it. */
    restore(slot: number, scroller: HTMLElement) {
      const { story, offset = 0 } = saved.briefs[slot] ?? {}
      const card = story && articles(scroller).find(node => storyOf(node) === story)
      scroller.scrollTop = 0
      if (!card) return
      return holdCard(scroller, card, offset)
    },
  }
}

export type ReadingPlaces = ReturnType<typeof createReadingPlaces>

const articles = (scroller: HTMLElement) => Array.from(scroller.querySelectorAll<HTMLElement>('article[data-story], article[data-x-post]'))
const storyOf = (card: HTMLElement) => card.dataset.story ?? card.dataset.xPost

/** Stories outside the window have estimated heights, so the place settles over a few frames. */
export function holdCard(scroller: HTMLElement, card: HTMLElement, offset: number) {
  let frames = 4
  let frame = 0
  const align = () => {
    if (!card.isConnected) return
    scroller.scrollTop += card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset
    if (frames-- > 0) frame = requestAnimationFrame(align)
  }
  align()
  return () => cancelAnimationFrame(frame)
}
