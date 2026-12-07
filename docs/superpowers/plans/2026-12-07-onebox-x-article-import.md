# Onebox X 文章导入计划

## 目标

在正文右键菜单中加入「X 文章」。粘贴公开 X 长文（Article）的帖子链接，Onebox 会读取标题、正文和配图，把图片下载到文档旁的 `assets/`，再把整篇文章以可编辑的区块插入到光标处。插入后的内容和手写内容一样，可以编辑和保存为 Markdown。

第一个验收闭环：右键空段落 →「X 文章」→ 粘贴 `https://x.com/<user>/status/<id>` →「插入」。在原位置看到标题、来源行、正文段落、小标题、列表、引用和全部配图。断网重开文档后图片仍可显示。

不在本期范围：登录态抓取、受保护账号、整条线程（thread）导入、工作树新建文件入口和粘贴链接自动识别。

## 进展（2026-12-07）

- Spike 结论：FxTwitter 和 X 官方 GraphQL 访客接口都能免登录读到完整正文，两者 `content_state` 结构相同，因此保留兜底。真实返回已存为 `crates/onebox-video/tests/fixtures/x-article-{fxtwitter,graphql,syndication}.json`，并有单测确认两个来源解析结果一致。
- 已实现第 1–5 步：`crates/onebox-video/src/article.rs`、Tauri 命令 `download_x_article`、`src/core/xArticle.ts`、`mediaInsertion('article')`、右键与 `/` 菜单项「X 文章」，README 和手测清单已更新。
- 链接、代码块、分割线、公式和嵌入帖子没有公开样本，按 FxTwitter OpenAPI 与 Draft.js 约定构造测试数据，需在真实文章上补验。
- 与设计的差异：连续的 `code-block` 行合并为一个代码块；带行内代码样式的文字只保留代码标记（schema 中代码标记排斥其他标记）；单篇配图上限 200 张。
- 待完成：在桌面调试窗口按「验收清单」手测。

## 插入入口

- [ ] 正文右键菜单「图表、公式与附件」分组新增「X 文章」，与「附件」并列。
- [ ] 输入 `/` 后搜索「X 文章」「推特」「twitter」「article」「长文」均能找到。
- [ ] 弹窗复用 `dialogKit`。说明文字为「粘贴公开 X 文章的帖子链接」，下方小字注明「正文通过 FxTwitter 读取，失败时改用 X 官方接口」。
- [ ] 进度、取消、重试、「插入原始链接」以及「原文档已关闭 → 待插入」的处理与图片导入保持一致。

## 1. 链接识别

| 输入 | 处理 |
| --- | --- |
| `x.com` / `twitter.com` / `mobile.` 下的 `/<user>/status/<id>`、`/i/web/status/<id>`，可带查询参数 | 接受，取帖子 ID |
| 带 `/photo/n`、`/video/n` 后缀 | 拒绝，提示改用「图片」或「视频」 |
| `/<user>/article/<id>`、`/i/article/<id>` | 拒绝。文章 ID 和帖子 ID 是两个不同的编号，没有免登录的反查方法。提示「请粘贴分享这篇文章的帖子链接（…/status/…）」 |
| 帖子存在，但不是文章 | 提示「这条帖子不是 X 文章」。如果帖子带图片，提示可改用「图片」插入 |

- [ ] 前端在 `src/core/mediaLinks.ts` 新增 `xArticleLink(text)`，做初步校验并给出即时错误。
- [ ] Rust 侧 `x::post` 增加 `"article"` 类型，只接受无后缀的帖子链接。最终以 Rust 侧校验为准。

## 2. 读取文章

在 `crates/onebox-video/src/article.rs` 新增模块，对外提供：

```rust
pub fn download(link: &str, dir: &Path, task: &dyn Task) -> Result<Article, String>
pub struct Article { pub title: String, pub author: Author, pub url: Url, pub published: Option<String>,
                     pub cover: Option<Image>, pub blocks: Vec<Block>, pub skipped: usize }
```

读取顺序：

