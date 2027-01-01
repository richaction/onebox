use crate::fs::selected_path;
use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use pulldown_cmark::{Alignment, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Mutex};
use tauri::{AppHandle, State};

const FIRST_BLOCKS: usize = 96;
const URL_ENCODE: &AsciiSet = &CONTROLS.add(b' ').add(b'<').add(b'>').add(b'"');

#[derive(Serialize)]
pub(crate) struct Node {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Value::is_null")]
    attrs: Value,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    content: Vec<Node>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    marks: Vec<Value>,
}

impl Node {
    fn new(kind: &'static str, attrs: Value) -> Self {
        Self {
            kind,
            attrs,
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        }
    }

    fn plain(kind: &'static str) -> Self {
        Self::new(kind, Value::Null)
    }

    fn push_text(&mut self, text: &str, marks: &[Value]) {
        if text.is_empty() {
            return;
        }
        if let Some(last) = self.content.last_mut() {
            if let Some(previous) = last.text.as_mut().filter(|_| last.marks == marks) {
                previous.push_str(text);
                return;
            }
        }
        let mut node = Node::plain("text");
        node.text = Some(text.to_owned());
        node.marks = marks.to_vec();
        self.content.push(node);
    }

    fn paragraph(&mut self) -> &mut Node {
        if !self
            .content
            .last()
            .is_some_and(|node| node.kind == "paragraph")
        {
            self.content.push(Node::plain("paragraph"));
        }
        self.content.last_mut().unwrap()
    }

    fn inline_parent(&mut self) -> &mut Node {
        match self.kind {
            "doc" | "listItem" | "blockquote" | "footnoteDefinition" => self.paragraph(),
            _ => self,
        }
    }
}

pub(crate) fn parser(source: &str) -> Parser<'_> {
    Parser::new_ext(source, markdown_options())
}

pub(crate) fn relocation_parser(source: &str) -> Parser<'_> {
    Parser::new_ext(
        source,
        markdown_options()
            | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
            | Options::ENABLE_PLUSES_DELIMITED_METADATA_BLOCKS,
    )
}

fn markdown_options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
}

pub(crate) fn url(url: &str) -> String {
    utf8_percent_encode(url, URL_ENCODE).to_string()
}

fn title(title: &str) -> Option<&str> {
    (!title.is_empty()).then_some(title)
}

fn cell_alignment(table: &Frame, row: &Frame) -> Option<&'static str> {
    match table.alignment.get(row.node.content.len()) {
        Some(Alignment::Left) => Some("left"),
        Some(Alignment::Center) => Some("center"),
        Some(Alignment::Right) => Some("right"),
        _ => None,
    }
}

/// The widths of the columns in percent, kept as the lengths of the dashes below the header: a hundred in all.
/// The same rule as in `tableColumns.ts`.
fn column_widths(table: &str, columns: usize) -> Option<Vec<usize>> {
    let line = table.lines().nth(1)?.trim_start_matches(|c: char| c.is_whitespace() || c == '>').trim_end();
    let line = line.strip_prefix('|').unwrap_or(line);
    let widths: Vec<_> = line.strip_suffix('|').unwrap_or(line).split('|').map(|cell| cell.matches('-').count()).collect();
    (columns > 1 && widths.len() == columns && widths.iter().all(|width| *width >= 3) && widths.iter().sum::<usize>() == 100).then_some(widths)
}

struct Frame {
    node: Node,
    alignment: Vec<Alignment>,
    header: bool,
}

impl Frame {
    fn new(node: Node) -> Self {
        Self {
            node,
            alignment: Vec::new(),
            header: false,
        }
    }
}

fn inline_format(tag: &str) -> Option<(&'static str, bool)> {
    match tag {
        "<u>" => Some(("underline", false)),
        "</u>" => Some(("underline", true)),
        "<mark>" => Some(("highlight", false)),
        "</mark>" => Some(("highlight", true)),
        _ => None,
    }
}

