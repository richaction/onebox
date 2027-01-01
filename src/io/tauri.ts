import { t } from '../i18n'
import type { VideoAttachment } from '../core/video'
import type { XArticle } from '../core/xArticle'
import { Channel, convertFileSrc, Resource } from '@tauri-apps/api/core'
import { invoke } from './invoke'
import type { JSONContent } from '@tiptap/core'
import type { ImageReferences, MediaResource, RelativeReference } from '../core/attachmentLinks'
import type { WebLinkPreview } from '../core/footnoteNavigation'
import type { FileSystem } from './types'

export const tauriFileSystem: FileSystem = {
  readText: (path) => invoke<string>('read_text', { path }),
  writeText: (path, content) => invoke<void>('write_text', { path, content }),
}

interface DocumentStart {
  id: number
  blocks: JSONContent[]
  total: number
  readonly: boolean
  /** Content hash of the file as read. */
  version: string
  /** Set when the file opens in gallery mode. */
  gallery?: 'portrait' | 'rows' | null
}

/** Thrown by `write` when the file no longer holds the expected version. */
export class ChangedOnDisk extends Error {}

export const desktopDocuments = {
  open: (path: string) => invoke<DocumentStart>('open_document', { path }),
  /** Writes only if the file still has `expected`; resolves to the new version. */
  async write(path: string, content: string, expected?: string) {
    try {
      return await invoke<string>('write_document', { path, content, expected: expected ?? null })
    } catch (error) {
      if (error === 'changed on disk') throw new ChangedOnDisk()
      throw error
    }
  },
  /** The file's current version, or null if it was removed. */
  version: (path: string) => invoke<string | null>('document_version', { path }),
  next: (id: number, limit: number) => invoke<JSONContent[]>('document_batch', { id, limit }),
  release: (id: number) => invoke<void>('release_document', { id }),
}

export interface Attachment {
  href: string
  name: string
  image: boolean
}

interface TransferPlan {
  rewrites: Record<string, string>
  assets: { source: string; name: string; hash: string }[]
  source_hash: string
}

export interface WorkspaceEntry {
  path: string
  name: string
  directory: boolean
  markdown: boolean
  accessible?: boolean
  /** The note opens in gallery mode. Not known of an encrypted one. */
  gallery?: boolean
}

export interface WorkspaceRoot {
  folders?: string[]
  root: string
  entries: WorkspaceEntry[]
}

export function workspaceFolderFor(workspace: WorkspaceRoot | undefined, path: string) {
  if (!workspace) return
  return [workspace.root, ...(workspace.folders ?? [])].find(folder => {
    const separator = folder.startsWith('/') ? '/' : '\\'
    return path === folder || path.startsWith(folder.endsWith(separator) ? folder : folder + separator)
  })
}

export type PreviewEntry = WorkspaceEntry & { workspaceRoot?: string }

export interface WorkspaceWatchEvent {
  paths: string[]
  type: string | Record<string, unknown>
}

export interface FileApplications {
  items: { path: string; name: string; default: boolean }[]
  defaultIcon: string | null
}

export const desktopWorkspace = {
  checkAssets: () => invoke<boolean>('check_workspace_assets'),
  trashUnused: () => invoke<{ removed: string[]; error: string | null }>('trash_unused_assets'),
  selectRoot: (path: string) => invoke<WorkspaceRoot>('select_workspace_root', { path }),
  restoreRoot: () => invoke<WorkspaceRoot | null>('restore_workspace_root'),
  updateFolder: (root: string, path: string, remove: boolean) =>
    invoke<WorkspaceRoot | null>('update_workspace_folder', { root, path, remove }),
  /** Renames a root folder on disk; the workspace follows it. */
  renameRoot: (root: string, folder: string, name: string, activeDocument: string | null) =>
    invoke<{ workspace: WorkspaceRoot | null; destination: string; activeDocument: string | null }>('rename_workspace_root', {
      root, folder, name, activeDocument,
    }),
  droppedDirectories: (paths: string[]) => invoke<string[]>('dropped_workspace_directories', { paths }),
  clearRoot: () => invoke<void>('clear_workspace_root'),
  create: (root: string, folder: string, name: string, directory: boolean) =>
    invoke<WorkspaceEntry>('create_workspace_entry', { root, folder, name, directory }),
  trash: (root: string, path: string) => invoke<void>('trash_workspace_entry', { root, path }),
  importFiles: (root: string, folder: string, paths: string[]) =>
    invoke<{ paths: string[]; failed: number }>('import_workspace_files', { root, folder, paths }),
  openAttachment: (root: string | undefined, path: string, application?: string) => invoke<void>('open_workspace_attachment', { root, path, application }),
  revealLocation: (root: string | undefined, path: string) => invoke<void>('reveal_workspace_location', { root, path }),
  fileApplications: (root: string | undefined, path: string, onList: (result: FileApplications) => void) =>
    invoke<Record<string, string>>('workspace_file_applications', { root, path, onList: new Channel(onList) }),
  preparePreview: (root: string | undefined, path: string) =>
    invoke<string>('workspace_preview', { root, path }),
  entries: (root: string, folder: string) =>
    invoke<WorkspaceEntry[]>('workspace_entries', { root, folder }),
  async watchDirectories(paths: string[], onEvent: (event: WorkspaceWatchEvent) => void) {
    const id = await invoke<number>('plugin:fs|watch', {
      paths, options: { delayMs: 75 }, onEvent: new Channel(onEvent),
    })
    const watcher = new Resource(id)
    return () => watcher.close()
  },
  rename: (root: string | undefined, source: string, stem: string, activeDocument: string | null) =>
    invoke<{ destination: string; activeDocument: string | null; activeDocumentChanged: boolean }>('rename_workspace_entry', {
      root, source, stem, activeDocument,
    }),
  copy: (root: string, source: string, target: string) =>
    invoke<string>('copy_workspace_file', { root, source, target }),
  copyToClipboard: (root: string, sources: string[]) =>
    invoke<number>('copy_workspace_file_to_clipboard', { root, sources }),
  pasteFromClipboard: (root: string, folder: string, localChangeCount?: number) =>
    invoke<{ paths: string[]; failed: number } | null>('paste_workspace_clipboard', { root, folder, localChangeCount }),
  move: (root: string, sources: string[], target: string, activeDocument: string | null) =>
    invoke<{ destinations: string[]; activeDocument: string | null }>('move_workspace_entry', {
      root, sources, target, activeDocument,
    }),
}