1. **识别**：调用 `cdn.syndication.twimg.com/tweet-result`（复用 `x::metadata`）。没有 `article.rest_id` 时判定为非文章，直接返回错误。这一步不会把帖子 ID 发给第三方。
2. **正文（主）**：`GET https://api.fxtwitter.com/2/status/<tweet_id>`，读取 `status.article`。校验 `article.id == rest_id`，以及 `content.blocks` 不为空。
3. **正文（兜底）**：第 2 步因网络、HTTP 状态或结构问题失败时，改用 X GraphQL `TweetResultByRestId`。参数为访客令牌、`fieldToggles={"withArticleRichContentState":true}`，读取 `tweet.article.article_results.result.content_state`。
   - 需要在 `fetch` 之外加一个支持 POST 和自定义请求头的 `fetch_json`（访客令牌要用 `POST /1.1/guest/activate.json` 申请）。
   - 访客能否读到正文尚未验证。开发前先做 spike（见「开发顺序」第 1 步）。验证失败时，本期去掉兜底，只用 FxTwitter。
   - 查询 ID 会轮换，写成常量。失败时给出明确错误，不静默降级。
4. 两个来源先统一成同一份中间结构 `RawArticle { title, cover, blocks, entities: HashMap<key, Entity>, media: HashMap<media_id, Url> }`，再做转换。FxTwitter 的 `entityMap` 是 `[{key, value}]` 数组，GraphQL 的需要按实际返回适配。

网络约束：

- [ ] `request()` 的代理白名单新增 `api.fxtwitter.com`、`api.x.com`。它们与现有 X 主机一样跟随系统代理，其他主机仍固定解析到公网 IP。
- [ ] JSON 响应沿用 `MAX_PAGE`（5 MiB）上限。
- [ ] 图片只接受 `pbs.twimg.com/media/*`，统一追加 `?name=orig`，复用 `images.rs` 的格式识别和 32 MiB 单图上限。
- [ ] 按顺序逐张下载图片。每张开始前检查取消。进度以「图片 i/n」上报。

## 3. 区块映射

Rust 只负责把内容规整成中立的区块列表，不拼 Markdown 字符串，避免转义问题。前端 `src/core/xArticle.ts` 把区块转换成 ProseMirror JSON，再调用 `insertAttachmentBlocks` 插入。

```rust
enum Block { Heading { level: u8, spans: Vec<Span> }, Paragraph(Vec<Span>), Quote(Vec<Span>),
             ListItem { ordered: bool, depth: u8, spans: Vec<Span> }, Image { href: String, caption: Option<String> },
             Code { language: Option<String>, text: String }, Markdown(String), Math(String), Divider, Embed { url: String } }
struct Span { text: String, bold: bool, italic: bool, strike: bool, link: Option<String> }
```

| X 内容 | Onebox |
| --- | --- |
| 文章标题 | 标题。插入空文档时为 H1，否则为 H2 |
| 来源行 | 段落：`@handle` 链接到原帖，后接发布日期 |
| 封面 `cover_media` | 来源行之后的独立图片 |
| `unstyled` | 段落；空行跳过 |
| `header-one` / `header-two` | 比文章标题低一级、低两级的标题 |
| `blockquote` | 引用 |
| `ordered-list-item` / `unordered-list-item`（带 `depth`） | 有序或无序列表。前端合并连续项，按 `depth` 嵌套 |
| `atomic` + `MEDIA` | 每个 `mediaItems` 一张图片，`caption` 作为 alt |
| `atomic` + `DIVIDER` | 分割线 |
| `atomic` + `MARKDOWN` | 交给 `parseMarkdown` 解析，常见内容是代码块 |
| `atomic` + `LATEX` | 独立公式 |
| `atomic` + `TWEET` | 段落链接 `https://x.com/i/status/<id>` |
| `Bold` / `Italic` / `Strikethrough` | 对应的行内标记 |
| `LINK` 实体、`data.urls`、`data.mentions` | 链接标记。t.co 地址优先换成展开后的地址 |
| 无法识别的区块或实体 | 有文字时保留为纯文本段落，并计入 `skipped`。插入完成后提示「有 n 处内容未能识别，已按纯文本保留」 |

