# Onebox

**简体中文** · [English](README.en.md)

[![开发中](https://img.shields.io/badge/状态-开发中-B56A18?style=flat-square)](#项目状态)
[![MIT 许可证](https://img.shields.io/badge/许可证-MIT-2563EB?style=flat-square)](LICENSE)
[![Tauri 2](https://img.shields.io/badge/桌面端-Tauri_2-16847E?style=flat-square&logo=tauri&logoColor=white)](#本地开发)

Onebox 是一款本地桌面 Markdown 编辑器与文件工作区。你可以在同一个窗口写笔记、整理文件，查看 PDF、Office 文档、图片和压缩包。笔记直接保存为磁盘上的 `.md` 或 `.markdown` 文件。

[项目状态](#项目状态) · [核心功能](#核心功能) · [界面截图](#界面截图) · [快速开始](#快速开始) · [连接 AI](#连接-ai) · [本地开发](#本地开发)

![Onebox 调试样例。左侧是工作树，正文显示 Markdown 表格](docs/screenshots/editor-workspace.png)

## 项目状态

**Markdown 编辑器完成度约 70%。** 这是对编辑体验的当前估计。日常写作、表格、代码块、公式与图表已可使用。中文输入、触控板选区、复杂 Markdown 的保存保真度和长文档滚动仍在打磨。

## 核心功能

### 界面语言

Onebox 默认跟随系统语言。中文系统显示简体中文，其他系统显示英文。可以在 **设置 → 常规 → 语言** 中手动选择英文或简体中文，点击「立即应用」后，Onebox 会保存当前文档并重新加载界面。也可以直接关闭设置，等下次打开时生效。选择「跟随系统」即可恢复自动匹配。

### Markdown 编辑

打开 `.md` 或 `.markdown` 后，在文档标题栏选择「导出」，可保存为 DOCX、独立 HTML 或 A4 PDF。导出包含当前编辑内容、本地图片和图表。HTML 和 DOCX 嵌入文档使用的中文字体子集。PDF 由系统自带的网页引擎排版，无需下载额外组件，离线可用。

- **正文与区块**。拖动可选中文字。输入 `/` 或右键打开区块菜单，插入标题、待办、引用、代码块、表格和附件。表格可编辑行列，正文支持脚注、嵌套列表和常见行内格式。
- **代码块**。移入代码块后，顶部工具条显示语言选择、复制和继续写正文。语言列表可搜索，正文会按语言高亮。
- **LaTeX 公式**。支持行内和独立公式。单击可在原位置编辑，按住 Option 单击可改 LaTeX 源码。右键公式选择「复制」可粘贴为图片，公式旁的小复制按钮可复制 LaTeX 源码。仓库中的样例包含矩阵、多行推导、分段函数和混排公式。
- **Mermaid 与 ECharts**。Mermaid 编辑时左侧写源码，右侧实时预览。语法出错时会显示诊断并保留上次成功预览。ECharts 可在正文显示图表并编辑配置。单击图表即可打开遮罩放大预览。
- **图片、视频与附件**。支持插入、拖入或粘贴本地附件。在「插入图片」中粘贴 HTTPS 图片直链或公开 X 图帖，点击「插入」即可下载到本地。粘贴多图帖子时，可以只插入链接指向的那一张，也可以选「挑选全部 N 张」：所有图片先下载到临时区并显示缩略图，勾选、拖动排序后只把选中的插入正文（逐张或组合为网格），没选的直接丢弃，不会留在 `assets/`。在 macOS 上，X 解析请求使用系统设置的 HTTPS 或 SOCKS 代理。解析公开 X 文章、长帖、图片或视频时，Onebox 优先把帖子编号发给 FxTwitter，失败后再尝试 X 官方接口。独立图片默认占正文宽度的 80%，Mermaid 图表按可用空间适配。图片可从边缘拖动缩放，比例实时显示并随文档保存。单击选中图片，再单击可放大预览。可以插入本地视频或受支持的在线视频。在「插入视频」中粘贴公开 X 视频帖子或 MP4 直链，点击「插入」即可下载并离线播放。带 `/video/2` 的链接选择帖子的第二项媒体。导入的附件保存在文档旁的 `assets/`，以相对路径引用。
- **保留原链接**。在插入视频、图片或文章的弹窗里粘贴 HTTPS 链接后，可以直接点「插入原始链接」，只写入标准 Markdown 链接，不保存本地附件。
- **视频播放**。单击画面即可播放或暂停。拖动视频边缘可在文档内调整大小，播放时也能调整。
- **视频字幕**。在 Markdown 内的视频上点 **CC**，可导入 SRT / WebVTT、切换中文、英文或双语、微调播放时间并导出 WebVTT。选「生成双语字幕 · GPT」时，优先使用已安装的 Whisper，其次使用已安装的 Qwen，再用 AI 侧栏的 ChatGPT 登录翻译字幕文本。视频与音频留在本机。
- **修改字幕**。双击字幕即可暂停并编辑。双语字幕可点「重译这一句」，预览 GPT 对当前原文的翻译。按 Enter 保存，按 Esc 取消。修改保留原时间轴，Markdown 正文不变，其他编辑器仍可显示视频链接或带链接的封面。字幕保存在视频旁的 `视频名.mp4.onebox-subtitles.json`，手动移动视频时请一并移动。
- **导出视频**。在 macOS 上，右键单击视频，选择「导出」。没有字幕时，Onebox 直接复制原视频，保留原格式和画质。有字幕时，导出为上下黑边等高的 MP4，字幕嵌入下方黑边。导出沿用「CC」中的语言和时间偏移设置。关闭「CC」时会导出全部已有语言。导出时可以在视频上查看进度或取消。原视频、可编辑字幕和 Markdown 保持不变。
- **字幕插件**。Apple Silicon Mac 可选「CC → 本地识别 · Whisper」使用 Whisper Small 多语言版（安装后约 198 MB），或选「本地识别 · Qwen」使用 Qwen3-ASR 和逐词对齐模型（约 4.5 GB）。首次使用时确认下载，安装完成后自动继续识别。如果两个都没装，生成双语字幕时会推荐 Whisper。两者都能离线识别，可以先改原文再翻译。
- **管理插件**。打开「设置 → 插件」可单独安装、修复或卸载。关闭设置后任务继续，卸载保留视频和字幕。Onebox 随应用指定 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 和模型的版本，下载时校验 SHA-256。Qwen 继续使用独立的[签名更新清单](scripts/subtitles/qwen.json)。
- **导入 X 文章**。在正文右键或输入 `/` 选择「插入 › 文章」，粘贴公开 X 长文的帖子链接（`…/status/…`），点击「插入」。标题、正文格式、列表、引用、代码、公式和全部配图会插入到光标处，图片保存到 `assets/`，按一次撤销可整篇撤回。同一入口也支持 X 长帖，保留来源、发布日期、正文分段和配图。
- **媒体右键菜单**。右键图片或视频可以打开源文件，也可以从文档删除媒体。删除后本地源文件仍保存在磁盘上，文档改动可撤销。macOS 上，图片以图像形式复制，视频以文件形式复制。单击独立图片或视频右侧的空白会让编辑器在原位失焦。
- **选中、删除与复制预览**。单击图片、视频、Mermaid 或 ECharts 即可选中，按 Delete 或使用右键菜单可从文档删除。右键 Mermaid 或 ECharts 选择「复制」可粘贴当前图表的图片。图表旁的小复制按钮可复制 Mermaid 源码或 ECharts 配置。
- **本地保存**。编辑已有文档时自动保存，也可另存为。包含当前无法安全写回的语法时，Onebox 会以只读方式打开。长文档使用分批加载和按视口渲染，仓库中有十万字符和百万字符的测试文档。

### 画廊模式

在正文右键选「画廊模式」，或按 ⌘⇧G。图片和视频在同一画廊里分区显示，各区按原文顺序排列。分区不会改变 Markdown 内容的顺序，其他编辑器仍可通过封面链接或文字链接打开视频。

点击「＋ 添加视频」或粘贴支持的视频链接。对于 X 和抖音链接，Onebox 会尝试在下载视频前显示封面。视频文件直链暂不自动预览。单击视频卡片即可播放，按 Esc 返回画廊。

![画廊模式：画廊模式样张以竖屏格子排列，按「星云」「地球与极光」分节，标题栏右侧是画廊控件](docs/screenshots/gallery-mode.jpg)

- **两种排法**。默认「竖屏」把每张图裁成同样大小的 3:4 竖版格子，适合浏览人像和手机照片；「原比例」每行等高、保留每张图的比例。格子大小可选小、中、大。
- **按原文顺序**。标题显示为分节，文字段落显示为说明；表格、代码等其他内容显示为一张卡片，点击回到编辑器中的对应位置。
- **浏览与整理**。单击图片打开与正文相同的放大预览，用 ← / → 翻页；拖动调整顺序，按 Delete 删除，右键编辑说明，「＋ 添加图片」可以直接从链接挑选导入。所有改动都能撤销并自动保存。
- **复制和粘贴**。在画廊按 ⌘V（Windows 和 Linux 用 Ctrl+V），图片会存入 `assets/` 并按顺序追加到末尾。macOS 上可以右键缩略图选择「复制图片」，也可以在放大预览时按 ⌘C 复制当前图片。
- **外部编辑器不受影响**。画廊模式只在文件第一行写一条 `<!--onebox:gallery-->` 注释。GitHub、Typora、Obsidian 等允许 HTML 的渲染器不会显示它，文件仍是一篇按顺序排列图片的普通 Markdown。关闭了 HTML 的渲染器会把这一行显示为文字。

仓库中有一篇[画廊模式样张](examples/manual-testing/01%20编辑器/画廊模式样张.md)，图片来自 NASA 图库（公有领域）。

### 文件工作区

- **用工作树管理本地目录**。可以新建、重命名、拖动、复制、剪切和粘贴文件及文件夹。文件夹展开、收起时会保留现有的文件选区。
- **批量操作文件**。用 Shift 连选，用 Ctrl 或 ⌘ 点选。右侧列出所选文件和图片缩略图，支持批量复制、剪切以及点击单个文件弹出预览。
- **与 Finder 互通**。macOS 上可以在 Finder 复制文件或文件夹，再到 Onebox 工作树中粘贴，也可以从 Onebox 复制到 Finder。剪切到 Finder 时用 ⌥⌘V 移动。复制遇到同名项会生成带编号的副本。
- **移动文档时维护链接**。在工作区内移动 Markdown 时，符合条件的本地附件可随文档移动，相关的相对链接会更新。

### 本地文件预览

单击文件即可在 Onebox 内查看，也可以通过「打开方式」交给系统应用。常规预览在本机完成，渲染资源随应用提供。

| 类型 | 可以查看和操作 |
| --- | --- |
| PDF | 连续滚动、调整目录栏宽度、按目录跳转到对应页面 |
| Office | 预览常见的新旧版 Word、Excel 和 PowerPoint 文件，切换 Excel 工作表 |
| 图片 | 查看 PNG、JPEG、GIF、WebP、AVIF、SVG、TIFF 等格式，支持旋转、缩放、拖动和适配窗口 |
| 文本和音视频 | 预览 UTF-8、UTF-16、GB18030 文本，播放 MP4、WAV 等媒体文件 |
| 压缩包 | 浏览 ZIP、TAR.GZ、7Z 中的文件，预览其中支持的格式，或将单个文件另存到本地 |

### 搜资料

- 搜索 X 或知乎，也可以直接粘贴 X 帖子链接。先显示本地结果，再补充新内容。勾选「仅搜本地」可以跨历史搜索查找标题、作者、正文和译文，按需联网加载全文或媒体。
- **临时预览**。图片和视频封面可以直接查看，点击播放才加载视频流。时长不超过 50 毫秒且有封面的视频可点击放大查看封面，导入时仍保存原视频。点击「导入 Markdown」后，Onebox 才会把媒体下载到文档旁的 `assets` 文件夹，用相对路径引用，并保留原文和来源链接。
- **翻译与缓存**。在「设置 → 通用 → 搜索翻译」选择 GPT（默认）或本地 HY-MT1.5。点击「翻译」后，完整译文会一次替换正文。GPT 模式将正文发给 GPT。本地模式在 Apple 芯片 Mac 上首次使用时提示安装约 1.5 GB 的插件，安装后离线翻译。也可在「设置 → 插件」中安装或卸载。点击「显示原文」即可切回，导入时保留原文。搜索结果、关键词、媒体引用和译文保存在应用数据目录的 `sources.sqlite3` 中，使用 SQLite FTS5 建立全文索引。在「最近搜索」中清空本地结果不会删除已插入的附件。

### AI 写作侧栏

- **正文编辑**。选中文字或区块后，右键点「AI → 正文编辑」，在正文里输入针对选区的修改要求。
- **发送到 AI 侧栏**。在正文右键选择此项，有选区时将它设为当前引用，无选区时清空当前引用。也可从输入框旁的「＋」更换引用。
- **审阅修改**。侧栏生成建议后，会在正文预览替换或插入。点「撤销」收起预览，点「✓ 确认」才保存改动。也可以编辑建议后重新预览。确认后仍可撤销本条改动。
- **切换会话**。侧栏顶部的「＋」开启新会话。从标题下拉可以按日期浏览、搜索和切换同一文档的会话。会话保留到本次 Onebox 退出，拖动侧栏边缘设置的宽度会记住。

## 界面截图

### Mermaid 源码与实时预览

![审核状态图在 Onebox 中编辑。左侧是 Mermaid 源码，右侧是带嵌套状态的实时预览](docs/screenshots/mermaid-editor.png)

在图上方点击「编辑」打开分栏。较窄的窗口中可用「源码」和「预览」切换。仓库中的样例还包括并发时序、实体关系和发布计划等图表。

### 复杂公式

![公式专项样张中的矩阵二次型、分段函数和贝叶斯后验公式](docs/screenshots/formula-editor.png)

这份样张覆盖行内公式、矩阵、分段函数和多行推导，可直接点击公式测试光标、选区和编辑。

### AI 写作与修改建议

![Markdown 正文旁打开 AI 侧栏，右侧显示引用、原文与建议对照，以及替换和插入按钮](docs/screenshots/ai-revision.jpg)

截图使用样例文档和对话。侧栏底部是模型菜单，旁边的电池图标可查看用量。

### PDF 预览与文档目录

![左侧工作树和 PDF 预览。PDF 右侧打开了可跳转的文档目录](docs/screenshots/file-preview.png)

### 多选文件与图片缩略图

![工作树中同时选中六个文件。右侧列出文件类型、图片缩略图及剪切和复制按钮](docs/screenshots/selection-preview.png)

## 快速开始

可以从源码运行当前开发版。准备 Git、[Bun](https://bun.com) 1.5 或更高版本和通过 `rustup` 安装的 Rust 稳定工具链。以下步骤适用于 macOS，可用 `xcode-select --install` 安装命令行工具。Intel Mac 构建 FFmpeg 还需要 NASM。[Tauri v2 环境准备](https://v2.tauri.app/start/prerequisites/)

```sh
git clone https://github.com/richaction/onebox.git
cd onebox
bun install --frozen-lockfile
sh scripts/build-ffmpeg.sh
bun run dev:app
```

FFmpeg 脚本会将 `ffmpeg` 和 `ffprobe` 构建到 `src-tauri/binaries/`，首次运行需要下载源码。其他平台需准备相应的 Tauri 系统依赖，并为目标架构提供这两个可执行文件。[Tauri 外部二进制文件命名说明](https://v2.tauri.app/develop/sidecar/)

启动后，在侧栏点击「添加文件夹或拖入」。每次选中的文件夹都会作为独立根目录列出。再次启动时，Onebox 会恢复你添加的文件夹。需要测试时，可以复制仓库中的[样例目录](examples/manual-testing)，再从侧栏手动添加副本。安装包不包含这些样例。

### 连接 AI

1. 安装官方 Codex CLI，或在 macOS 上安装带有 Codex 的 ChatGPT 或 Codex 桌面版。AI 侧栏通过本机的 Codex 连接服务。
2. 打开一个 Markdown 文件，点击标题栏右侧的「✨ AI」，再从输入框旁的模型菜单选择「使用 ChatGPT 登录」，在浏览器中完成登录。
3. 从模型菜单选择账号可用的模型和该模型提供的思考强度。将鼠标移到电池图标可查看 Codex 返回的额度和重置时间。实际额度和周期以账号返回的数据为准。

AI 连接默认跟随系统代理。发送时，提问和添加的引用会交给 Codex 处理。AI 登录与本地编辑、文件管理和常规预览相互独立。

### 常用操作

| 操作 | 快捷键或入口 |
| --- | --- |
| 打开文件或工作区 | ⌘O 打开文件，⌘⇧O 打开工作区 |
| 插入区块 | 在正文输入 `/`，也可以右键打开区块菜单 |
| 编辑 Mermaid | 点击图上方的「编辑」，改完点「完成」 |
| 编辑公式 | 单击公式，按住 Option 单击可编辑 LaTeX 源码 |
| 进入或退出画廊模式 | 正文右键「画廊模式」，或 ⌘⇧G；画廊中点标题栏的「退出」 |
| 调整正文图片宽度 | 选中后拖动任意边缘或角落，双击边缘恢复默认宽度（独立图片为 80%） |
| 打开、复制或删除正文媒体 | 右键图片或视频。macOS 上支持复制到系统剪贴板 |
| 多选文件 | Shift 连选，Ctrl 或 ⌘ 点选 |
| 复制、剪切和粘贴 | ⌘C、⌘X、⌘V，也可以用工作树右键菜单。点击工作区名称后粘贴到根目录 |
| 保存与另存为 | 编辑时自动保存，⌘S 查看保存提示，⌘⇧S 另存为 |
| 关闭弹出预览或取消剪切 | Esc |

Windows 和 Linux 上，可在 Onebox 内用 Ctrl 代替上述 ⌘ 组合键。

### 构建 macOS 应用

完成快速开始的依赖安装和 FFmpeg 构建后，从仓库根目录运行以下命令。

```sh
bun run tauri build --bundles app --config '{"bundle":{"active":true}}'
open src-tauri/target/release/bundle/macos/Onebox.app
```

构建得到的 `Onebox.app` 可拖到 Finder 的「应用程序」目录。只需要当前平台的可执行文件时，可运行 `bun run tauri build --no-bundle`。[Tauri 打包说明](https://v2.tauri.app/distribute/macos-application-bundle/)

## 本地开发

| 命令 | 用途 |
| --- | --- |
| `bun run dev:app` | 启动或唤回桌面调试窗口 |
| `bun run dev:status` | 查看调试状态和日志位置 |
| `bun run dev:restart` / `bun run dev:stop` | 保存会话后重启或停止调试 |
| `bun run dev` | 在 `http://localhost:1420` 调试前端界面 |
| `bun run typecheck` / `bun run test` | 检查 TypeScript 类型和运行前端测试 |
| `bun run lint` / `bun run fmt` | 检查代码或格式化源码（会改写文件） |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 运行 Rust 测试 |
| `bun run build` | 将前端静态产物构建到 `dist/` |

前端测试使用 Bun 1.5 内置的 Vitest 兼容接口。`bun test` 和 `bun run test` 都能运行完整测试。后者使用四个进程并行运行，并为每个测试文件隔离 DOM 和模拟模块。

`bun run dev:app` 维护一个桌面调试实例。前端热更新会保留文档、光标、滚动位置和撤销记录。Rust 或原生配置变更后，调试进程先保存文档，再重启并恢复工作区。文件对话框、剪贴板和磁盘操作请在桌面窗口中验证。

桌面端使用 Tauri 2 和 Rust，界面使用 SolidJS 2，Markdown 编辑基于 Tiptap 3 和 ProseMirror。编辑与 Markdown 转换在 [`src/core/`](src/core)，界面在 [`src/ui/`](src/ui)，桌面文件操作在 [`src-tauri/src/`](src-tauri/src)。多格式预览使用 Flyfish Full。

### 设计与验证资料

- [调试样例与操作清单](examples/manual-testing/00%20开始测试.md)
- [Mermaid 多场景编辑](examples/manual-testing/01%20编辑器/Mermaid%20多场景编辑.md) · [Mermaid 联调与压力样张](examples/manual-testing/01%20编辑器/Mermaid%20联调与压力样张.md) · [公式专项验收](examples/manual-testing/01%20编辑器/公式专项验收.md)
- [原始需求与技术方案](docs/高性能块式Markdown编辑器技术方案.md)
- [第一阶段验收](docs/superpowers/plans/2026-11-15-onebox-foundation-verification.md)
- [第二阶段计划与验收](docs/superpowers/plans/2026-11-15-onebox-phase-two.md)
- [工作区设计与验收](docs/superpowers/plans/2026-11-15-onebox-workspace.md)
- [画廊模式设计](docs/superpowers/plans/2026-12-08-onebox-gallery-mode.md) · [图片挑选导入设计](docs/superpowers/plans/2026-12-08-onebox-image-import-tray.md)

Onebox 自有代码采用 [MIT 许可证](LICENSE)。随附的 gzh-design Skill、主题模板及校验脚本沿用[原项目的 AGPL-3.0-or-later 许可](public/gzh-design/LICENSE)。
