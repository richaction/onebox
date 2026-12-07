import { highlightCode } from './codeTokens'
import type { CodeLanguage } from './codeLanguages'

self.onmessage = async ({ data }: MessageEvent<{ language?: CodeLanguage; text: string }>) => {
  self.postMessage(await highlightCode(data))
}