fn apply_quote_style(quote: &mut Node, source: &str) {
    let marker_line = source.lines().next().unwrap_or_default().trim_start();
    let Some(marker_line) = marker_line.strip_prefix('>') else {
        return;
    };
    let Some(paragraph) = quote.content.first_mut().filter(|node| node.kind == "paragraph") else {
        return;
    };
    let Some(first) = paragraph.content.first_mut().filter(|node| node.marks.is_empty()) else {
        return;
    };
    let Some(text) = first.text.as_mut() else {
        return;
    };
    let (marker, rest) = text.split_once('\n').unwrap_or((text.as_str(), ""));
    if marker_line.trim() != marker {
        return;
    }
    let variant = match marker {
        "[!NOTE]" => "note",
        "[!NOTE]-" => "fold",
        _ => return,
    };
    if rest.is_empty() {
        paragraph.content.remove(0);
    } else {
        *text = rest.to_owned();
    }
    if paragraph.content.is_empty() && quote.content.len() > 1 {
        quote.content.remove(0);
    }
    quote.attrs = json!({ "variant": variant });
}

// Pulldown parses the complete document before its top-level blocks are batched.
// Its reference map therefore also covers link definitions after the first viewport.
fn parse_document(source: &str) -> (Vec<Node>, bool) {
    let mut stack = vec![Frame::new(Node::plain("doc"))];
    let mut marks = Vec::new();
    let mut inline_formats = Vec::new();
    let mut images: Vec<(Node, String)> = Vec::new();
    let mut footnotes = HashSet::new();
    let mut readonly = false;
    let mut pending_reference = 0..0;

    for (mut event, range) in parser(source).into_offset_iter() {
        if range.start > pending_reference.start && range.end <= pending_reference.end {
            continue;
        }
        // Pulldown emits an undefined reference as separate text tokens. Preserve
        // the editor's superscript until the author writes the matching definition.
        if matches!(&event, Event::Text(text) if text.as_ref() == "[")
            && images.is_empty() && stack.last().is_some_and(|frame| frame.node.kind != "codeBlock")
        {
            if let Some(rest) = source[range.start..].strip_prefix("[^") {
                let end = rest
                    .find(|c: char| c.is_whitespace() || matches!(c, '[' | ']' | '\\'))
                    .unwrap_or(rest.len());
                if end > 0 && rest[end..].starts_with(']') {
                    pending_reference = range.start..range.start + end + 3;
                    event = Event::FootnoteReference(rest[..end].into());
                }
            }
        }
        if !images.is_empty() {
            match &event {
                Event::Start(Tag::Image { .. }) | Event::End(TagEnd::Image) => {}
                _ => {
                    let (_, alt) = images.last_mut().unwrap();
                    match event {
                        Event::Text(text) | Event::Code(text) => alt.push_str(&text),
                        Event::SoftBreak | Event::HardBreak => alt.push(' '),
                        _ => {}
                    }
                    continue;
                }
            }
        }
        let node = &mut stack.last_mut().unwrap().node;
        match event {
            Event::Start(tag) => {
                let block = match tag {
                    Tag::Paragraph | Tag::HtmlBlock => Node::plain("paragraph"),
                    Tag::Heading { level, .. } => {
                        Node::new("heading", json!({ "level": level as u8 }))
                    }
                    Tag::BlockQuote(_) => Node::plain("blockquote"),
                    Tag::CodeBlock(kind) => {
                        let language = match &kind {
                            CodeBlockKind::Fenced(info) if !info.trim().is_empty() => {
                                Some(info.trim())
                            }
                            _ => None,
                        };
                        Node::new("codeBlock", json!({ "language": language }))
                    }
                    Tag::List(Some(start)) => Node::new("orderedList", json!({ "start": start })),
                    Tag::List(None) => Node::plain("bulletList"),
                    Tag::Item => Node::plain("listItem"),
                    Tag::FootnoteDefinition(label) => {
                        readonly |= !footnotes.insert(label.to_lowercase())
                            || label
                                .chars()
                                .any(|ch| ch.is_whitespace() || matches!(ch, '[' | ']' | '\\'));
                        Node::new("footnoteDefinition", json!({ "label": &*label }))
                    }
                    Tag::Table(alignment) => {
                        let widths = column_widths(&source[range.clone()], alignment.len());
                        let mut table = Frame::new(Node::new("table", json!({ "columnWidths": widths })));
                        table.alignment = alignment;
                        stack.push(table);
                        continue;
                    }
                    Tag::TableHead => {
                        let mut row = Frame::new(Node::plain("tableRow"));
                        row.header = true;
                        stack.push(row);
                        continue;
                    }
                    Tag::TableRow => Node::plain("tableRow"),
                    Tag::TableCell => {
                        let row = &stack[stack.len() - 1];
                        let table = &stack[stack.len() - 2];
                        Node::new(
                            if row.header {
                                "tableHeader"
                            } else {
                                "tableCell"
                            },
                            json!({ "align": cell_alignment(table, row) }),
                        )
                    }
                    Tag::Emphasis | Tag::Strong | Tag::Strikethrough | Tag::Link { .. } => {
                        marks.push(match tag {
                            Tag::Emphasis => json!({ "type": "italic" }),
                            Tag::Strong => json!({ "type": "bold" }),
                            Tag::Strikethrough => json!({ "type": "strike" }),
                            Tag::Link { dest_url, title: link_title, .. } =>
                                json!({ "type": "link", "attrs": { "href": url(&dest_url), "title": title(&link_title) } }),
                            _ => unreachable!(),
                        });
                        continue;
                    }
                    Tag::Image {
                        dest_url,
                        title: image_title,
                        ..
                    } => {
                        let image = Node::new(
                            "image",
                            json!({ "src": url(&dest_url), "title": title(&image_title) }),
                        );
                        images.push((image, String::new()));
                        continue;
                    }
                    // These tags require explicit parser options that are disabled above.
                    _ => unreachable!("unsupported parser tag: {tag:?}"),
                };
                stack.push(Frame::new(block));
            }
            Event::End(
                end @ (TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough | TagEnd::Link),
            ) => {
                let kind = match end {
                    TagEnd::Emphasis => "italic",
                    TagEnd::Strong => "bold",
                    TagEnd::Strikethrough => "strike",
                    TagEnd::Link => "link",
                    _ => unreachable!(),
                };
                if let Some(index) = marks.iter().rposition(|mark| mark["type"] == kind) {
                    marks.remove(index);
                }
            }
            Event::End(TagEnd::Image) => {
                let (mut image, alt) = images.pop().unwrap();
                if let Some((_, parent_alt)) = images.last_mut() {
                    parent_alt.push_str(&alt);
                } else {
                    image.attrs["alt"] = json!(alt);
                    image.marks = marks.clone();
                    node.inline_parent().content.push(image);
                }
            }
            Event::End(end) => {
                if !inline_formats.is_empty() {
                    readonly = true;
                    marks.retain(|mark| mark["type"] != "underline" && mark["type"] != "highlight");
                    inline_formats.clear();
                }
                let mut finished = stack.pop().unwrap().node;
                if matches!(end, TagEnd::BlockQuote(_)) {
                    apply_quote_style(&mut finished, &source[range]);
                }
                match end {
                    TagEnd::Item
                        if !finished
                            .content
                            .first()
                            .is_some_and(|node| node.kind == "paragraph") =>
                    {
                        finished.content.insert(0, Node::plain("paragraph"));
                    }
                    TagEnd::BlockQuote(_) | TagEnd::FootnoteDefinition
                        if finished.content.is_empty() =>
                    {
                        finished.content.push(Node::plain("paragraph"));
                    }
                    TagEnd::TableCell => {
                        let mut paragraph = Node::plain("paragraph");
                        paragraph.content = std::mem::take(&mut finished.content);
                        finished.content.push(paragraph);
                    }
                    TagEnd::CodeBlock => {
                        if let Some(text) = finished
                            .content
                            .last_mut()
                            .and_then(|node| node.text.as_mut())
                        {
                            if text.ends_with('\n') {
                                text.pop();
                            }
                            if text.is_empty() {
                                finished.content.pop();
                            }
                        }
                    }
                    _ => {}
                }
                stack.last_mut().unwrap().node.content.push(finished);
            }
            Event::Text(text) => node.inline_parent().push_text(&text, &marks),
            Event::Code(code) => {
                marks.push(json!({ "type": "code" }));
                node.inline_parent().push_text(&code, &marks);
                marks.pop();
            }
            Event::InlineMath(ref latex) | Event::DisplayMath(ref latex) => {
                let display = matches!(event, Event::DisplayMath(_));
                let mut math = Node::new("math", json!({ "latex": &**latex, "display": display }));
                math.marks = marks.clone();
                node.inline_parent().content.push(math);
            }
            Event::SoftBreak => node.inline_parent().push_text("\n", &marks),
            Event::HardBreak => {
                let mut br = Node::plain("hardBreak");
                br.marks = marks.clone();
                node.inline_parent().content.push(br);
            }
            Event::FootnoteReference(label) => {
                let mut reference = Node::new("footnoteReference", json!({ "label": &*label }));
                reference.marks = marks.clone();
                node.inline_parent().content.push(reference);
            }
            Event::TaskListMarker(checked) => {
                if let Some(item) = stack
                    .iter_mut()
                    .rev()
                    .find(|frame| frame.node.kind == "listItem")
                {
                    item.node.attrs = json!({ "checked": checked });
                }
            }
            Event::Rule => node.content.push(Node::plain("horizontalRule")),
            Event::InlineHtml(raw)
                if raw.starts_with("<!--onebox-image-width:") && !raw.contains(['\r', '\n']) =>
            {
                let width = raw
                    .strip_prefix("<!--onebox-image-width:")
                    .and_then(|suffix| suffix.strip_suffix("-->"))
                    .filter(|value| value.len() <= 3 && value.bytes().all(|byte| byte.is_ascii_digit()))
                    .and_then(|value| value.parse::<u8>().ok())
                    .filter(|value| (20..=100).contains(value));
                let inline = node.inline_parent();
                if let (Some(width), Some(image)) = (width, inline.content.last_mut().filter(|item| item.kind == "image")) {
                    if image.attrs["widthPercent"].is_null() {
                        image.attrs["widthPercent"] = json!(width);
                        continue;
                    }
                }
                inline.push_text(&raw, &marks);
            }
            Event::InlineHtml(raw) if inline_format(&raw).is_some() => {
                let (kind, closing) = inline_format(&raw).unwrap();
                if !closing {
                    inline_formats.push(kind);
                    marks.push(json!({ "type": kind }));
                } else if inline_formats.last() == Some(&kind) {
                    inline_formats.pop();
                    if let Some(index) = marks.iter().rposition(|mark| mark["type"] == kind) {
                        marks.remove(index);
                    }
                } else {
                    readonly = true;
                    node.inline_parent().push_text(&raw, &marks);
                }
            }
            Event::Html(raw) | Event::InlineHtml(raw) => {
                let trimmed = raw.trim();
                let safe_comment = trimmed.starts_with("<!--")
                    && trimmed.ends_with("-->")
                    && trimmed.find("-->") == Some(trimmed.len() - 3)
                    && !trimmed.contains(['\r', '\n']);
                readonly |= !safe_comment;
                node.inline_parent()
                    .push_text(raw.trim_end_matches('\n'), &marks);
            }
        }
    }

    let mut root = stack.pop().unwrap().node;
    if root.content.is_empty() {
        root.content.push(Node::plain("paragraph"));
    }
    (root.content, readonly)
}

