import type { JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { serializeMarkdownForFile } from './markdown'

// Keep one warm worker between autosaves. Concurrent saves own separate workers.
let idleWorker: Worker | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined

function releaseWorker(worker: Worker) {
  worker.onmessage = worker.onerror = null
  if (idleWorker) {
    worker.terminate()
    return
  }
  idleWorker = worker
  idleTimer = setTimeout(() => {
    worker.terminate()
    idleWorker = undefined
  }, 30_000)
}

export async function serializeDocument(doc: Node) {
  if (doc.content.size < 32_768 || typeof Worker === 'undefined') {
    return serializeMarkdownForFile(doc)
  }

  const worker = idleWorker ?? new Worker(new URL('./markdownWorker.ts', import.meta.url), { type: 'module' })
  idleWorker = undefined
  clearTimeout(idleTimer)
  let stopped = false
  const result = new Promise<string>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<{ text: string } | { error: string }>) => {
      stopped = true
      if ('error' in data) reject(new Error(data.error))
      else resolve(data.text)
    }
    worker.onerror = (error) => {
      stopped = true
      reject(new Error(error.message))
    }
  })
  // A worker can fail before the main thread has finished sending blocks.
  void result.catch(() => {})
  try {
    let index = 0
    while (index < doc.childCount && !stopped) {
      const batch: JSONContent[] = []
      let size = 0
      while (index < doc.childCount && batch.length < 640 && size < 65_536) {
        const block = doc.child(index++)
        batch.push(block.toJSON())
        size += block.nodeSize
      }
      worker.postMessage(batch)
      if (index < doc.childCount) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    if (!stopped) worker.postMessage({ attrs: doc.attrs })
    const text = await result
    releaseWorker(worker)
    return text
  } catch (error) {
    worker.terminate()
    throw error
  }
}
