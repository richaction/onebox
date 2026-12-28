import { afterEach, expect, it, vi } from 'vitest'
import type { MediaDetails } from '../src/io/tauri'
import { fileSize, showMediaDetails } from '../src/ui/mediaDetails'

afterEach(() => { document.body.replaceChildren() })
const rows = () => Object.fromEntries([...document.querySelectorAll('.media-details dt')].map(name => [name.textContent, name.nextElementSibling!.textContent]))
const clip: MediaDetails = { name: 'a.mp4', path: '/vault/assets/a.mp4', bytes: 82_000_000, created: new Date(2026, 11, 28, 20, 50).getTime(),
  width: 854, height: 480, fps: 30, duration: 899.5, video: 'h264', audio: 'aac' }

it('shows what a video file is made of, and where it is', async () => {
  const reveal = vi.fn().mockResolvedValue(undefined)
  showMediaDetails({ kind: 'video', href: 'assets/a.mp4' }, async () => clip, reveal)
  await vi.waitFor(() => expect(rows()['大小']).toBe('82 MB'))
  expect(rows()).toMatchObject({ 名称: 'a.mp4', 类型: 'MP4 视频', 分辨率: '854 × 480', 时长: '15:00', 帧率: '30 帧/秒', 编码: 'H.264 · AAC', 码率: '0.7 Mbps', 位置: '/vault/assets/a.mp4' })
  expect(rows()['创建时间']).toContain('2026')
  const dialog = document.querySelector('dialog')!
  ;[...dialog.querySelectorAll('button')].find(button => button.textContent === '打开文件位置')!.click()
  expect(reveal).toHaveBeenCalledWith('/vault/assets/a.mp4')
  await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull())
})

it('leaves out what an image does not have, and says when a file is gone', async () => {
  showMediaDetails({ kind: 'image', href: 'b.png' }, async () => ({ name: 'b.png', path: '/vault/b.png', bytes: 1530, width: 40, height: 30 }), vi.fn())
  await vi.waitFor(() => expect(rows()).toEqual({ 名称: 'b.png', 类型: 'PNG 图片', 大小: '1.5 KB', 分辨率: '40 × 30', 位置: '/vault/b.png' }))
  document.body.replaceChildren()
  showMediaDetails({ kind: 'video', href: 'gone.mp4' }, () => Promise.reject(new Error('missing')), vi.fn())
  await vi.waitFor(() => expect(document.querySelector('.media-details')!.textContent).toContain('文件不存在或无法读取'))
  expect(document.querySelector('.media-details')!.textContent).not.toContain('打开文件位置')
})

it('counts sizes like Finder', () => {
  expect([0, 999, 1000, 82_640_000, 1_330_000_000].map(fileSize)).toEqual(['0 B', '999 B', '1 KB', '82.6 MB', '1.33 GB'])
})