#[derive(Default)]
pub(crate) struct PendingDocument {
    id: u64,
    blocks: std::vec::IntoIter<Node>,
}

#[derive(Serialize)]
pub(crate) struct DocumentStart {
    id: u64,
    blocks: Vec<Node>,
    total: usize,
    readonly: bool,
    version: String,
    /// `portrait` or `rows` when the file opens in gallery mode.
    gallery: Option<&'static str>,
}

/// Whether a note opens in gallery mode, judging by its first line alone. A file that is only in the cloud is not fetched for it.
pub(crate) fn opens_as_gallery(path: &std::path::Path) -> bool {
    use std::io::Read;
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const DATALESS: u32 = 0x4000_0000;
        if path.symlink_metadata().is_ok_and(|meta| meta.st_flags() & DATALESS != 0) { return false }
    }
    let mut start = Vec::new();
    std::fs::File::open(path).and_then(|file| file.take(64).read_to_end(&mut start)).is_ok()
        && start.starts_with(b"<!--onebox:gallery")
        && split_gallery(&String::from_utf8_lossy(&start)).0.is_some()
}

/// Splits the gallery-mode marker (an invisible first-line HTML comment) off a
/// Markdown file, along with the blank lines after it. Matches the editor's
/// `splitGalleryMarker`; only the very first line counts.
fn split_gallery(text: &str) -> (Option<&'static str>, &str) {
    for (marker, layout) in [("<!--onebox:gallery rows-->", "rows"), ("<!--onebox:gallery-->", "portrait")] {
        let Some(rest) = text.strip_prefix(marker) else { continue };
        let rest = rest.trim_start_matches([' ', '\t']);
        let Some(mut body) = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
            .or_else(|| rest.is_empty().then_some(rest))
        else {
            continue;
        };
        // Drop whole blank lines only, so an indented first block keeps its indent.
        while let Some(end) = body.find('\n') {
            if !body[..end].trim_end_matches('\r').trim_matches([' ', '\t']).is_empty() {
                break;
            }
            body = &body[end + 1..];
        }
        return (Some(layout), body);
    }
    (None, text)
}

