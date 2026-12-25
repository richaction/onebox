import { flush } from 'solid-js'
import { vi } from 'vitest'
import { defaultAccounts } from '../src/core/xBrief'

// Synthetic test input runs in a single task. Commit Solid's staged DOM changes
// before inspecting the result or sending the next user event.
export function afterUiEvent<T>(action: () => T): T {
  const result = action()
  flush()
  return result
}

/** Gives every story of a brief a height of 200, which the test DOM does not lay out. */
export function layStoriesOut() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const scroller = this.closest('.daily-scroll')
    const row = scroller ? [...scroller.querySelectorAll('article')].indexOf(this as HTMLElement) : -1
    return row < 0 ? new DOMRect(0, 0, 600, 300) : new DOMRect(0, row * 200 - scroller!.scrollTop, 600, 200)
  })
}
export function scrollStories(host: Element, top: number) {
  const scroller = host.querySelector('.daily-scroll')!
  scroller.scrollTop = top
  afterUiEvent(() => scroller.dispatchEvent(new Event('scroll')))
}

/** An account list with these and none of the built-in ones. */
export const onlyAccounts = (handles: string[]) => [...handles.map(handle => ({ handle, following: true, updated: 1 })),
  ...defaultAccounts.map(handle => ({ handle, following: false, updated: 1 }))]
