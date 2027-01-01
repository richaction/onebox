import { isSealed } from '../core/sealedNote'
import { isVideoFile } from '../core/video'
import { isImagePreview } from './previewImage'

const paths = {
  folder: 'M1.5 5.5V4a1.5 1.5 0 0 1 1.5-1.5h2.5L7 4h6a1.5 1.5 0 0 1 1.5 1.5V12a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12z M1.5 6h13',
  'folder-open': 'M1.5 12.5V4a1.5 1.5 0 0 1 1.5-1.5h2.5L7 4h5a1.5 1.5 0 0 1 1.5 1.5 M1.5 12.5 3 7.5a1.4 1.4 0 0 1 1.3-1h9.5a1 1 0 0 1 1 1.3l-1.3 4.4a1.8 1.8 0 0 1-1.7 1.3H2.4a.9.9 0 0 1-.9-1z',
  image: 'M3 2.5h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z M2.5 11l3.2-3 3 2.6 2.5-3 2.4 2.4 M9 5.3h.01',
  video: 'M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M6.5 5.5l4 2.5-4 2.5z',
  audio: 'M6 11.5V4l7-1.5V10 M6 6.5l7-1.5 M6 11.5c0 1-1 1.8-2.2 1.8S2 12.8 2 12s1-1.8 2.2-1.8S6 10.7 6 11.5z M13 10c0 1-1 1.8-2.2 1.8S9 11.3 9 10.5s1-1.8 2.2-1.8S13 9.2 13 10z',
  pdf: 'M3 2.5h6l4 4V13a.8.8 0 0 1-.8.8H3.8A.8.8 0 0 1 3 13z M9 2.5v4h4 M5.1 11.7c2.1-.7 3.1-2 3.5-3.8.3 1.4 1 2.4 2.4 3.1-2-.3-3.9-.1-5.9.7z',
  document: 'M4 2.5h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z M5.5 6h5 M5.5 9.5H9',
  spreadsheet: 'M3 2.5h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z M2 6h12 M2 9.8h12 M7 6v7.5',
  slides: 'M2.5 3h11v8h-11z M8 11v3 M6 14h4 M5 8.5l2-2 2 1 2-2',
  archive: 'M3 2.5h10v11H3z M8 3.5h1 M7 5.5h1 M8 7.5h1 M7 9.5h1 M7 11.5h2',
  code: 'M5 5 2 8l3 3 M11 5l3 3-3 3 M9.5 3.5l-3 9',
  lock: 'M4 7h8a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z M5.2 7V5.3a2.8 2.8 0 0 1 5.6 0V7 M8 9.6v1.4',
  'lock-open': 'M4 7h8a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z M5.2 7V4.6a2.8 2.8 0 0 1 5.3-1.200 M8 9.6v1.4',
  gallery: 'M3.3 2.5h2.900a.8.8 0 0 1 .8.8v2.900a.8.8 0 0 1-.8.8H3.300a.8.8 0 0 1-.8-.8V3.300a.8.8 0 0 1 .8-.8z M9.800 2.5h2.900a.8.8 0 0 1 .8.8v2.900a.8.8 0 0 1-.8.8H9.800a.8.8 0 0 1-.8-.8V3.300a.8.8 0 0 1 .8-.8z M3.300 9h2.900a.8.8 0 0 1 .8.8v2.900a.8.8 0 0 1-.8.8H3.300a.8.8 0 0 1-.8-.8V9.800a.8.8 0 0 1 .8-.8z M9.800 9h2.900a.8.8 0 0 1 .8.8v2.900a.8.8 0 0 1-.8.8H9.800a.8.8 0 0 1-.8-.8V9.800a.8.8 0 0 1 .8-.8z',
  file: 'M3.5 2.5H9l3.5 3.5v7a.8.8 0 0 1-.8.8H4.3a.8.8 0 0 1-.8-.8z M9 2.5V6h3.5',
}

function fileKind(name: string): keyof typeof paths {
  // An encrypted note is a note like any other. Its lock stands beside its name.
  if (isSealed(name)) return 'document'
  if (isImagePreview(name) || /\.(apng|psd)$/iu.test(name)) return 'image'
  if (isVideoFile(name)) return 'video'
  if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|aiff|wma|midi?)$/iu.test(name)) return 'audio'
  if (/\.pdf$/iu.test(name)) return 'pdf'
  if (/\.(csv|tsv|xls[xmb]?|ods|numbers)$/iu.test(name)) return 'spreadsheet'
  if (/\.(pptx?|odp|key)$/iu.test(name)) return 'slides'
  if (/\.(zip|rar|7z|tar|gz|bz2|xz|tgz|tbz2|txz|zst)$/iu.test(name)) return 'archive'
  if (/\.(md|markdown|txt|log|rtf|docx?|odt|pages)$/iu.test(name)) return 'document'
  if (/\.(js|jsx|mjs|cjs|ts|tsx|css|scss|html?|jsonc?|xml|ya?ml|toml|sh|py|rs|go|java|swift|sql|c|cpp|h|hpp)$/iu.test(name)) return 'code'
  return 'file'
}

export default function WorkspaceEntryIcon(props: { name?: string; directory?: boolean; open?: boolean
  /** The lock of an encrypted note instead of an icon for the file. `open` while the note can be read. */
  lock?: boolean
  /** The mark of a note in gallery mode. */
  gallery?: boolean }) {
  const kind = () => props.gallery ? 'gallery' : props.lock ? (props.open ? 'lock-open' : 'lock') : props.directory ? (props.open ? 'folder-open' : 'folder') : fileKind(props.name ?? '')
  return (
    <svg class="workspace-entry-icon" data-file-icon={kind()} aria-hidden="true"
      viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25"
      stroke-linecap="round" stroke-linejoin="round">
      <path d={paths[kind()]} />
    </svg>
  )
}
