import { createSignal, Show } from 'solid-js'
import type { Source } from '../core/reader'
import { locale } from '../i18n'

export const number = (value: number) => value.toLocaleString(locale)
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
const day = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
export const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60000)
  return minutes < 60 ? relative.format(-Math.max(0, minutes), 'minute') : minutes < 24 * 60 ? relative.format(-Math.round(minutes / 60), 'hour')
    : minutes < 7 * 24 * 60 ? relative.format(-Math.round(minutes / 1440), 'day') : day.format(at)
}
const drawings = {
  refresh: 'M13.200 8a5.200 5.200 0 1 1-1.600-3.750M13.200 2.400v2.800h-2.800',
  note: 'M4 2.6h8v11l-4-2.8-4 2.8Z',
  talk: 'M2.6 3.4h10.8v7.4H7.6l-3 2.6v-2.6h-2Z',
  spark: 'M7 2.6c.5 3 1.5 4 4.4 4.5C8.500 7.600 7.500 8.600 7 11.600 6.500 8.600 5.500 7.600 2.600 7.100 5.500 6.600 6.500 5.600 7 2.600ZM12.200 10.200c.2 1.100.6 1.500 1.700 1.700-1.100.2-1.500.6-1.700 1.700-.2-1.100-.6-1.500-1.700-1.700 1.100-.2 1.500-.6 1.700-1.700Z',
  person: 'M8 7.600a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5ZM3.400 13.200c.3-2.300 2-3.600 4.600-3.600s4.300 1.300 4.600 3.600Z',
  check: 'M3.4 8.4l3 3 6.2-6.6',
  plus: 'M8 3.300v9.400M3.300 8h9.400',
  time: 'M8 13.800A5.800 5.800 0 1 0 8 2.200a5.800 5.800 0 0 0 0 11.600ZM8 4.900V8l2.100 1.400',
}
export const Glyph = (props: { name: keyof typeof drawings; filled?: boolean }) =>
  <svg width="16" height="16" viewBox="0 0 16 16" fill={props.filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={drawings[props.name]} /></svg>

/** The picture of a source, or the first letter of its name. */
export function Icon(props: { source: Pick<Source, 'id' | 'url' | 'name' | 'icon'> }) {
  const [broken, setBroken] = createSignal('')
  /** Sites whose color everyone knows, for when their icon cannot be had. */
  const known = () => /^(?:rsshub:\/\/zhihu\/|https?:\/\/(?:[\w-]+\.)*zhihu\.com\/)/.test(props.source.url) ? '#1772f6' : undefined
  const hue = () => [...props.source.id].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 360, 7)
  return <span class="reader-icon" aria-hidden="true">
    <Show when={props.source.icon && broken() !== props.source.icon ? props.source.icon : undefined}
      fallback={<i style={{ background: known() ?? `hsl(${hue()} 45% 48%)` }}>{[...props.source.name.trim()][0]?.toUpperCase() ?? '·'}</i>}>
      {icon => <img src={icon()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(icon())} />}
    </Show>
  </span>
}
