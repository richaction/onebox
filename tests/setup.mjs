// Existing UI fixtures exercise the Simplified Chinese interface.
Object.defineProperty(navigator, 'language', { value: 'zh-CN', configurable: true })

import { plugin } from 'bun'
import { dirname, resolve } from 'node:path'
import { transform } from '@solidjs/compiler'

plugin({
  name: 'onebox-solid',
  setup(build) {
    // Use Solid's DOM runtime even when running a single file via plain bun test.
    build.onResolve({ filter: /^(solid-js|@solidjs\/web)$/ }, ({ path }) => {
      const manifest = require.resolve(path + '/package.json')
      const entry = require(manifest).exports['.'].browser.default
      return { path: resolve(dirname(manifest), entry) }
    })
    build.onLoad({ filter: /\.tsx$/ }, async ({ path }) => ({
      contents: transform(await Bun.file(path).text(), { filename: path, dev: true }).code,
      loader: 'ts',
    }))
  },
})

// Browsers queue selectionchange. happy-dom dispatches it synchronously,
// re-entering ProseMirror while it is still writing the DOM selection.
if (typeof document !== 'undefined') {
  const dispatch = document.dispatchEvent.bind(document)
  let pending = false
  document.dispatchEvent = event => {
    if (event.type !== 'selectionchange') return dispatch(event)
    if (!pending) {
      pending = true
      setTimeout(() => {
        pending = false
        dispatch(event)
      })
    }
    return true
  }
}
