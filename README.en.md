<h1 align="center">Onebox</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/richaction/onebox/releases/latest"><img alt="Latest macOS release" src="https://img.shields.io/github/v/release/richaction/onebox?label=macOS&amp;style=flat-square&amp;cacheSeconds=300"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2563EB?style=flat-square"></a>
  <a href="#development"><img alt="Tauri 2" src="https://img.shields.io/badge/desktop-Tauri_2-16847E?style=flat-square&amp;logo=tauri&amp;logoColor=white"></a>
</p>

**Onebox is a local-first workspace for reading and writing Markdown.** Follow authors, search for sources and save an article or a passage as a note. Find it later across your folders, or ask a question and follow citations back to your notes.

Notes are plain `.md` or `.markdown` files on disk. Images and videos use relative paths, so you can open the same notes in Typora or another editor. Writing, local search and file previews work without signing in.

[Install](#install-on-macos) · [Subscriptions](#subscriptions) · [Search your notes](#search-your-notes) · [Backup and sync](#backup-and-sync) · [Edit Markdown](#markdown-editing) · [Screenshots](#screenshots) · [Build from source](#build-from-source)

![Onebox demo workspace with a file tree on the left and a Markdown table in the editor](docs/screenshots/editor-workspace-en.png)

## Install on macOS

Check the chip or processor in Apple menu → About This Mac. Onebox requires macOS 12 or later.

| Your Mac | Download Onebox 0.1.6 |
| --- | --- |
| Apple silicon (M series) | [Apple silicon DMG · 42.92 MB](https://github.com/richaction/onebox/releases/download/v0.1.6/Onebox-0.1.6-macOS-arm64.dmg) |
| Intel processor | [Intel DMG · 44.72 MB](https://github.com/richaction/onebox/releases/download/v0.1.6/Onebox-0.1.6-macOS-x86_64.dmg) |

Open the DMG and drag Onebox into Applications. Both apps are Developer ID signed and notarized by Apple. Open Onebox and drag your notes folder into the sidebar. [Release notes and checksums](https://github.com/richaction/onebox/releases/latest)

> This page describes the current development version. Automatic backups, AI summaries in the file list, manual locking, resuming interrupted AI writing and the new Zhihu reader are newer than 0.1.6. For now, [build from source](#build-from-source) to use them. They will ship with a later release.

## Subscriptions

1. Open **Subscriptions** and click **Add a subscription** beside the title. Search by name, or paste a website, an RSS, Atom or JSON Feed URL, an RSSHub route, or the link of an X profile or post. Results show the latest articles, and **Preview** shows more before you subscribe. Names you search for are sent to Feedly. Onebox searches the RSSHub directory locally. A short list of suggestions is on the same page. Onebox asks FxTwitter first for content from X. It neither reads nor changes whom you follow.
2. Pick a feed on the left and an article in the middle to read it on the right. A red dot marks unread articles. Drag the dividers to resize columns or drag feeds to reorder them. Right-click a feed to refresh, rename or mark it as read. The button above the article list refreshes only that list.
3. Click **Save as a note** and choose a filename. Onebox writes the article to `Inbox/YYYY-MM-DD/name.md` and places images in the same day's `assets/` folder. Only articles you save become searchable notes.

A red dot appears on **Subscriptions** in the title bar when articles have arrived since you last opened it. It clears once you open Subscriptions. **Summarize with GPT** at the top right of an article calls GPT only when you click it. The summary appears below the title.

**Zhihu Hot.** Add it as a subscription, then open a question to read up to five top answers in their authors' own words and layout.

- **How answers are chosen.** Onebox ranks them locally by votes, Zhihu's default order and age. It lowers very short answers, skips near-duplicates and keeps one place for a good new answer when there is one. No AI is involved.
- **Sign-in and verification.** Zhihu only shows answers after sign-in, so a sign-in window opens with your first question. Onebox uses the session only to read questions you open. If Zhihu asks for a security check, click **Verify on Zhihu** and complete it yourself.
- **Reloading.** Answers you have read stay on your Mac. Click **Reload answers** at the top right of a question to update them.

Import or export your feed list with OPML. Each computer fetches the articles separately.

You can specify your own RSSHub server. Operators of public servers can see which routes you request.

## Search your notes

Press **⌘⇧F** or choose **Search notes** in the sidebar to search filenames, headings and body text locally. Open a result to jump to a matching passage. Right-click a folder and choose **Search in this folder** to narrow the scope.

| Example | Matches |
| --- | --- |
| `pricing strategy` | Both words anywhere in the same note |
| `"release notes"` | The exact phrase |
| `folder:Projects after:2026-12-01` | A path containing Projects and a modification date on or after December 1, 2026 |

Choose **Ask AI** to have GPT suggest search terms for your question. Onebox searches locally, sends matching passages to GPT for an answer and checks each quote against your notes. Click a citation to compare the answer with the original passage. Onebox excludes notes whose names or paths suggest passwords, keys or identification documents by default. To include one, right-click it and choose **Allow for Ask AI**.

## Encrypted notes

Right-click a note and choose **Encrypt**. Set a password and write down the recovery code when it appears. Onebox shows it only once. You can search unlocked notes locally. Ask AI excludes their contents. To lock right away, click the lock beside the title, or right-click the note and choose **Lock now**. This locks all encrypted notes together. They also lock after five minutes without activity, and when the screen locks or the computer sleeps.

Check how many images will be encrypted before confirming. Filenames remain visible, videos stay unencrypted and other notes retain a readable copy of any shared images. Manage older copies in your cloud drive separately.

## Backup and sync

Onebox automatically backs up everything except your documents: subscriptions, read status, X account records, search results, research reports and settings. It keeps a daily backup on your Mac.

To keep several Macs in sync, open **Settings → Data → Backup and sync** on each one and choose the same folder in your cloud drive. Onebox merges changes from all computers and keeps another backup in that folder. It asks before you stop syncing. Stopping deletes nothing, and you can resume at any time.

**Back up your Markdown files and attachments separately.** Automatic backups exclude those files, AI chats, passwords and website sign-ins. Onebox can rebuild the local search index from your folders.

## Features

### Interface language

Onebox follows your system language by default. Chinese locales use Simplified Chinese. All other locales use English. To override the default, open **Settings → General → Language**, choose **English** or **Simplified Chinese**, then click **Apply now**. Onebox saves the current document and reloads the interface. If you skip this step, the language changes on the next launch. Choose **Follow system** to restore automatic selection.

### Markdown editing

Open a `.md` or `.markdown` file and choose **Export** in the document header to save DOCX, standalone HTML, or A4 PDF. Exports include current edits, local images, and charts. HTML and DOCX use system fonts. PDFs are typeset by the system web engine, so nothing extra is downloaded and export works offline.

- **Text and blocks.** Drag to select text. Type `/` or right-click to open the block menu for headings, tasks, quotes, code blocks, tables, and attachments. Edit table rows and columns, and use footnotes, nested lists, and common inline formatting.
- **Code blocks.** Hover over a code block to choose a language, copy the code, or continue writing below it. The language picker is searchable and the editor highlights the code as you work.
- **LaTeX equations.** Edit inline and standalone equations in place. Option-click to edit the LaTeX source. Right-click an equation and choose **Copy** to paste it as an image. Use the small copy button beside the equation to copy its LaTeX source. The repository includes examples of matrices, multiline derivations, piecewise functions, and equations mixed with prose.
- **Mermaid and ECharts.** Edit Mermaid source alongside a live preview. Onebox displays syntax diagnostics and keeps the last successful preview visible. Edit ECharts configurations and see the charts in the document. Select a chart and click it again for a larger preview.
- **Images, videos, and attachments.** Insert, drag in, or paste local attachments. In the image dialog, paste an HTTPS image URL or a public X post, then choose **Insert** to download the photos. For a post with several photos, insert just the linked one or choose to pick from all of them: every photo downloads to a staging area and appears as a thumbnail, you tick and reorder the ones to keep and insert them one per paragraph or as a grid, and the rest are discarded without touching `assets/`. Onebox uses the system HTTPS or SOCKS proxy for X requests on macOS. For public X Articles, long posts, photos, and videos, Onebox sends the post ID to FxTwitter first and tries X if needed. Standalone images default to 80% of the content width. Mermaid diagrams fit the available space. Drag an image edge to resize it and save its width with the document. Click an image to select it and click again to enlarge it. Insert and play local videos or videos from supported online links. Paste a public X video post or MP4 link in the video dialog, then choose **Insert** to download it for offline playback. A link ending in `/video/2` selects the second media item. Imported attachments live in an `assets/` directory next to the document and are referenced with relative paths.
- **List display.** Use the list icon in the workspace header to switch between the standard list and AI summaries. Onebox shows up to two lines of a locally cached summary or a short excerpt. When you're signed in and idle for 15 seconds, Onebox sends ChatGPT up to four excerpts at a time from expanded folders, skipping private, encrypted and gallery notes. A small spinner appears beside the filename while the previous summary stays in place. Markdown files stay unchanged.
  - **Gallery thumbnails.** In place of a summary, gallery notes show up to four local pictures or video covers and how many more there are. Animated images appear as a still first frame, and video covers carry a play mark. Encrypted galleries show no pictures.
  - **Summary usage.** Each excerpt includes up to six indexed passages, capped at 2,400 characters. Onebox prefers an available Mini or Nano model and otherwise uses your usual model. It caches summaries by language in a local SQLite database.
  - **Refresh timing.** Onebox compares excerpts locally. When cumulative changes reach 20%, it refreshes the summary during the next idle period, even if it already generated one today. Smaller edits wait until seven calendar days have passed since the last summary. Unchanged excerpts never trigger a model request.
- **Attachments.** The sidebar hides `assets` folders by default. Files and Markdown links stay in place. Onebox checks weekly while idle and moves unchanged Onebox imports to the system Trash only if they remain unreferenced across two complete checks at least seven days apart. Unavailable folders or locked notes prevent cleanup. Use **Settings → General** to show the folders or disable automatic cleanup.
- **Keep the original link.** Paste an HTTPS URL in the video, image or article dialog and choose **Insert original link** to add a standard Markdown link without saving a local attachment.

### Video playback and export

Paste a YouTube link into the video dialog to choose an available resolution. You can resume interrupted downloads.

- **Video playback.** Click the video to play or pause. Drag its edge to resize it in the document, even during playback.
- **Export a video on macOS.** Right-click a video and choose **Export**. Onebox copies the original file without re-encoding. You can view progress or cancel the export.

### Import and manage media

- **Import X Articles.** Paste a standalone X post URL in the document to open **Insert Article**. Confirm to import or keep the original link. You can also right-click in the body or type `/`, choose **Insert → Article**, paste the link of a public post that shares an X Article (`…/status/…`), and click Insert. The title, formatting, lists, quotes, code, formulas and every image are inserted at the cursor, with images saved to `assets/`. One undo removes the whole article. This also imports long posts, preserving the source, publication date, paragraphs, and photos.
- **Media context menus.** Right-click an image or video to open its source or remove it from the document. Local source files stay on disk, and you can undo the edit. On macOS, images copy as image data and videos copy as files. Clicking the space to the right of a standalone image or video releases editor focus in place.
- **Select, delete, and copy previews.** Click an image, video, Mermaid diagram, or ECharts chart to select it, then press Delete to remove it. The right-click menu also supports removal. Right-click a Mermaid diagram or ECharts chart and choose **Copy** to paste its rendered image into another app. The small copy button copies the Mermaid source or ECharts configuration.
- **Local saving.** Existing documents autosave and can be saved as a new file. Onebox opens documents in read-only mode when it encounters syntax it cannot safely write back. Long documents load in batches and render around the viewport. The repository includes test documents with 100,000 and 1,000,000 characters.

### Gallery mode

Right-click in the document and choose **Gallery mode**, or press ⌘⇧G. Images and videos appear in separate sections of one gallery, each in document order. This leaves the Markdown order unchanged. Other editors can open videos through a linked poster or a text link.

Use **＋ Add video** or paste a supported video link. For X and Douyin posts, Onebox tries to show a cover before downloading the video. Direct video files have no automatic preview. Click a video card to play it and press Esc to return.

![Gallery mode: the gallery sample in portrait tiles, grouped under Nebulae and Earth and Auroras, with the gallery controls in the title bar](docs/screenshots/gallery-mode-en.jpg)

- **Two layouts.** Portrait tiles, the default, crop every image to the same 3:4 upright frame, which suits portraits and phone photos; proportional rows keep each image's aspect ratio at a common row height. Choose small, medium or large tiles.
- **Document order.** Headings become section titles and paragraphs become captions. Tables, code and other blocks show as a card that takes you to that spot in the editor.
- **Browse and organize.** The gallery loads thumbnails first. Click an image for the same enlarged preview as in the editor and page with ← / →. Drag to reorder, press Delete to remove, right-click to edit a caption, and use **＋ Add images** to pick photos from a link. Every change can be undone and saves automatically.
- **Copy and paste.** Press ⌘V (Ctrl+V on Windows and Linux) to append clipboard images in order. Onebox stores them in `assets/`. On macOS, right-click a tile and choose **Copy image** or press ⌘C in the enlarged preview to copy the current image.
- **Other editors are unaffected.** Gallery mode only writes a `<!--onebox:gallery-->` comment on the first line. Renderers that allow HTML, such as GitHub, Typora and Obsidian, show nothing for it, so the file stays an ordinary Markdown document with its images in order. A renderer with raw HTML switched off shows that line as text.

The repository includes a [gallery mode sample](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/%E7%94%BB%E5%BB%8A%E6%A8%A1%E5%BC%8F%E6%A0%B7%E5%BC%A0.md) with images from the NASA Image Library (public domain).

### File workspace

- **Manage a local folder.** Create, rename, drag, copy, cut, and paste files and folders in the workspace tree. File selections persist as folders expand or collapse. Onebox remembers which folders were expanded when you reopen it.
- **Work with multiple files.** Shift-click to select a range, or Ctrl-click or ⌘-click to select individual files. The selection preview lists the files and shows image thumbnails. From there you can copy or cut the selection, or open a single file preview. Drag any selected file to move the group to another folder under the same workspace root.
- **Copy and paste with Finder.** On macOS, copy and paste files or folders between Finder and the Onebox workspace tree. After cutting in Onebox, use ⌥⌘V in Finder to move the items. Copying into a folder with a name conflict creates a numbered copy.
- **Keep links valid when moving documents.** When you drag or cut Markdown files, Onebox checks local attachments for the entire selection. Attachments used only by the selected notes move with them. If another note still uses an attachment, Onebox keeps the original, makes one copy at the destination, and updates relative links in the moved notes. It also keeps originals when locked notes or other issues prevent a complete check.

### Local file previews

Click a file to preview it in Onebox, or choose **Open With** to use a system app. Previews render locally with resources bundled with the app.

| Type | What you can do |
| --- | --- |
| PDF | Scroll continuously, resize the outline pane, and jump to pages from the outline |
| Office | Preview common legacy and current Word, Excel, and PowerPoint formats and switch Excel worksheets |
| Images | View PNG, JPEG, GIF, WebP, AVIF, SVG, TIFF, and more. Rotate, zoom, pan, and fit images to the window |
| Text, audio, and video | Preview UTF-8, UTF-16, and GB18030 text and play media such as MP4 and WAV |
| HTML | See a safe preview without scripts. On macOS, click **Run** to run the page with them. It cannot read your notes or sign-ins |
| Archives | Browse ZIP, TAR.GZ, and 7Z archives, preview supported entries, or save individual files to disk |

### Research

> Daily news and Research are temporarily disabled. Saved material remains on disk. Find Zhihu Hot in Subscriptions. The following describes previous Research features.

- **Search.** On macOS, selected sources on X and Zhihu run in parallel, with up to 50 new results per site per run. Each Zhihu answer counts separately. Follow the sign-in prompt for a site if needed. Zhihu supports QR sign-in. Other desktop platforms support official sources.
- **Recent searches.** Open Research from the toolbar to see a blank search field, sources and recent searches. Select a keyword to view saved results without running the search again. A background search notification opens its results directly.
- **Track updates.** Click **Search** again or press Enter to find new results without changing your filter or reading position. Choose **View new results** to jump to the latest batch. A green check appears on the Research button once all selected sites have finished successfully and the results are saved locally. While you read, Onebox preloads only the next two results in the filtered list, reusing cached text. When you leave Research, it continues filling in missing text and publication dates for this search in the background.
- **Read.** Scroll down the list on the left to load more results. Select one to read it in the middle. If only an excerpt is available locally, Onebox fetches the full text for that result and caches it for future visits. Filter by source or open an original from its title. New and saved results display online images and available video posters. Animations are counted separately and marked GIF. They play silently in view and stop offscreen. Click to enlarge an image or load a regular video. Externally hosted video pages open at the source. Searches continue while you edit another document and stop when you quit Onebox.
- **Delete a result.** Right-click a result and choose **Delete** to remove it immediately. The result stays hidden for that keyword. Other searches and existing notes are unaffected.
- **Clip.** Click **Insert into MD** beside the source to save the entire result. To clip a passage, select it and choose **Insert into MD** from the right-click menu or the source bar. The editor on the right opens `Inbox/YYYY-MM-DD/keyword.md` in the workspace and appends the selection with a source link and publication date when available. Clipping downloads the source’s images, animations and available videos into the note’s attachments folder and inserts relative links. If a download fails, a warning appears and the text and source link are preserved. Edit or undo in place. The same keyword reuses that day’s note. If a workspace root is named Inbox, new notes go directly into it. Drag the divider between Research and Markdown to resize the panes. Onebox remembers the split. Without a workspace, notes go to `Onebox/Inbox` in Documents.
- **Storage.** Each batch is saved as it arrives. The counter shows how many of the distinct results currently loaded have been saved. A local SQLite cache shared within the desktop user profile stores text, source details and preview links by permalink. Media files and temporary playback URLs stay out of the database. The main database is limited to 256 MiB. Online reading and clipping remain available when full. Clearing searches and cached results leaves Markdown notes intact.

In **Settings → General → Search translation**, choose GPT or local HY-MT1.5. GPT receives the text to translate. On Apple silicon, the optional local plugin downloads about 1.5 GB on first use and works offline afterwards. If GPT fails, Onebox can use an installed local model. Local mode never switches to GPT automatically. The translation appears all at once. Select **Show original** to switch back.

### AI writing sidebar

- **Edit inline.** Select text or a block and choose **AI → Edit inline** from the context menu. Enter your revision request in the document.
- **Send a reference to the sidebar.** Choose **Send to AI Sidebar** to use the selection as context. With an empty selection, the same action clears the current reference. The plus button next to the prompt also lets you change the reference.
- **Write into a document.** Place the cursor where you want AI to insert an answer, or select a passage for revision. Onebox marks where the text will go. You cannot edit that note while AI is writing, but you can stop it from the bar at the bottom. Switch to another note in the meantime, then return to review the result or undo the edit.
- **Resume after an interruption.** Onebox saves the text as it arrives. After the window reloads, AI continues from where it stopped. If more than five minutes have passed, writing failed or you stopped it, click **Go on writing**.
- **Update an existing note.** Right-click a Markdown file in the sidebar and choose **Check for updates with AI**. Verified additions appear at the top with their sources, under the date of the check.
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

The screenshot shows a sample document and conversation. The current version also supports writing responses in the background.

### PDF preview and outline

![The workspace tree beside a PDF preview with a navigable outline on the right](docs/screenshots/file-preview-en.png)

### File selection and thumbnails

![Six files selected in the workspace tree with file types, thumbnails, and cut and copy buttons on the right](docs/screenshots/selection-preview-en.png)

## Build from source

Run the development version from source. You need Git, [Bun](https://bun.com) 1.5 or newer, and a stable Rust toolchain installed through `rustup`. The commands below are for macOS. Install the Xcode command-line tools with `xcode-select --install`. Building FFmpeg on an Intel Mac also requires NASM. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
git clone https://github.com/richaction/onebox.git
cd onebox
bun install --frozen-lockfile
sh scripts/build-ffmpeg.sh
bun run dev:app
```

The FFmpeg script builds `ffmpeg` into `src-tauri/binaries/` and downloads its source on the first run. On other platforms, install the Tauri system dependencies and provide that executable for your build target. [Tauri sidecar naming guide](https://v2.tauri.app/develop/sidecar/)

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
| Search | ⌘F in the current document, ⌘⇧F across workspace notes. On macOS, right-click selected text to search with Google |
| Formatting | ⌘D toggles strikethrough, ⌘T turns the current block into plain text |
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

- [Subscription reader design](docs/%E8%AE%A2%E9%98%85%E9%98%85%E8%AF%BB%E8%AE%BE%E8%AE%A1.md) · [Workspace search design](docs/%E7%9F%A5%E8%AF%86%E5%BA%93%E4%B8%8E%E5%85%A8%E5%B1%80%E6%90%9C%E7%B4%A2%E8%AE%BE%E8%AE%A1.md)
- [Demo files and manual test checklist](examples/manual-testing/00%20%E5%BC%80%E5%A7%8B%E6%B5%8B%E8%AF%95.md)
- [Mermaid editing samples](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/Mermaid%20%E5%A4%9A%E5%9C%BA%E6%99%AF%E7%BC%96%E8%BE%91.md) · [Mermaid integration and stress samples](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/Mermaid%20%E8%81%94%E8%B0%83%E4%B8%8E%E5%8E%8B%E5%8A%9B%E6%A0%B7%E5%BC%A0.md) · [Equation verification](examples/manual-testing/01%20%E7%BC%96%E8%BE%91%E5%99%A8/%E5%85%AC%E5%BC%8F%E4%B8%93%E9%A1%B9%E9%AA%8C%E6%94%B6.md)
- [Original requirements and technical design](docs/%E9%AB%98%E6%80%A7%E8%83%BD%E5%9D%97%E5%BC%8FMarkdown%E7%BC%96%E8%BE%91%E5%99%A8%E6%8A%80%E6%9C%AF%E6%96%B9%E6%A1%88.md)
- [Phase one verification](docs/superpowers/plans/2026-11-15-onebox-foundation-verification.md)
- [Phase two plan and verification](docs/superpowers/plans/2026-11-15-onebox-phase-two.md)
- [Workspace design and verification](docs/superpowers/plans/2026-11-15-onebox-workspace.md)
- [Gallery mode design](docs/superpowers/plans/2026-12-08-onebox-gallery-mode.md) · [Image picking tray design](docs/superpowers/plans/2026-12-08-onebox-image-import-tray.md)

Onebox code is licensed under the [MIT License](LICENSE). The bundled gzh-design Skill, its templates and validation scripts retain their [AGPL-3.0-or-later license](public/gzh-design/LICENSE).
