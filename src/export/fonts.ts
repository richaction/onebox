import { init, subset } from 'hb-subset-wasm'
import wasmUrl from 'hb-subset-wasm/hb-subset.wasm?url'
import faceUrl from './fonts/NotoSansSC.ttf?url'

let source: Promise<Uint8Array> | undefined
export async function exportFont(text: string, weight?: number) {
  source ??= Promise.all([fetch(wasmUrl).then(r => r.arrayBuffer()).then(bytes => init(bytes)), fetch(faceUrl).then(async response => {
    if (!response.ok) throw new Error('导出字库载入失败')
    return new Uint8Array(await response.arrayBuffer())
  })]).then(([, bytes]) => bytes).catch(error => { source = undefined; throw error })
  return subset(await source, { text: text + '0123456789☑☐•+-[]. ',
    variationAxes: weight ? { wght: weight } : undefined })
}
