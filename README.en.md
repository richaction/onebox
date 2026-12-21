# Onebox

[简体中文](README.md) · **English**

[![In development](https://img.shields.io/badge/status-in_development-B56A18?style=flat-square)](#project-status)
[![MIT license](https://img.shields.io/badge/license-MIT-2563EB?style=flat-square)](LICENSE)
[![Tauri 2](https://img.shields.io/badge/desktop-Tauri_2-16847E?style=flat-square&logo=tauri&logoColor=white)](#development)

Onebox is a desktop Markdown editor and local file workspace. Write notes, organize files, and preview PDFs, Office documents, images, and archives in one window. Notes are saved as `.md` or `.markdown` files on disk.

[Project status](#project-status) · [Features](#features) · [Screenshots](#screenshots) · [Quick start](#quick-start) · [Connect AI](#connect-ai) · [Development](#development)

![Onebox demo workspace with a file tree on the left and a Markdown table in the editor](docs/screenshots/editor-workspace-en.png)

## Project status

**The Markdown editor is about 70% complete.** This is an estimate of the editing experience. Writing, tables, code blocks, equations, and diagrams are available. Chinese IME input, trackpad text selection, fidelity when saving complex Markdown, and scrolling in long documents are still being refined.

## Features

### Interface language

Onebox follows your system language by default. Chinese locales use Simplified Chinese. All other locales use English. To override the default, open **Settings → General → Language**, choose **English** or **Simplified Chinese**, then click **Apply now**. Onebox saves the current document and reloads the interface. If you skip this step, the language changes on the next launch. Choose **Follow system** to restore automatic selection.

### Markdown editing

Open a `.md` or `.markdown` file and choose **Export** in the document header to save DOCX, standalone HTML, or A4 PDF. Exports include current edits, local images, and charts. HTML and DOCX embed a subset of the Chinese font. PDFs are typeset by the system web engine, so nothing extra is downloaded and export works offline.

- **Text and blocks.** Drag to select text. Type `/` or right-click to open the block menu for headings, tasks, quotes, code blocks, tables, and attachments. Edit table rows and columns, and use footnotes, nested lists, and common inline formatting.
- **Code blocks.** Hover over a code block to choose a language, copy the code, or continue writing below it. The language picker is searchable and the editor highlights the code as you work.
- **LaTeX equations.** Edit inline and standalone equations in place. Option-click to edit the LaTeX source. Right-click an equation and choose **Copy** to paste it as an image. Use the small copy button beside the equation to copy its LaTeX source. The repository includes examples of matrices, multiline derivations, piecewise functions, and equations mixed with prose.
- **Mermaid and ECharts.** Edit Mermaid source alongside a live preview. Onebox displays syntax diagnostics and keeps the last successful preview visible. Edit ECharts configurations and see the charts in the document. Select a chart and click it again for a larger preview.
- **Images, videos, and attachments.** Insert, drag in, or paste local attachments. In the image dialog, paste an HTTPS image URL or a public X post, then choose **Insert** to download the photos. For a post with several photos, insert just the linked one or choose to pick from all of them: every photo downloads to a staging area and appears as a thumbnail, you tick and reorder the ones to keep and insert them one per paragraph or as a grid, and the rest are discarded without touching `assets/`. Onebox uses the system HTTPS or SOCKS proxy for X requests on macOS. For public X Articles, long posts, photos, and videos, Onebox sends the post ID to FxTwitter first and tries X if needed. Standalone images default to 80% of the content width. Mermaid diagrams fit the available space. Drag an image edge to resize it and save its width with the document. Click an image to select it and click again to enlarge it. Insert and play local videos or videos from supported online links. Paste a public X video post or MP4 link in the video dialog, then choose **Insert** to download it for offline playback. A link ending in `/video/2` selects the second media item. Imported attachments live in an `assets/` directory next to the document and are referenced with relative paths.
- **Clean up unused attachments.** Right-click the `assets` folder beside a document and choose **Clean up unused attachments…**. Onebox checks Markdown and common text files across all open workspace roots. Only direct imports whose filenames match their content hashes are listed. Select files to move to the system Trash. Onebox rechecks references before moving them. Check for uses outside the workspace or in binary documents separately.
- **Keep the original link.** Paste an HTTPS URL in the video, image or article dialog and choose **Insert original link** to add a standard Markdown link without saving a local attachment.
- **Video playback.** Click the video to play or pause. Drag its edge to resize it in the document, even during playback.
- **Video subtitles.** Use **CC** to import SRT or WebVTT, switch between Chinese, English and bilingual captions, adjust timing or export WebVTT. “Generate bilingual captions · GPT” uses an installed local engine (Whisper first, then Qwen) and translates only the subtitle text using the AI sidebar’s ChatGPT login. Video and audio stay local.
- **Correct a subtitle.** Double-click a line to pause and edit it. For bilingual captions, choose “Retranslate line” to preview a GPT translation of just that line. Press Enter to save or Esc to cancel. Edits keep the original timing and leave Markdown unchanged. Other editors show a video link or linked poster. Keep `video.mp4.onebox-subtitles.json` beside the video when moving it.
- **Export a video on macOS.** Right-click the video and choose **Export**. If there are no captions, Onebox copies the original file without re-encoding. Otherwise, it creates an MP4 with matching black bars above and below the picture and burns the captions into the lower bar. Export uses the language and timing set in **CC**. With **CC** off, it includes all available languages. You can track progress or cancel on the video. The original video, editable captions and Markdown stay unchanged.
- **Subtitle plugins.** On Apple Silicon Macs, choose **CC → Local transcription · Whisper** for multilingual Whisper Small (about 198 MB installed) or **Local transcription · Qwen** for Qwen3-ASR with word alignment (about 4.5 GB). The first use asks before downloading and resumes recognition after installation. With neither installed, bilingual generation offers Whisper. Both engines run offline. You can edit the original captions before translating them.
- **Manage plugins.** Open **Settings → Plugins** to install, repair or remove either plugin independently. Closing settings keeps the job running. Removal keeps videos and captions. Onebox pins [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and its model in the app and verifies downloads against SHA-256 hashes. Qwen uses its own [signed release feed](scripts/subtitles/qwen.json).
- **Import X Articles.** Right-click in the body or type `/`, choose **Insert → Article**, paste the link of a public post that shares an X Article (`…/status/…`), and click Insert. The title, formatting, lists, quotes, code, formulas and every image are inserted at the cursor, with images saved to `assets/`. One undo removes the whole article. This also imports long posts, preserving the source, publication date, paragraphs, and photos.
- **Media context menus.** Right-click an image or video to open its source or remove it from the document. Local source files stay on disk, and you can undo the edit. On macOS, images copy as image data and videos copy as files. Clicking the space to the right of a standalone image or video releases editor focus in place.
- **Select, delete, and copy previews.** Click an image, video, Mermaid diagram, or ECharts chart to select it, then press Delete to remove it. The right-click menu also supports removal. Right-click a Mermaid diagram or ECharts chart and choose **Copy** to paste its rendered image into another app. The small copy button copies the Mermaid source or ECharts configuration.
- **Local saving.** Existing documents autosave and can be saved as a new file. Onebox opens documents in read-only mode when it encounters syntax it cannot safely write back. Long documents load in batches and render around the viewport. The repository includes test documents with 100,000 and 1,000,000 characters.

### Gallery mode

Right-click in the document and choose **Gallery mode**, or press ⌘⇧G. Images and videos appear in separate sections of one gallery, each in document order. This leaves the Markdown order unchanged. Other editors can open videos through a linked poster or a text link.

Use **＋ Add video** or paste a supported video link. For X and Douyin posts, Onebox tries to show a cover before downloading the video. Direct video files have no automatic preview. Click a video card to play it and press Esc to return.

![Gallery mode: the gallery sample in portrait tiles, grouped under Nebulae and Earth and Auroras, with the gallery controls in the title bar](docs/screenshots/gallery-mode-en.jpg)

- **Two layouts.** Portrait tiles, the default, crop every image to the same 3:4 upright frame, which suits portraits and phone photos; proportional rows keep each image's aspect ratio at a common row height. Choose small, medium or large tiles.
- **Document order.** Headings become section titles and paragraphs become captions. Tables, code and other blocks show as a card that takes you to that spot in the editor.
- **Browse and organize.** Click an image for the same enlarged preview as in the editor and page with ← / →. Drag to reorder, press Delete to remove, right-click to edit a caption, and use **＋ Add images** to pick photos from a link. Every change can be undone and saves automatically.
- **Copy and paste.** Press ⌘V (Ctrl+V on Windows and Linux) to append clipboard images in order. Onebox stores them in `assets/`. On macOS, right-click a tile and choose **Copy image** or press ⌘C in the enlarged preview to copy the current image.
- **Other editors are unaffected.** Gallery mode only writes a `<!--onebox:gallery-->` comment on the first line. Renderers that allow HTML, such as GitHub, Typora and Obsidian, show nothing for it, so the file stays an ordinary Markdown document with its images in order. A renderer with raw HTML switched off shows that line as text.

The repository includes a [gallery mode sample](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/%E7%94%BB%E5%BB%8A%E6%A8%A1%E5%BC%8F%E6%A0%B7%E5%BC%A0.md) with images from the NASA Image Library (public domain).

### File workspace

- **Manage a local folder.** Create, rename, drag, copy, cut, and paste files and folders in the workspace tree. File selections persist as folders expand or collapse.
- **Work with multiple files.** Shift-click to select a range, or Ctrl-click or ⌘-click to select individual files. The selection preview lists the files and shows image thumbnails. From there you can copy or cut the selection, or open a single file preview.
- **Copy and paste with Finder.** On macOS, copy and paste files or folders between Finder and the Onebox workspace tree. After cutting in Onebox, use ⌥⌘V in Finder to move the items. Copying into a folder with a name conflict creates a numbered copy.
- **Keep links valid when moving documents.** When you move Markdown files within a workspace, Onebox can move eligible local attachments with the document and update their relative links.

### Local file previews

Click a file to preview it in Onebox, or choose **Open With** to use a system app. Previews render locally with resources bundled with the app.

| Type | What you can do |
| --- | --- |
| PDF | Scroll continuously, resize the outline pane, and jump to pages from the outline |
| Office | Preview common legacy and current Word, Excel, and PowerPoint formats and switch Excel worksheets |
| Images | View PNG, JPEG, GIF, WebP, AVIF, SVG, TIFF, and more. Rotate, zoom, pan, and fit images to the window |
| Text, audio, and video | Preview UTF-8, UTF-16, and GB18030 text and play media such as MP4 and WAV |
| Archives | Browse ZIP, TAR.GZ, and 7Z archives, preview supported entries, or save individual files to disk |

### Research

Open **Research** at the top of the window, enter keywords or a question and press Enter. If prompted, sign in with ChatGPT to resume the question.

- **Check sign-in before research.** On macOS, Onebox checks X and Zhihu together and prompts for sign-in one site at a time. Zhihu opens in QR mode with a link to other sign-in options. Choose **Skip this site** to leave it out of this run. Time spent signing in does not count toward the 15-minute research limit. If the initial check is inconclusive, Onebox can prompt again when a search requires sign-in.
- **Start with first-party sources.** Onebox looks for the official website, documentation or original publisher, then follows public links and searches for the channels they actually use. These can include release pages, blogs, newsrooms or social accounts on any platform. Each step tries up to four links.
- **Search X and Zhihu in parallel.** On macOS, Onebox derives keywords from the subject, aliases and question. It collects up to 50 distinct X posts and up to 50 Zhihu answers or articles. Each answer within a question counts separately. The question itself and previously read official links do not count toward these limits. Scrolling stops when the feed ends or repeated pages yield nothing new. If a site times out, Onebox keeps the results collected so far and continues.
- **Check coverage.** The report shows actual totals. Expand **Materials reviewed and access gaps** to see time spent on each stage of the latest run, searches, partial texts and inaccessible pages. Long texts may be excerpted. Result totals do not measure independent evidence. When no evidence is available, the report summarizes search coverage and gaps. Other desktop platforms currently support official sources only.
- **Compare the evidence.** Onebox deduplicates URLs and text. The model groups reposts, filters unsupported reactions and preserves tests under different conditions and corrections. The conclusion comes first. Click a paragraph’s reference number to inspect the excerpt and source. Onebox checks IDs and quotes. A separate model pass reviews support for claims and can still make mistakes. Onebox keeps independently verified conclusions, revises and rechecks unsupported drafts once, and shows source excerpts when a conclusion is still uncertain.
- **Compare key evidence.** New reports can show a bar chart, timeline or comparison below the conclusion. Click a row’s reference number to inspect the quote. Bars use the same unit and require matching quoted measurements. A separate check within the review omits unsupported visuals.
- **Explore images and videos.** Relevant images and video links can appear beneath a paragraph. The model selects them using cited text and captions without viewing the video. Click to open the original media or source.
- **Background research.** Return to your document or switch files while research continues automatically. A green check on Research indicates a reviewed conclusion. Click the in-app notice or Research to sign in or read the result. When closing the window, choose **Minimize and continue** to keep working in the background. Quitting Onebox stops the task.
- **Review history and check for updates.** Questions, reports and supporting quotes are stored locally by ChatGPT account. Open or delete a project under **Recent research**. Entering the same keywords opens the latest report directly, ignoring case and extra spaces. Choose **Check for updates** to check online. Onebox extracts evidence from new or changed material, combines it with retained evidence and reviews the revised conclusion. Unchanged material keeps the current version. Older reports may need a full analysis on their first update.
- **Follow up.** Ask below the report to search online and revise the latest report using the new question and prior evidence. Switch between versions to compare results. Updates and follow-ups use your account quota.

### AI writing sidebar

- **Edit inline.** Select text or a block and choose **AI → Edit inline** from the context menu. Enter your revision request in the document.
- **Send a reference to the sidebar.** Choose **Send to AI Sidebar** to use the selection as context. With an empty selection, the same action clears the current reference. The plus button next to the prompt also lets you change the reference.
- **Review suggestions.** Preview a suggested replacement or insertion in the document. Dismiss it, revise the suggestion and preview it again, or confirm it to apply the edit. Applied changes can be undone.
- **Switch conversations.** Use the plus button at the top of the sidebar to start a conversation. Open the title dropdown to browse, search, and switch conversations for the current document. Conversations persist until Onebox quits, and the app remembers the sidebar width.

## Screenshots

### Mermaid diagrams

![A nested Mermaid state diagram rendered in a Markdown document](docs/screenshots/mermaid-editor-en.png)

Click **Edit** above a diagram to open its source editor and live preview. The sample files also include sequence diagrams, entity relationships, and a release schedule.

### Equations

![A matrix quadratic form, a piecewise function, and a Bayesian posterior in the equation demo](docs/screenshots/formula-editor-en.png)

The sample files include inline equations, matrices, piecewise functions, and multiline derivations. Click an equation to try selection and in-place editing.

### AI writing and revisions

![A Markdown document next to the AI sidebar with a quoted selection and an inline revision preview](docs/screenshots/ai-revision-en.png)

The screenshot shows a sample document and conversation. The model picker is at the bottom of the sidebar, next to the usage indicator.

### PDF preview and outline

![The workspace tree beside a PDF preview with a navigable outline on the right](docs/screenshots/file-preview-en.png)

### File selection and thumbnails

![Six files selected in the workspace tree with file types, thumbnails, and cut and copy buttons on the right](docs/screenshots/selection-preview-en.png)

## Quick start

Run the development version from source. You need Git, [Bun](https://bun.com) 1.5 or newer, and a stable Rust toolchain installed through `rustup`. The commands below are for macOS. Install the Xcode command-line tools with `xcode-select --install`. Building FFmpeg on an Intel Mac also requires NASM. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
git clone https://github.com/richaction/onebox.git
cd onebox
bun install --frozen-lockfile
sh scripts/build-ffmpeg.sh
bun run dev:app
```

The FFmpeg script builds `ffmpeg` and `ffprobe` into `src-tauri/binaries/` and downloads their source on the first run. On other platforms, install the Tauri system dependencies and provide those two executables for your build target. [Tauri sidecar naming guide](https://v2.tauri.app/develop/sidecar/)

In the sidebar, choose **Add folder or drag it here**. Each folder appears as a separate root. Onebox restores the folders you add. To try the examples, make a copy of [examples/manual-testing](examples/manual-testing) and add it from the sidebar. The sample files are only in the repository.

### Connect AI

1. Install the official Codex CLI, or on macOS install the Codex desktop app or a ChatGPT desktop app that includes Codex. The sidebar connects to Codex through the local app server.
2. Open a Markdown file and click **✨ AI** at the right of the title bar. In the model menu next to the prompt, choose **Sign in with ChatGPT** and finish signing in through your browser.
3. Choose a model available to your account and a reasoning level supported by the model. Hover over the usage indicator to see the limits and reset time reported by Codex.

AI uses the system proxy settings by default. When you submit a request, Onebox sends your prompt and attached references to Codex. Local editing, file management, and standard previews are available without AI sign-in.

### Common actions

| Action | Shortcut or control |
| --- | --- |
| Open a file or workspace | ⌘O opens a file and ⌘⇧O opens a workspace |
| Insert a block | Type `/` in the editor or open the block menu with a right-click |
| Edit Mermaid | Click **Edit** above the diagram, then **Done** |
| Edit an equation | Click to edit in place, or Option-click to edit the LaTeX source |
| Enter or leave gallery mode | Right-click in the body and choose **Gallery mode**, or press ⌘⇧G. In the gallery, click **Exit** in the title bar |
| Resize an image | Select the image and drag any edge or corner. Double-click an edge to restore the default width (80% for standalone images) |
| Open, copy, or remove media | Right-click an image or video. Copying to the system clipboard is available on macOS |
| Select multiple files | Shift-click for a range, or Ctrl-click or ⌘-click for individual files |
| Copy, cut, or paste files | Use ⌘C, ⌘X, ⌘V, or the tree context menu. Click the workspace name to paste into its root folder |
| Save or Save As | Edits save automatically. ⌘S shows a save hint and ⌘⇧S opens Save As |
| Close a popup preview or cancel a cut | Esc |

On Windows and Linux, use Ctrl in place of ⌘ for these shortcuts.

### Build the macOS app

After completing the dependency installation and FFmpeg build above, run the following commands from the repository root.

```sh
bun run tauri build --bundles app --config '{"bundle":{"active":true}}'
open src-tauri/target/release/bundle/macos/Onebox.app
```

You can move the resulting `Onebox.app` into Applications in Finder. To build just the executable for your current platform, run `bun run tauri build --no-bundle`. [Tauri macOS bundling guide](https://v2.tauri.app/distribute/macos-application-bundle/)

## Development

| Command | Purpose |
| --- | --- |
| `bun run dev:app` | Launch or focus the desktop development window |
| `bun run dev:status` | Show development status and the log path |
| `bun run dev:restart` / `bun run dev:stop` | Save the session before restarting or stopping |
| `bun run dev` | Run the frontend at `http://localhost:1420` |
| `bun run typecheck` / `bun run test` | Check TypeScript types and run frontend tests |
| `bun run lint` / `bun run fmt` | Check the code or format source files in place |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | Run Rust tests |
| `bun run build` | Build frontend assets into `dist/` |

Frontend tests use the Vitest API built into Bun 1.5. Both `bun test` and `bun run test` run the full suite. The latter runs four workers in parallel and isolates each file's DOM and module mocks.

`bun run dev:app` manages a single desktop development instance. Frontend hot updates preserve the document, caret, scroll position, and undo history. When Rust code or native configuration changes, the supervisor saves the document before restarting and restores the workspace afterward. Test file dialogs, the clipboard, and disk operations in the desktop window.

The desktop app uses Tauri 2 and Rust. The interface uses SolidJS 2, with Tiptap 3 and ProseMirror for editing. Markdown and editor logic are in [`src/core/`](src/core), the interface is in [`src/ui/`](src/ui), and native file operations are in [`src-tauri/src/`](src-tauri/src). File previews use Flyfish Full.

### Design and verification

- [Demo files and manual test checklist](examples/manual-testing/00%20%E5%BC%80%E5%A7%8B%E6%B5%8B%E8%AF%95.md)
- [Mermaid editing samples](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/Mermaid%20%E5%A4%9A%E5%9C%BA%E6%99%AF%E7%BC%96%E8%BE%91.md) · [Mermaid integration and stress samples](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/Mermaid%20%E8%81%94%E8%B0%83%E4%B8%8E%E5%8E%8B%E5%8A%9B%E6%A0%B7%E5%BC%A0.md) · [Equation verification](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/%E5%85%AC%E5%BC%8F%E4%B8%93%E9%A1%B9%E9%AA%8C%E6%94%B6.md)
- [Original requirements and technical design](docs/%E9%AB%98%E6%80%A7%E8%83%BD%E5%9D%97%E5%BC%8FMarkdown%E7%BC%96%E8%BE%91%E5%99%A8%E6%8A%80%E6%9C%AF%E6%96%B9%E6%A1%88.md)
- [Phase one verification](docs/superpowers/plans/2026-11-15-onebox-foundation-verification.md)
- [Phase two plan and verification](docs/superpowers/plans/2026-11-15-onebox-phase-two.md)
- [Workspace design and verification](docs/superpowers/plans/2026-11-15-onebox-workspace.md)
- [Gallery mode design](docs/superpowers/plans/2026-12-08-onebox-gallery-mode.md) · [Image picking tray design](docs/superpowers/plans/2026-12-08-onebox-image-import-tray.md)

Onebox code is licensed under the [MIT License](LICENSE). The bundled gzh-design Skill, its templates and validation scripts retain their [AGPL-3.0-or-later license](public/gzh-design/LICENSE).