- [ ] 偏移量按 UTF-16 计算（Draft.js 约定），在 Rust 侧切分 span 时要转换，中文和 emoji 样例都要覆盖。
- [ ] 媒体按 `mediaId → media_entities[].media_id` 查找；查不到时跳过并计入 `skipped`。

## 4. 落盘与插入

新增 Tauri 命令 `download_x_article { document, text, id, references, updates }`，复用 `download_media` 任务框架：

- [ ] 图片和封面通过 `stage_attachment` 统一暂存，经 `md_images::prepare` 处理并按哈希命名。全部成功后，在 `FILE_OPERATION` 锁内一起 `persist`。任一步失败都不留下文件，同内容的图片自动复用。
- [ ] 共用 `ImageBudget`。文档本地图片总量上限（32 MiB）暂停执行（`attachments.rs` 的 `ENFORCE_DOCUMENT_LIMIT = false`），用量仍会统计，恢复时整篇超限即放弃，不插入半篇文章。
- [ ] 返回 `{ title, author, url, published, cover, blocks, skipped }`，图片字段为 `assets/<hash>.<ext>`。
- [ ] `DownloadProgress` 增加可选的 `step: { done, total }`。前端依次显示「读取文章…」「下载图片 3/12」。
- [ ] 前端在 `mediaInsertion.ts` 中加入 `'article'` 类型，或抽出共用的任务壳，复用位置装饰、重试和待插入逻辑。
- [ ] 一次插入作为单个撤销步骤，⌘Z 可整篇撤回。已下载的图片留在 `assets/`，与删除媒体的现有行为一致。

## 开发顺序与验收点

1. **Spike（半天）**：用 `#[ignore]` 网络测试分别验证 FxTwitter 和 GraphQL 访客接口，记录真实 JSON，存为 `crates/onebox-video/tests/fixtures/x-article-*.json`，作为后续单测样本。根据结果决定是否保留兜底。
2. **解析与映射（Rust）**：`RawArticle` 适配两种来源，转换为 `Block`。用样本做单测，覆盖 UTF-16 偏移、嵌套列表和未知实体。
3. **下载与落盘**：`download_x_article` 命令、代理白名单、分步进度、预算和原子落盘。
4. **前端**：菜单项、弹窗、`xArticle.ts` 转换、插入和撤销。
5. **文档**：README 中英文「图片、视频与附件」小节补充一句；`examples/manual-testing` 加一条手测步骤。

## 验收清单

- [ ] 右键菜单和 `/` 搜索都能找到「X 文章」。
- [ ] 含标题、粗体、斜体、链接、有序和无序嵌套列表、引用、分割线、代码块和多图的样例文章，插入结果与原文顺序一致。
- [ ] 图片全部保存在 `assets/`，以相对路径引用；断网后仍能显示。
- [ ] 保存后重新打开，Markdown 不进入只读模式，再次保存内容不变。
- [ ] `/article/` 链接、非文章帖子、图片或视频后缀链接、已删除帖子分别给出对应提示。
- [ ] FxTwitter 不可用时走兜底；兜底也失败时显示错误，并提供重试和「插入原始链接」。
- [ ] 下载中取消不留下文件。
- [ ] 插入期间继续编辑，文章仍插在原位置；原文档关闭后进入「待插入」。
- [ ] ⌘Z 一步撤回整篇文章。
- [ ] `pnpm typecheck`、`pnpm test`、`cargo test --locked --manifest-path src-tauri/Cargo.toml` 通过。

## 相关代码

[X 链接与元数据](../../../crates/onebox-video/src/x.rs) · [图片下载](../../../crates/onebox-video/src/images.rs) · [网络请求](../../../crates/onebox-video/src/lib.rs) · [附件落盘](../../../src-tauri/src/attachments.rs) · [媒体插入](../../../src/ui/mediaInsertion.ts) · [右键菜单](../../../src/ui/EditorShell.tsx) · [链接识别](../../../src/core/mediaLinks.ts)