/// What a gallery shows, for the list of notes: how many pictures and videos there are, and the first few pictures that lie beside the note.
#[derive(Serialize)]
pub(crate) struct GalleryPictures {
    count: usize,
    pictures: Vec<GalleryPicture>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct GalleryPicture {
    href: String,
    /// The cover of a video.
    video: bool,
}

fn pictures_of(text: &str) -> GalleryPictures {
    let mut found = GalleryPictures { count: 0, pictures: Vec::new() };
    // Inside the link of a video or an animation, and whether it is a video.
    let mut media = None;
    for event in parser(split_gallery(text).1) {
        let href = match event {
            Event::Start(Tag::Link { title, .. }) => {
                let video = title.starts_with("onebox-video");
                if video || title.starts_with("onebox-animation") {
                    media = Some(video);
                    // Counted here, as it may have no cover.
                    found.count += 1;
                }
                continue;
            }
            Event::End(TagEnd::Link) => { media = None; continue }
            Event::Start(Tag::Image { dest_url, .. }) => dest_url,
            _ => continue,
        };
        if media.is_none() { found.count += 1 }
        // Pictures on the web would tell their servers about every look at the list.
        let local = crate::attachments::relative_href(&href).is_some_and(|(path, _)| {
            crate::attachments::image_extension(&std::path::Path::new(&path).extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase())
        });
        if local && found.pictures.len() < 4 { found.pictures.push(GalleryPicture { href: href.into_string(), video: media == Some(true) }) }
    }
    found
}

#[tauri::command]
pub(crate) async fn gallery_pictures(app: AppHandle, path: String) -> Result<GalleryPictures, String> {
    let path = selected_path(&app, path)?;
    // What is encrypted does not show up in the list, unlocked or not.
    if crate::vault::sealed(&path) || !crate::attachments::document_name(&path) { return Err("not a plain note".into()) }
    tokio::task::spawn_blocking(move || {
        if path.metadata().map_err(|err| err.to_string())?.len() > 8 * 1024 * 1024 { return Err("note too large".into()) }
        std::fs::read_to_string(&path).map(|text| pictures_of(&text)).map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn open_document(
    app: AppHandle,
    pending: State<'_, Mutex<PendingDocument>>,
    path: String,
) -> Result<DocumentStart, String> {
    let path = selected_path(&app, path)?;
    let id = {
        let mut next = pending.lock().map_err(|err| err.to_string())?;
        next.id += 1;
        next.blocks = Vec::new().into_iter();
        next.id
    };
    let (blocks, readonly, gallery, version) = tokio::task::spawn_blocking(move || {
        let (text, bytes) = crate::vault::open_text(&path).map_err(|err| err.to_string())?;
        let version = crate::fs::content_version(&bytes);
        let (gallery, body) = split_gallery(&text);
        let (blocks, readonly) = parse_document(body);
        Ok::<_, String>((blocks, readonly, gallery, version))
    })
    .await
    .map_err(|err| err.to_string())??;
    let mut next = pending.lock().map_err(|err| err.to_string())?;
    if next.id != id {
        return Err("document opening was superseded".into());
    }
    let total = blocks.len();
    next.blocks = blocks.into_iter();
    let blocks = next.blocks.by_ref().take(FIRST_BLOCKS).collect();
    Ok(DocumentStart {
        id,
        blocks,
        total,
        readonly,
        version,
        gallery,
    })
}

#[tauri::command]
pub(crate) fn document_batch(
    pending: State<'_, Mutex<PendingDocument>>,
    id: u64,
    limit: usize,
) -> Result<Vec<Node>, String> {
    let mut next = pending.lock().map_err(|err| err.to_string())?;
    if next.id != id {
        return Err("document is no longer loading".into());
    }
    Ok(next.blocks.by_ref().take(limit.clamp(1, 512)).collect())
}

#[tauri::command]
pub(crate) fn release_document(pending: State<'_, Mutex<PendingDocument>>, id: u64) {
    if let Ok(mut next) = pending.lock() {
        if next.id == id {
            next.blocks = Vec::new().into_iter();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_video_cover_and_link_as_an_editable_paragraph() {
        let (blocks, readonly) = parse_document(r#"[![武汉](assets/cover.png)](assets/video.mp4 "onebox-video")"#);
        assert!(!readonly);
        let image = &blocks[0].content[0];
        assert_eq!(image.attrs["src"], "assets/cover.png");
        assert_eq!(image.marks[0]["attrs"]["href"], "assets/video.mp4");
        assert_eq!(image.marks[0]["attrs"]["title"], "onebox-video");
    }

    #[test]
    fn reopens_pending_references_and_preserves_literal_markers() {
        let (blocks, readonly) = parse_document("正文[^出处][^2]\n\n[^alone]\n\n\\[^literal] `[^code]` [^link](file.md)");
        assert!(!readonly);
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0].content[1].attrs["label"], "出处");
        assert_eq!(blocks[0].content[2].attrs["label"], "2");
        assert_eq!(blocks[1].content[0].attrs["label"], "alone");
        assert!(blocks[2].content.iter().all(|node| node.kind == "text"));
    }

    #[test]
    fn reads_image_width_without_changing_its_markdown_reference() {
        let (blocks, readonly) =
            parse_document(r#"![山雾](assets/mountain.jpg "标题")<!--onebox-image-width:60-->"#);
        assert!(!readonly);
        let image = &blocks[0].content[0];
        assert_eq!(image.kind, "image");
        assert_eq!(image.attrs["src"], "assets/mountain.jpg");
        assert_eq!(image.attrs["title"], "标题");
        assert_eq!(image.attrs["widthPercent"], 60);
        assert_eq!(blocks[0].content.len(), 1);
    }

    #[test]
    fn reads_column_widths_from_the_line_below_the_header() {
        let widths = |line: &str| parse_document(&format!("| a | b | c |\n{line}\n| 1 | 2 | 3 |\n")).0[0].attrs["columnWidths"].clone();
        let dashes = |count| "-".repeat(count);
        let line = format!("| {} | :{}: | {}: |", dashes(50), dashes(20), dashes(30));
        assert_eq!(widths(&line), json!([50, 20, 30]));
        assert_eq!(widths("| --- | :---: | ---: |"), Value::Null);
        assert_eq!(widths(&format!("| {} | -- | - |", dashes(97))), Value::Null);
        let quoted = parse_document(&format!("> | a | b |\n> | {} | {} |\n> | 1 | 2 |\n", dashes(40), dashes(60))).0;
        assert_eq!(quoted[0].content[0].attrs["columnWidths"], json!([40, 60]));
    }

    #[test]
    fn full_format_sample_opens_as_editable_markdown() {
        let source = include_str!("../../examples/manual-testing/01 编辑器/全格式验收.md");
        let (blocks, readonly) = parse_document(source);
        assert!(!readonly);
        assert_eq!(blocks[0].kind, "heading");
        for kind in ["table", "codeBlock", "footnoteDefinition"] {
            assert!(blocks.iter().any(|block| block.kind == kind), "{kind}");
        }
        assert!(blocks.iter().any(|block| block
            .content
            .iter()
            .any(|node| node.kind == "math" && node.attrs["display"] == true)));
    }

    #[test]
    fn parses_relative_references_and_gfm_from_the_same_context() {
        let source = "![A *caption*][photo]\n\n- [x] done\n  - child\n\n| A | B |\n| :--- | ---: |\n| a | b |\n\nText[^note].\n\n[^note]: body\n\n[photo]: assets/photo.png";
        let (blocks, readonly) = parse_document(source);
        assert!(!readonly);
        let blocks = serde_json::to_value(blocks).unwrap();
        assert_eq!(
            blocks[0]["content"][0]["attrs"],
            json!({"alt": "A caption", "src": "assets/photo.png", "title": null})
        );
        assert_eq!(blocks[1]["content"][0]["attrs"]["checked"], true);
        assert_eq!(
            blocks[1]["content"][0]["content"][0]["content"][0]["text"],
            "done"
        );
        assert_eq!(
            blocks[2]["content"][0]["content"][1]["attrs"]["align"],
            "right"
        );
        assert_eq!(blocks[3]["content"][1]["attrs"]["label"], "note");
        assert_eq!(blocks[4]["attrs"]["label"], "note");
    }

    #[test]
    fn preserves_formula_source_and_chart_fences() {
        let source = r#"面积 $A=\pi r^2$，金额 \$1,234.50。

$$
\begin{bmatrix}a & b \\ c & d\end{bmatrix}
$$

```echarts
{"series":[]}
```"#;
        let (blocks, readonly) = parse_document(source);
        assert!(!readonly);
        assert_eq!(blocks[0].content[1].attrs, json!({"latex": r"A=\pi r^2", "display": false}));
        assert_eq!(blocks[1].content[0].attrs, json!({"latex": "\n\\begin{bmatrix}a & b \\\\ c & d\\end{bmatrix}\n", "display": true}));
        assert_eq!(blocks[2].attrs["language"], "echarts");
    }

    #[test]
    fn tells_a_gallery_by_the_first_line_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let tell = |text: &str| { let file = dir.path().join("a.md"); std::fs::write(&file, text).unwrap(); opens_as_gallery(&file) };
        assert!(tell("<!--onebox:gallery-->\n\n![a](a.png)\n"));
        assert!(tell(&format!("<!--onebox:gallery rows-->\r\n{}", "照片".repeat(200))));
        assert!(!tell("# T\n\n<!--onebox:gallery-->\n"));
        assert!(!tell("<!--onebox:gallery-->x\n") && !tell(""));
        assert!(!opens_as_gallery(&dir.path().join("gone.md")));
    }

    #[test]
    fn finds_the_first_pictures_of_a_gallery() {
        let found = pictures_of("<!--onebox:gallery-->\n\n![a](assets/a%20b.jpg) ![w](https://example.com/w.png)\n\n```\n![no](no.png)\n```\n\n[![p](assets/p.PNG)](clip.mp4 \"onebox-video width=50\")\n\n[bare](b.mp4 \"onebox-video\")\n\n[![m](m.jpg)](m.mp4 \"onebox-animation\")\n\n![c](c.webp)\n\n![d](d.gif)\n\n![e](e.png)\n");
        let first = [("assets/a%20b.jpg", false), ("assets/p.PNG", true), ("m.jpg", false), ("c.webp", false)];
        assert_eq!((found.count, found.pictures), (8, first.map(|(href, video)| GalleryPicture { href: href.into(), video }).to_vec()));
        assert_eq!(pictures_of("# Text\n").count, 0);
    }

    #[test]
    fn splits_only_a_leading_gallery_marker() {
        assert_eq!(split_gallery("<!--onebox:gallery-->\n\n![a](a.png)\n"), (Some("portrait"), "![a](a.png)\n"));
        assert_eq!(split_gallery("<!--onebox:gallery rows-->\r\n\r\n# T\n"), (Some("rows"), "# T\n"));
        assert_eq!(split_gallery("<!--onebox:gallery-->"), (Some("portrait"), ""));
        // An indented first block keeps its indent; only blank lines are dropped.
        assert_eq!(split_gallery("<!--onebox:gallery-->\n\n    code\n"), (Some("portrait"), "    code\n"));
        let middle = "# T\n\n<!--onebox:gallery-->\n";
        assert_eq!(split_gallery(middle), (None, middle));
        assert_eq!(split_gallery("<!--onebox:gallery-->x\n"), (None, "<!--onebox:gallery-->x\n"));
        let (_, readonly) = parse_document(split_gallery("<!--onebox:gallery-->\n\n![a](a.png)\n").1);
        assert!(!readonly);
    }

    #[test]
    fn protects_html_and_keeps_code_text() {
        let (blocks, readonly) = parse_document("<div>unsafe</div>\n\n```rs\nline\n```");
        assert!(readonly);
        assert_eq!(blocks[1].content[0].text.as_deref(), Some("line"));
    }

    #[test]
    fn parses_allowed_formatting_tags_and_quote_styles() {
        let (blocks, readonly) = parse_document(
            "<u>underlined</u> and <mark>highlighted</mark>\n\n> [!NOTE]\n>\n> text\n\n> [!NOTE]-\n>\n> ## Fold title",
        );
        assert!(!readonly);
        assert_eq!(blocks[0].content[0].marks, vec![json!({ "type": "underline" })]);
        assert_eq!(blocks[0].content[2].marks, vec![json!({ "type": "highlight" })]);
        assert_eq!(blocks[1].attrs["variant"], "note");
        assert_eq!(blocks[2].attrs["variant"], "fold");
        assert_eq!(blocks[2].content[0].kind, "heading");
        assert!(parse_document("<u>unclosed").1);
        assert!(parse_document("<mark class=\"x\">untrusted</mark>").1);
        assert!(parse_document("> \\[!NOTE]\n> text").0[0].attrs.is_null());
    }
}
