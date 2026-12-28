import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import { defineConfig, send } from 'vite'
import type { Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'
import { codeLanguageIds } from './src/core/codeLanguages.ts'
import { developmentBridge } from './scripts/dev-bridge.mjs'
import pkg from './package.json' with { type: 'json' }

const previewDir = `node_modules/.onebox-preview/${pkg.dependencies['@file-viewer/web-full']}`

// The viewer plugin serves manifests, vendor files and WASM in dev, but
// the classic scripts also need to be served unchanged outside public/.
function servePreviewScripts(): Plugin {
  return {
    name: 'onebox-serve-preview-scripts',
    configureServer({ config, middlewares }) {
      const directory = resolve(config.root, previewDir, 'file-viewer')
      middlewares.use('/file-viewer', (req, res, next) => {
        const path = req.url?.split('?')[0]
        if (!path || !/^\/(?:flyfish-file-viewer-web-full\.iife|renderers\/(?:assets\/)?[\w.-]+)\.js$/u.test(path)) return next()
        // The 'js' alias would append large inline source maps to these bundles.
        readFile(resolve(directory, path.slice(1)))
          .then(script => send(req, res, script, 'text/javascript', {}))
          .catch(next)
      })
    },
  }
}

// KaTeX lists every font again as WOFF and TTF, for browsers older than any this app runs in.
function trimFormulaFonts(): Plugin {
  return {
    name: 'onebox-trim-formula-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (/\/katex\/dist\/katex(?:\.min)?\.css(?:\?|$)/u.test(id)) return { code: code.replace(/,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\([^)]+\)/gu, ''), map: null }
    },
  }
}

function trimPreviewAssets(): Plugin {
  let previewAssets: string
  return {
    name: 'onebox-trim-preview-assets',
    apply: 'build',
    configResolved({ root, build }) {
      previewAssets = resolve(root, build.outDir, 'file-viewer')
    },
    async writeBundle() {
      // Older dev builds left generated assets in public/. Vite copies those
      // before the viewer's closeBundle hook, which rejects mismatched versions.
      const manifest = resolve(previewAssets, 'flyfish-viewer-manifest.json')
      const previous = await readFile(manifest, 'utf8').catch(() => undefined)
      if (previous && JSON.parse(previous).name === '@file-viewer/web-full') {
        await rm(previewAssets, { recursive: true, force: true })
      }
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
  plugins: [
    solid(), developmentBridge(), trimFormulaFonts(),
    fileViewerRenderers({
      inject: false,
      copyAssets: { publicDir: previewDir },
    }),
    servePreviewScripts(),
    trimPreviewAssets(),
  ],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/public/file-viewer/**', '**/src-tauri/**'] } },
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
})
