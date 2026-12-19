import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'
import { codeLanguageIds } from './src/core/codeLanguages.ts'
import { developmentBridge } from './scripts/dev-bridge.mjs'

function trimPreviewAssets(): Plugin {
  let previewAssets: string
  return {
    name: 'onebox-trim-preview-assets',
    apply: 'build',
    configResolved({ root, build }) {
      previewAssets = resolve(root, build.outDir, 'file-viewer')
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        // Flyfish copies its full offline asset set before this hook.
        // Keep the full offline manifest for the presentation renderer, without pretty-print whitespace.
        const manifest = resolve(previewAssets, 'flyfish-viewer-assets.json')
        await writeFile(manifest, JSON.stringify(JSON.parse(await readFile(manifest, 'utf8'))))
        const unused = [
          'vendor/design', 'wasm/typst', 'renderers/typst.iife.js', 'vendor/drawio',
          // preview-frame.html loads the IIFE entry and its versioned CAD runtime.
          'index.d.ts', 'iife.d.ts', 'global.d.ts', 'asset-pack-base.d.ts', 'controller-options.d.ts',
          'index.js', 'iife.js', 'global.js', 'asset-pack-base.js', 'controller-options.js',
          'flyfish-file-viewer-web-full.amd.js', 'wasm/cad/0.8.0',
          'wasm/cad/libredwg-web.wasm', 'wasm/cad/libredwg-web.js',
          'wasm/cad/dwg-worker.js', 'wasm/cad/dwfv-render.wasm',
        ]
        await Promise.all(unused.map(path => rm(resolve(previewAssets, path), { recursive: true, force: true })))
      },
    },
  }
}

export default defineConfig({
  plugins: [solid(), developmentBridge(), fileViewerRenderers({ inject: false, copyAssets: true }), trimPreviewAssets()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/public/file-viewer/**'] } },
  build: {
    target: 'esnext',
    license: true,
    rolldownOptions: {
      input: { main: 'index.html', preview: 'preview-frame.html' },
      output: {
        codeSplitting: {
          groups: [
            { name: 'prosemirror', test: /\/node_modules\/prosemirror-[^/]+\// },
            { name: 'chart-core', test: /\/node_modules\/echarts\/lib\/core\//, priority: 1 },
            { name: 'chart-series', test: /\/node_modules\/echarts\/lib\/chart\// },
          ],
        },
      },
    },
  },
  worker: { format: 'es' },
  optimizeDeps: {
    entries: ['index.html'],
    include: ['lowlight', 'mathlive/ssr', 'yaml', ...codeLanguageIds.map((id) => `highlight.js/lib/languages/${id}`)],
  },
  test: { environment: 'happy-dom', setupFiles: ['./tests/setup.ts'], globals: false, include: ['tests/**/*.test.ts'] },
})