const imageMimes: Readonly<Record<string, string>> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
}

/** Progress of the image picking tray, one event per resolved, downloaded or failed image. */
export type StageEvent =
  | { type: 'total'; count: number }
  | { type: 'item'; index: number; path: string; bytes: number }
  | { type: 'failed'; index: number; error: string }

/** `step` is [done, total] when a multi-file job moves to its next file. */
export interface DownloadProgress { bytes: number; total?: number; step?: [number, number] }
/** `side` is the 720 of 720p. `usual` is the one taken when nothing is chosen. */
export interface VideoChoices { wide: boolean; sizes: { side: number; bytes: number }[]; usual: number | null }

/** What is known about an image or video file. Sizes in pixels are as it is seen. */
export interface MediaDetails {
  name: string; path: string; bytes: number; created?: number | null; width?: number | null; height?: number | null
  fps?: number | null; duration?: number | null; video?: string | null; audio?: string | null
}

export type GalleryPictures = { count: number; pictures: { href: string; video: boolean }[] }
export const desktopAttachments = {
  mediaDetails: (document: string, { href, kind }: MediaResource) => invoke<MediaDetails>('media_details', { document, href, kind }),
  copyMedia: (document: string, { href, kind }: MediaResource) =>
    invoke<number>('copy_media_to_clipboard', { document, href, kind }),
  clipboardStamp: () => invoke<number>('clipboard_stamp'),
  clipboardPaths: () => invoke<string[]>('clipboard_paths'),
  async copyImage(image: Blob) {
    await invoke<void>('copy_image_to_clipboard', new Uint8Array(await image.arrayBuffer()))
  },
  /** Imports a local video; formats WebKit cannot play are converted to MP4, reporting progress 0–1. */
  localVideo: (document: string, source: string, id: string, onProgress: (fraction: number) => void = () => {}) =>
    invoke<VideoAttachment>('import_video', { document, source, id, updates: new Channel(onProgress) }),
  downloadVideo: (document: string, text: string, id: string, onProgress: (progress: DownloadProgress) => void, side?: number) =>
    invoke<VideoAttachment>('download_video', { document, text, side, id, updates: new Channel(onProgress) }),
  downloadImages: (document: string, text: string, id: string, onProgress: (progress: DownloadProgress) => void, references: ImageReferences) =>
    invoke<Attachment[]>('download_images', { document, text, id, references, updates: new Channel(onProgress) }),
  downloadXArticle: (document: string, text: string, id: string, onProgress: (progress: DownloadProgress) => void, references: ImageReferences) =>
    invoke<XArticle>('download_x_article', { document, text, id, references, updates: new Channel(onProgress) }),
  videoChoices: (text: string) => invoke<VideoChoices>('video_choices', { text }),
  videoCover: (text: string) => invoke<string | null>('video_cover', { text }),
  /** Photo count of an X post link, or null for other links. `selected` is the `/photo/n` number. */
  xPostPhotos: (text: string) => invoke<{ total: number; selected: number | null; initialIndex: number | null; thumbnail?: string | null } | null>('x_post_photos', { text }),
  /** Downloads a link's images into a private staging folder for the picking tray; resolves to the count. */
  stageImages: (text: string, id: string, all: boolean, onEvent: (event: StageEvent) => void) =>
    invoke<number>('stage_images', { text, id, all, updates: new Channel(onEvent) }),
  retryStaged: (id: string, index: number) => invoke<StageEvent>('retry_staged', { id, index }),
  /** Moves the picked images, in order, into the document's assets; the rest of the stage is deleted. */
  commitStaged: (document: string, id: string, picks: number[], references: ImageReferences) =>
    invoke<Attachment[]>('commit_staged', { document, id, picks, references }),
  discardStaged: (id: string) => invoke<void>('discard_staged', { id }),
  /** A webview URL for a staged image file. */
  stagedUrl: (path: string) => convertFileSrc(path),
  cancelMediaImport: (id: string) => invoke<void>('cancel_media_import', { id }),
  async videoUrl(document: string, href: string) {
    return convertFileSrc(await invoke<string>('video_asset_path', { document, href }))
  },
  checkImageBudget: (document: string, references: ImageReferences, additional: string[]) =>
    invoke<void>('check_image_budget', { document, references, additional }),
  import: (document: string, source: string, references: ImageReferences) =>
    invoke<Attachment>('import_attachment', { document, source, references }),
  async importFile(document: string, file: File, references: ImageReferences) {
    if ((file.type.startsWith('image/') || imageMimes[file.name.split('.').pop()?.toLowerCase() ?? '']) && file.size > 32 * 1024 * 1024) {
      throw new Error(t('Image exceeds 32 MiB. Reduce its size before inserting.'))
    }
    const metadata = new TextEncoder().encode(JSON.stringify(references))
    const bytes = new Uint8Array(metadata.byteLength + file.size)
    bytes.set(metadata)
    bytes.set(new Uint8Array(await file.arrayBuffer()), metadata.byteLength)
    const imageExtension = Object.keys(imageMimes).find((extension) => imageMimes[extension] === file.type)
    const hasImageExtension = !!imageMimes[file.name.split('.').at(-1)?.toLowerCase() ?? ''] && file.name.includes('.')
    const name = imageExtension && !hasImageExtension ? `${file.name || t('Image')}.${imageExtension}` : file.name
    return invoke<Attachment>('import_inline_attachment', bytes, {
      headers: {
        'x-onebox-document': encodeURIComponent(document),
        'x-onebox-filename': encodeURIComponent(name),
        'x-onebox-references-length': String(metadata.byteLength),
      },
    })
  },
  async readImage(document: string, href: string) {
    const pathname = decodeURIComponent(href.split(/[?#]/u, 1)[0])
    const mime = imageMimes[pathname.split('.').at(-1)?.toLowerCase() ?? '']
    if (!mime) throw new Error('Unsupported image type')
    const bytes = await invoke<ArrayBuffer>('read_image', { document, href })
    return new Blob([bytes], { type: mime })
  },
  /** The image for a gallery tile. Large photos come back smaller, as a JPEG or PNG. `still` gives a tiny one that does not move. */
  async readThumbnail(document: string, href: string, still = false) {
    const pathname = decodeURIComponent(href.split(/[?#]/u, 1)[0])
    const mime = imageMimes[pathname.split('.').at(-1)?.toLowerCase() ?? '']
    if (!mime) throw new Error('Unsupported image type')
    const bytes = await invoke<ArrayBuffer>('read_image_thumbnail', { document, href, still })
    const [first] = new Uint8Array(bytes, 0, Math.min(1, bytes.byteLength))
    return new Blob([bytes], { type: first === 0xff ? 'image/jpeg' : first === 0x89 ? 'image/png' : mime })
  },
  /** The first pictures of a gallery that lie beside it, and how many pictures and videos it has in all. */
  galleryPictures: (path: string) => invoke<GalleryPictures>('gallery_pictures', { path }),
  imageVersion: (document: string, href: string) => invoke<string>('image_version', { document, href }),
  open: (document: string, href: string) => invoke<string | null>('open_relative_attachment', { document, href }),
  previewTarget: (document: string, href: string) => invoke<string>('resolve_relative_preview', { document, href }),
  openWeb: (href: string) => invoke<void>('open_web_link', { href }),
  webPreview: (href: string) => invoke<WebLinkPreview>('web_link_preview', { href }),
  plan: (source: string, destination: string, refs: RelativeReference[]) =>
    invoke<TransferPlan>('plan_document_transfer', { source, destination, refs }),
  transfer: (source: string, destination: string, content: string, plan: TransferPlan, moveOriginal: boolean) =>
    invoke<void>('transfer_document', {
      source, destination, content, sourceHash: plan.source_hash, assets: plan.assets, moveOriginal,
    }),
}
