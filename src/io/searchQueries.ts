import type { AiSession } from './aiSession'
import { ai } from './ai'
import { preferredModel, structuredTurn } from './structuredTurn'
import { SITES, type Site } from '../core/providers'

export type SearchPlan = Record<Site, string[]> & { mode: 'ai' | 'offline' | 'signedOut' }

export function needsSearchPlan(text: string) {
  return /[?？。！]|^请|帮我|^分析(?!师)|研究一下|调查|想了解|如何|怎么|为什么|是否|哪[些里个]|什么|影响|有何|区别|对比|原因|能否|有没有|值不值|吗$|^(?:please|help|why|how|when|where|what|who|can|is|are|do|does|compare|analy[sz]e|explain|research)\b/i.test(text)
    || text.split(/\s+/).length >= 5 || (/\p{Script=Han}/u.test(text) && text.length >= 14)
}

function terms(values: unknown) {
  if (!Array.isArray(values)) return []
  const queries = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || /https?:|[<>:\n\r]|^\s*(请帮|帮我)/i.test(value)) continue
    const term = value.trim().replace(/\s+/g, ' ')
    if (term.length <= 90 && /[\p{L}\p{N}]/u.test(term)) queries.add(term)
    if (queries.size === 2) break
  }
  return [...queries]
}

export async function planSearch(question: string, signal: AbortSignal, session?: AiSession): Promise<SearchPlan> {
  const plain = question.replace(/^(?:请你?|帮我|给我|麻烦|分析(?!师)|一下|研究(?!生)|搜索|调查|了解|查一查|查下|[:：，,\s])+/u, '')
    .replace(/^(?:(?:please|help me|analy[sz]e|research|explain)\s+)+/i, '').replace(/[?？。]+$/, '').trim() || question
  // Providers without a dedicated planner can already use the cleaned keyword.
  const generic = Object.fromEntries(SITES.map(site => [site, [plain]])) as Record<Site, string[]>
  const fallback = (mode: 'offline' | 'signedOut'): SearchPlan => ({ mode, ...generic })
  const task = new AbortController()
  const abort = () => task.abort()
  const deadline = Promise.withResolvers<never>()
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, { once: true })
  task.signal.addEventListener('abort', () => deadline.reject(task.signal.reason), { once: true })
  const timer = setTimeout(abort, 10000)
  try {
    if (!await Promise.race([session ? session.check() : ai.account(), deadline.promise])) return fallback('signedOut')
    task.signal.throwIfAborted()
    const response = await Promise.race([
      structuredTurn<{ xQueries: string[]; zhihuQueries: string[] }>('queries',
        JSON.stringify({ question }), preferredModel(), task.signal),
      deadline.promise,
    ])
    const x = terms(response.xQueries)
    const zhihu = terms(response.zhihuQueries)
    if (x.length && zhihu.length) return { mode: 'ai', ...generic, x, zhihu }
    return fallback('offline')
  } catch (error) {
    signal.throwIfAborted()
    session?.report(error)
    return fallback('offline')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
