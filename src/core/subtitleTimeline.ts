import { t } from '../i18n'
export type Word = { text: string; start: number; end: number }
export type Cue = { start: number; end: number; en: string; zh: string }
export type Language = 'en' | 'zh'
export type Track = { language: Language; cues: Cue[] }

export function activeCue(cues: Cue[], seconds: number) {
  let low = 0, high = cues.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (cues[mid].start <= seconds) low = mid + 1
    else high = mid
  }
  const cue = cues[low - 1]
  return cue && seconds < cue.end ? cue : undefined
}

function languageOf(text: string): Language {
  const chinese = text.match(/\p{Script=Han}/gu)?.length ?? 0
  return chinese > (text.match(/[a-z]/gi)?.length ?? 0) / 3 ? 'zh' : 'en'
}

function track(words: Word[]): Track {
  const language = languageOf(words.map(w => w.text).join(''))
  const cues: Cue[] = []
  for (const { start, end, text } of words) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !text.trim() || end <= start) continue
    const last = cues.at(-1)
    if (last && start <= last.start) continue
    if (last && start < last.end) last.end = start
    cues.push({ start, end, en: '', zh: '', [language]: text.trim() })
  }
  if (!cues.length) throw new Error(t('No usable captions found'))
  return { language, cues }
}

// Word times are anchored to the audio. Only ever break at word boundaries.
export function segmentWords(words: Word[]): Track {
  const lines: Word[] = []
  const width = (text: string) => text.replace(/\p{Script=Han}/gu, 'aa').length
  const sentence: Word[] = []
  function flush() {
    while (sentence.length) {
      const first = sentence[0]
      let size = 0, count = 0, split = 0, best = -Infinity
      for (const word of sentence) {
        const nextSize = size + width(word.text)
        if (count && (nextSize > 64 || word.end - first.start > 5.5)) break
        if (count && size > 15) {
          const punctuation = /[,，;；:]$/u.test(sentence[count - 1].text.trim())
          const conjunction = /^(and|but|then|with|so|or|because)\b/i.test(word.text.trim())
          const score = (punctuation ? 24 : conjunction ? 16 : 0) - Math.abs(size - 38)
          if (score > best) { best = score; split = count }
        }
        size = nextSize
        count++
      }
      const group = sentence.splice(0, count === sentence.length ? count : split || count)
      lines.push({ text: group.map(w => w.text).join(''), start: first.start, end: group.at(-1)!.end })
    }
  }
  for (const word of words) {
    if (!word.text.trim()) continue
    const prev = sentence.at(-1)
    if (prev && word.start - prev.end >= .55) {
      // A short unstressed word may have been attached to the preceding sentence's tail.
      if (sentence.length === 1 && prev.end - prev.start < .15 && /^(can|could|the|a|and|to|if)$/i.test(prev.text.trim())) {
        sentence[0] = { ...prev, start: Math.max(prev.start, word.start - .14), end: word.start }
      } else flush()
    }
    sentence.push(word)
    if (/[。！？.!?]$/u.test(word.text.trim())) flush()
  }
  flush()
  for (const [i, item] of lines.entries()) {
    item.end = Math.min(lines[i + 1]?.start ?? Infinity, Math.max(item.end + .12, item.start + .7))
  }
  return track(lines)
}

export function parseSubtitle(source: string): Track {
  const time = (stamp: string) => stamp.replace(',', '.').split(':').reduce((s, n) => s * 60 + Number(n), 0)
  const lines: Word[] = []
  const pairs: Cue[] = []
  for (const block of source.replaceAll('\r', '').split(/\n[ \t]*\n/)) {
    const match = block.match(/^((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}[.,]\d{3})[^\n]*\n([\s\S]+)/m)
    if (!match) continue
    const start = time(match[1]), end = time(match[2])
    const parts = match[3].replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      .trim().split('\n').map(t => t.trim())
    lines.push({ start, end, text: parts.join(' ') })
    if (parts.length === 2 && languageOf(parts[0]) !== languageOf(parts[1])) {
      const [zh, en] = languageOf(parts[0]) === 'zh' ? parts : parts.reverse()
      pairs.push({ start, end, zh, en })
    }
  }
  const parsed = track(lines)
  if (pairs.length === lines.length && parsed.cues.length === lines.length) {
    return { language: 'en', cues: parsed.cues.map(({ start, end }, i) => ({ ...pairs[i], start, end })) }
  }
  return parsed
}

export function subtitleVtt(cues: Cue[]) {
  function stamp(seconds: number) {
    const ms = Math.round(seconds * 1000)
    const two = (n: number) => String(Math.floor(n)).padStart(2, '0')
    return two(ms / 3600000) + ':' + two(ms / 60000 % 60) + ':' + two(ms / 1000 % 60) + '.' + String(ms % 1000).padStart(3, '0')
  }
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return 'WEBVTT\n\n' + cues.map(cue => stamp(cue.start) + ' --> ' + stamp(cue.end) + '\n' +
    [cue.zh, cue.en].filter(Boolean).map(escape).join('\n')).join('\n\n') + '\n'
}
