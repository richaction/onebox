import { afterEach, expect, it, vi } from 'vitest'
import { enableWindowDrag, type DragArea } from '../src/core/windowDrag'

let stop = () => {}
afterEach(() => { stop(); stop = () => {}; document.body.replaceChildren(); vi.restoreAllMocks() })

it('hands the empty part of the bar to the system while the pointer is there', async () => {
  document.body.innerHTML = '<header><div data-tauri-drag-region=""></div><button id="a"></button><button id="b"></button></header><p></p>'
  const boxes: Record<string, DOMRect> = { a: new DOMRect(90, 2, 30, 28), b: new DOMRect(800, 2, 80, 28) }
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return boxes[this.id] ?? new DOMRect(0, 0, 1000, 32) })
  const answers: (() => void)[] = []
  const arm = vi.fn((_area?: DragArea) => new Promise<void>(resolve => { answers.push(resolve) }))
  stop = enableWindowDrag(document, arm)
  const tauri = vi.fn()
  document.addEventListener('mousedown', tauri)
  const region = document.querySelector('div')!
  const over = (target: Element, x = 400) => target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: x, clientY: 10 }))
  const press = (init: MouseEventInit = {}, target: Element = region) => {
    tauri.mockClear()
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1, clientX: 400, clientY: 10, ...init }))
    return tauri.mock.calls.length === 1
  }
  try {
    over(document.querySelector('p')!)
    expect(arm.mock.calls).toEqual([[undefined]])
    over(region)
    expect(arm).toHaveBeenLastCalledWith({ left: 120, top: 4, right: 800, bottom: 32 })
    // Before the system knows, Tauri's own handler still moves the window.
    expect(press()).toBe(true)
    answers.at(-1)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(press()).toBe(false)
    expect(press({ detail: 2 })).toBe(true)
    expect(press({ clientX: 810 })).toBe(true)
    expect(press({ clientY: 2 })).toBe(true)
    expect(press({ ctrlKey: true })).toBe(true)
    over(document.querySelector('#b')!)
    expect(arm).toHaveBeenLastCalledWith(undefined)
    expect(press()).toBe(true)
    // A late answer does not bring the old area back.
    over(region)
    over(document.querySelector('p')!)
    answers.at(-2)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(press()).toBe(true)
  } finally { document.removeEventListener('mousedown', tauri) }
})
