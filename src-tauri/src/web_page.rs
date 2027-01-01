//! Reads a public web page's text over the user's own network. The AI calls this as a tool
//! (`read_page_locally`) only after its own browsing could not open a page: some sites block AI
//! fetchers, some only serve users in a region. Only public addresses: a link must not pull an
//! intranet page into a request that goes to a remote model.

use crate::ai_network::Network;
use dom_query::{Document, Selection};
use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::process::{Command, Stdio};
use tauri::Url;

const BODY_LIMIT: u64 = 2 * 1024 * 1024;
// Feeds with full articles are longer than any page worth reading.
const FEED_LIMIT: u64 = 12 * 1024 * 1024;
const TEXT_LIMIT: usize = 8_000;
const REDIRECTS: usize = 3;

#[derive(Debug, PartialEq, serde::Serialize)]
pub(crate) struct PageText {
    url: String,
    title: String,
    text: String,
    links: Vec<String>,
    media: Vec<PageMedia>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
struct PageMedia {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    poster: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    animated: Option<bool>,
    url: String,
    title: String,
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, ..] = v.octets();
            !(v.is_unspecified() || v.is_loopback() || v.is_private() || v.is_link_local()
                || v.is_multicast() || v.is_broadcast() || v.is_documentation()
                || (a == 100 && (64..128).contains(&b)) || a == 0 || a >= 240)
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public(IpAddr::V4(v4));
            }
            let first = v.segments()[0];
            !(v.is_unspecified() || v.is_loopback() || v.is_multicast()
                || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80)
        }
    }
}

/// The address to connect to, checked to be public; curl is pinned to it so DNS cannot change
/// between the check and the request.
fn public_address(url: &Url) -> Result<(String, u16, IpAddr), String> {
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return Err("只读取公开的 http/https 网页".into());
    }
    let host = url.host_str().ok_or("网址缺少域名")?.trim_start_matches('[').trim_end_matches(']').to_string();
    let port = url.port_or_known_default().ok_or("网址端口无效")?;
    let addresses: Vec<IpAddr> = (host.as_str(), port).to_socket_addrs().map_err(|_| "无法解析网址域名".to_string())?
        .map(|address| address.ip()).collect();
    let first = *addresses.first().ok_or("无法解析网址域名")?;
    if addresses.iter().any(|ip| !public(*ip)) {
        return Err("不读取本机或内网地址".into());
    }
    Ok((host, port, first))
}

/// One request without following redirects: (status, redirect target, body).
fn fetch(url: &Url, proxy: &Network, accept: &str, limit: u64) -> Result<(u16, Option<String>, Vec<u8>), String> {
    let (host, port, ip) = public_address(url)?;
    let pin = match ip {
        IpAddr::V4(v) => format!("{host}:{port}:{v}"),
        IpAddr::V6(v) => format!("{host}:{port}:[{v}]"),
    };
    let mut command = Command::new("curl");
    proxy.apply(&mut command);
    let mut request = command
        .args([
            "--disable", "--globoff", "--silent", "--compressed",
            "--proto", "=http,https",
            "--connect-timeout", "5", "--max-time", "12",
            "--resolve", &pin,
            "--header", accept,
            "--header", "Accept-Language: zh-CN,zh;q=0.9,en;q=0.8",
            "--user-agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
            "--write-out", "%{stderr}%{http_code} %{redirect_url}",
            "--url", url.as_str(),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|err| err.to_string())?;
    let mut body = Vec::new();
    let read = request.stdout.take().expect("piped stdout").take(limit).read_to_end(&mut body);
    if body.len() as u64 == limit || read.is_err() {
        let _ = request.kill();
    }
    let mut trailer = String::new();
    let _ = request.stderr.take().expect("piped stderr").read_to_string(&mut trailer);
    let _ = request.wait();
    let (code, redirect) = trailer.trim().split_once(' ').unwrap_or((trailer.trim(), ""));
    let status = code.parse().unwrap_or(0);
    if status == 0 {
        return Err("网页没有响应".into());
    }
    Ok((status, Some(redirect.to_string()).filter(|r| !r.is_empty()), body))
}

/// The part of a page that holds its story.
fn main_content(doc: &Document) -> Selection<'_> {
    // WeChat names the article itself.
    let named = doc.select("#js_content");
    if named.exists() { return named.first() }
    let main = doc.select("main, article, [role='main']");
    let body = doc.select("body");
    if main.first().is("article") {
        // Cards of related articles can come before the article itself.
        let size = |part: &Selection| part.text().split_whitespace().map(str::len).sum::<usize>();
        // Where they are all there is, the story stands outside of them.
        main.iter().max_by_key(size).filter(|part| size(part) * 4 >= size(&body)).unwrap_or(body)
    } else if main.exists() { main.first() } else { body }
}

/// Feeds made from WeChat lead through a proxy that turns programs away. The original address is part of its own.
pub(crate) fn direct(url: Url) -> Url {
    if url.host_str() != Some("wechat2rss.xlab.app") || !url.path().ends_with("-proxy/") { return url }
    url.query_pairs().find(|(name, _)| name == "u").and_then(|(_, original)| Url::parse(&original).ok())
        .filter(|original| matches!(original.scheme(), "https" | "http")).unwrap_or(url)
}

/// What an article needs of its HTML: its structure, with addresses that work anywhere. The interface
/// builds the page from known elements again, so this only keeps the stored text small.
pub(crate) fn slim(html: &str, base: &Url) -> String {
    let doc = Document::from(html);
    doc.select("script, style, noscript, template, svg, form, button, input, select, textarea, nav, aside, footer, object, embed, link, meta, [aria-hidden='true'], [hidden]").remove();
    for node in doc.select("body *").nodes() {
        let tag = node.node_name().map(|name| name.to_string()).unwrap_or_default();
        let mut late = None;
        for attribute in node.attrs() {
            let name = attribute.name.local.to_string();
            let value = attribute.value.to_string();
            let kept = match (tag.as_str(), name.as_str()) {
                ("a", "href") | ("img" | "video" | "source" | "iframe", "src") | ("video", "poster") => base.join(value.trim()).ok().map(direct)
                    .filter(|url| matches!(url.scheme(), "https" | "http" | "mailto")).map(String::from),
                ("img", "alt" | "width" | "height") | ("td" | "th", "colspan" | "rowspan") | ("ol", "start") => Some(value.clone()),
                // Only the language of code.
                ("pre" | "code", "class") => value.split_whitespace().find(|name| name.starts_with("language-") || name.starts_with("lang-")).map(str::to_owned),
                _ => None,
            };
            // Pictures that load late keep their address elsewhere.
            if tag == "img" && matches!(name.as_str(), "data-src" | "data-original") { late = base.join(value.trim()).ok().map(direct).or(late) }
            match kept {
                Some(kept) if kept == value => {}
                Some(kept) => node.set_attr(&name, &kept),
                None => node.remove_attr(&name),
            }
        }
        if let Some(late) = late.filter(|url| matches!(url.scheme(), "https" | "http")) { node.set_attr("src", late.as_str()) }
    }
    let html = doc.select("body").inner_html().trim().to_string();
    // Nobody reads that much, and every article is kept in the database.
    if html.len() > 600_000 { String::new() } else { html }
}

/// One post of a Discourse forum. Quotes are part of what is said there; names of picture files are not.
pub(crate) fn forum_html(html: &str, base: &Url) -> String {
    let doc = Document::from(html);
    doc.select(".lightbox-wrapper .meta, .quote .quote-controls, .quote .title img, img.avatar").remove();
    slim(&doc.select("body").inner_html().replace("<aside", "<div").replace("</aside>", "</div>"), base)
}

/// Text written on Zhihu. Its pictures load late, its links lead over a page of its own, and words of the text link to
/// its search.
fn zhihu_html(html: &str, base: &Url) -> String {
    let doc = Document::from(html);
    doc.select("noscript, a[data-draft-type='mcn-link-card']").remove();
    for image in doc.select("img").iter() {
        let sizes: Vec<_> = ["data-original", "data-actualsrc", "src"].iter().filter_map(|name| image.attr(name)).filter(|src| src.starts_with("http")).collect();
        // The still picture of an animation is no use.
        if let Some(src) = sizes.iter().find(|src| src.split('?').next().is_some_and(|path| path.ends_with(".gif"))).or(sizes.first()) { image.set_attr("src", src) }
        image.remove_attr("data-original");
    }
    for link in doc.select("a[href]").iter() {
        let Some(url) = link.attr("href").and_then(|href| base.join(&href).ok()) else { continue };
        if url.host_str() == Some("zhida.zhihu.com") { link.replace_with_html(link.inner_html()) }
        else if url.host_str() == Some("link.zhihu.com") {
            if let Some((_, target)) = url.query_pairs().find(|(name, _)| name == "target") { link.set_attr("href", &target) }
        }
    }
    slim(&doc.select("body").inner_html(), base)
}

/// What was read of a question, with the HTML of its description and answers reduced to their structure.
pub(crate) fn question(raw: &str, base: &Url) -> String {
    let Ok(mut page) = serde_json::from_str::<serde_json::Value>(raw) else { return raw.to_owned() };
    if let Some(html) = page["detail"].as_str().map(|html| zhihu_html(html, base)) {
        let text = page_text(&format!("<article>{html}</article>")).1;
        page["detail"] = serde_json::json!({"html": html, "text": text.chars().take(20_000).collect::<String>()});
    }
    for item in page["items"].as_array_mut().into_iter().flatten() {
        if let Some(html) = item["html"].as_str().map(|html| zhihu_html(html, base)) { item["html"] = html.into() }
    }
    page.to_string()
}

/// Blocking. The article on a page, as text and with its structure.
pub(crate) fn read_article(href: &str) -> Result<(String, String), String> {
    let (url, body) = download(href, "Accept: text/html,application/xhtml+xml")?;
    if body.starts_with(b"%PDF") || body.iter().take(1024).any(|byte| *byte == 0) {
        return Err("网页没有可读的正文".into());
    }
    let html = String::from_utf8_lossy(&body);
    if url.host_str() == Some("news.ycombinator.com") && url.path() == "/item" {
        return Ok((crate::research::discussion(&html).1, String::new()));
    }
    let content = story(&html, &url).ok_or("网页没有可读的正文")?;
    Ok((page_text(&format!("<article>{content}</article>")).1, slim(&content, &url)))
}

/// What a site puts below every article: its account to follow, a request for donations, who the author is.
fn repeated(url: &Url) -> Option<&'static str> {
    match url.host_str()?.trim_start_matches("www.") {
        "iplaysoft.com" => Some(".post_wechat_qr, .donate, .entry-author"),
        _ => None,
    }
}

/// The HTML of the story alone, found like the reader view of a browser does it: by where the text is, not by
/// names for menus and footers. Nothing when the page has no text without its scripts.
fn story(html: &str, url: &Url) -> Option<String> {
    let doc = Document::from(html);
    doc.select("script, style, noscript, template").remove();
    if let Some(same) = repeated(url) { doc.select(same).remove() }
    let named = doc.select("#js_content");
    if named.exists() { return Some(named.html().to_string()) }
    let readable = |text: &str| {
        let size = text.split_whitespace().map(|word| word.chars().count()).sum::<usize>();
        // A page that only asks for scripts or a check of the visitor.
        size >= 80 && (size >= 400 || !["javascript", "JavaScript", "验证码", "访问过于频繁"].iter().any(|word| text.contains(word)))
    };
    let marked = doc.select("article, main, [role='main']").exists().then(|| main_content(&doc)).filter(|part| readable(&part.text())).map(|part| part.html().to_string());
    let config = dom_smoothie::Config { keep_classes: true, ..Default::default() };
    dom_smoothie::Readability::with_document(doc, Some(url.as_str()), Some(config)).ok()
        .and_then(|mut page| page.parse().ok()).filter(|found| readable(&found.text_content)).map(|found| found.content.to_string())
        // The page says itself where its text is.
        .or(marked)
}

/// Visible text in reading order: headings marked with #, one block per line, no scripts, menus or
/// page chrome when the page marks its main content.
pub(crate) fn page_text(html: &str) -> (String, String) {
    let doc = Document::from(html);
    let title = doc.select("head meta[property='og:title']").attr("content").map(|s| s.to_string())
        .unwrap_or_else(|| doc.select("head title").text().to_string());
    doc.select("script, style, noscript, template, svg, iframe, form, button, nav, [aria-hidden='true'], [hidden]").remove();
    let root = main_content(&doc);
    let mut lines: Vec<String> = Vec::new();
    for node in root.select("h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, dt, dd, td, th, figcaption").iter() {
        // Text of nested blocks is collected from the inner element.
        if node.select("p, li, pre, blockquote, h1, h2, h3, h4, h5, h6").exists() && !node.is("li, td, th, dd") { continue }
        let text = node.text().split_whitespace().collect::<Vec<_>>().join(" ");
        if text.is_empty() || lines.last() == Some(&text) { continue }
        let level = (1..=6).find(|level| node.is(&format!("h{level}")));
        lines.push(match level { Some(level) => format!("{} {text}", "#".repeat(level)), None => text });
    }
    let mut text = lines.join("\n");
    let visible = root.text().split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() * 2 < visible.chars().count() {
        // Pages laid out mostly with divs: the blocks missed most of it, so take all visible text.
        text = visible;
    }
    (title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect(), text)
}

// Public navigation links are discovery hints only. Never forward query
// parameters, fragments, embedded credentials or links inside user comments.
fn publication_links(doc: &Document, base: &Url) -> Vec<String> {
    let mut links = Vec::new();
    for node in doc.select("footer a[href], header a[href], nav a[href], a[rel~=me]").iter() {
        let Some(href) = node.attr("href") else { continue };
        let Ok(mut target) = base.join(&href) else { continue };
        if target.scheme() != "https" || target.password().is_some() || !target.username().is_empty() {
            continue;
        }
        target.set_query(None);
        target.set_fragment(None);
        if target.origin() == base.origin() {
            let label = format!("{} {}", target.path(), node.text()).to_lowercase();
            if !["blog", "news", "press", "release", "changelog", "community", "announcement", "公告", "动态", "发布", "社区", "博客"]
                .iter().any(|word| label.contains(word)) { continue }
        }
        let value = target.to_string();
        if value.len() <= 256 && !links.contains(&value) { links.push(value) }
        if links.len() >= 24 { break }
    }
    links
}

// Keep references from the article body only. The reader does not fetch
// media or execute embeds. The client validates and canonicalizes video URLs.
fn page_media(doc: &Document, base: &Url) -> Vec<PageMedia> {
    doc.select("header, footer, nav, aside, form, [hidden], [aria-hidden='true']").remove();
    let main = doc.select("article, main, [role='main']");
    let root = if main.exists() { main.first() } else { doc.select("body") };
    let mut result = Vec::new();
    for node in root.select("iframe[src], a[href], figure img[src], img[alt][src], video[src], video source[src]").iter() {
        let Some(value) = node.attr("href").or_else(|| node.attr("src")) else { continue };
        let Ok(mut url) = base.join(&value) else { continue };
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() { continue }
        let image = node.is("img");
        if image || node.is("video, source") {
            if url.origin() != base.origin() || url.query().is_some() { continue }
        } else if !matches!(url.host_str(), Some("www.youtube.com" | "youtube.com" | "youtu.be" |
            "www.youtube-nocookie.com" | "www.bilibili.com" | "player.bilibili.com" | "player.vimeo.com" | "vimeo.com")) {
            continue;
        }
        url.set_fragment(None);
        let url = url.to_string();
        if url.len() > 1024 || result.iter().any(|m: &PageMedia| m.url == url) { continue }
        let figure = node.ancestors(None).filter("figure").first();
        let caption = figure.select("figcaption").text().to_string();
        let title = if !caption.trim().is_empty() { caption } else {
            node.attr("alt").or_else(|| node.attr("title")).map(|s| s.to_string())
                .unwrap_or_else(|| node.text().to_string())
        };
        if image && title.trim().is_empty() && !figure.exists() { continue }
        let poster = if node.is("video, source") {
            node.attr("poster").or_else(|| node.ancestors(None).filter("video").first().attr("poster"))
                .and_then(|path| base.join(&path).ok())
                .filter(|url| url.origin() == base.origin() && url.query().is_none()
                    && url.username().is_empty() && url.password().is_none() && url.as_str().len() <= 1024)
                .map(|mut url| { url.set_fragment(None); url.to_string() })
        } else { None };
        let marked = "[data-animated='true'], [data-type='gif']";
        let animated = (node.is(marked) || node.ancestors(None).filter("video, figure").is(marked)).then_some(true);
        result.push(PageMedia {
            poster,
            animated,
            kind: if image { "image" } else { "video" }, url,
            title: title.trim().chars().take(100).collect(),
        });
        if result.len() == 10 { break }
    }
    result
}

fn download(href: &str, accept: &str) -> Result<(Url, Vec<u8>), String> {
    download_up_to(href, accept, BODY_LIMIT)
}

/// Blocking. A feed, or the page that may link to one.
pub(crate) fn download_feed(href: &str) -> Result<(Url, Vec<u8>), String> {
    download_up_to(href, "Accept: application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5", FEED_LIMIT)
}

/// Blocking. The answer of a public service.
pub(crate) fn download_json(href: &str) -> Result<Vec<u8>, String> {
    download_up_to(href, "Accept: application/json", 4 * FEED_LIMIT).map(|(_, body)| body)
}

fn download_up_to(href: &str, accept: &str, limit: u64) -> Result<(Url, Vec<u8>), String> {
    let mut url = Url::parse(href.trim()).map_err(|_| "网址无效".to_string())?;
    let proxy = Network::resolve();
    for _ in 0..=REDIRECTS {
        let (status, redirect, body) = fetch(&url, &proxy, accept, limit)?;
        if (300..400).contains(&status) {
            // Each hop is checked again: a public page may not redirect to an internal one.
            url = url.join(&redirect.ok_or("网页跳转缺少地址")?).map_err(|_| "网页跳转地址无效".to_string())?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(format!("网页返回 {status}"));
        }
        return Ok((url, body));
    }
    Err("网页跳转次数过多".into())
}

mod daily_feeds;
mod x_timeline;

// Scheduled requests are fixed public feeds, independent of the user's queries or documents.
#[tauri::command]
pub async fn daily_news_feed(webview: tauri::Webview, feed: String) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Invalid window".into());
    }
    tauri::async_runtime::spawn_blocking(move || daily_feeds::fetch(&feed))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn x_timeline(webview: tauri::Webview, handle: String, days: Option<u32>) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Invalid window".into());
    }
    tauri::async_runtime::spawn_blocking(move || x_timeline::fetch(&handle, days))
        .await
        .map_err(|e| e.to_string())?
}

/// Blocking: call it off the main thread.
pub(crate) fn read_page(href: &str) -> Result<PageText, String> {
    let (url, body) = download(href, "Accept: text/html,application/xhtml+xml")?;
    // A PDF or a picture is no text, whatever it looks like once decoded.
    if body.starts_with(b"%PDF") || body.iter().take(1024).any(|byte| *byte == 0) {
        return Err("网页没有可读的正文".into());
    }
    let html = String::from_utf8_lossy(&body);
    let (title, text) = if url.host_str() == Some("news.ycombinator.com") && url.path() == "/item" {
        crate::research::discussion(&html)
    } else {
        page_text(&html)
    };
    if text.is_empty() {
        return Err("网页没有可读的正文".into());
    }
    // Research selects excerpts across the page, including late corrections.
    // Keep a bounded payload even for unusually large HTML tables.
    let text = if text.chars().count() > 64_000 {
        let opening: String = text.chars().take(48_000).collect();
        let end: String = text.chars().rev().take(16_000).collect::<Vec<_>>().into_iter().rev().collect();
        format!("{opening}\n[… omitted …]\n{end}")
    } else { text };
    let doc = Document::from(html.as_ref());
    let links = publication_links(&doc, &url);
    let media = page_media(&doc, &url);
    Ok(PageText { url: url.to_string(), title, text, links, media })
}

impl PageText {
    /// What the AI receives from the tool.
    pub(crate) fn for_model(&self) -> String {
        format!("Title: {}\nURL: {}\n\n{}", self.title, self.url, self.text.chars().take(TEXT_LIMIT).collect::<String>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_how_a_question_and_its_answers_are_laid_out() {
        let raw = serde_json::json!({"status":"ready","detail":"<p>一<br/><br/>二</p><figure><img src=\"https://pic1.zhimg.com/a_1440w.jpg\" data-original=\"https://pic1.zhimg.com/a_r.jpg\" width=\"820\"/></figure>",
            "items":[{"excerpt":"x","html":"<h2 onclick=\"x()\">小标题</h2><p data-pid=\"1\"><b>重点</b>和<a class=\"RichContent-EntityWord\" href=\"https://zhida.zhihu.com/search?q=a\">报警器<svg></svg></a>，见<a href=\"https://link.zhihu.com/?target=https%3A//news.qq.com/a\">报道</a></p><figure><noscript><img src=\"https://pic1.zhimg.com/b.jpg\"/></noscript><img src=\"data:image/svg+xml;utf8,x\" data-original=\"https://pic1.zhimg.com/b_r.jpg?source=1\" data-actualsrc=\"https://pic1.zhimg.com/b_b.gif\"/></figure><script>x()</script>"}]});
        let page: serde_json::Value = serde_json::from_str(&question(&raw.to_string(), &Url::parse("https://www.zhihu.com/question/1").unwrap())).unwrap();
        let detail = page["detail"]["html"].as_str().unwrap();
        assert!(detail.contains("一<br><br>二") && detail.contains(r#"src="https://pic1.zhimg.com/a_r.jpg""#), "{detail}");
        assert!(page["detail"]["text"].as_str().unwrap().contains('二'));
        let html = page["items"][0]["html"].as_str().unwrap();
        assert!(html.contains("<h2>小标题</h2>") && html.contains("<p><b>重点</b>和报警器，见<a href=\"https://news.qq.com/a\">报道</a></p>"), "{html}");
        assert_eq!(html.matches("<img").count(), 1);
        assert!(html.contains(r#"src="https://pic1.zhimg.com/b_b.gif""#) && !html.contains("script"), "{html}");
    }

    #[test]
    fn leaves_out_what_a_site_repeats_below_every_article() {
        let said = "这款软件的介绍，说明它能做什么、怎么用，以及值不值得装。".repeat(12);
        let page = format!(r#"<html><body><div class="entry"><div class="entry-content"><p>{said}</p><p>{said}</p></div><div class="post_wechat_qr"><p>关注微信公众号，获取最新软件推送</p></div>
            <div class="entry-author"><span>网站创始人。</span><div>本来名字很酷，但很无辜地被叫成小X，瞬间被萌化了，各种控，各种宅。</div><div>本文作者</div></div></div></body></html>"#);
        let read = |address: &str| story(&page, &Url::parse(address).unwrap()).unwrap();
        let own = read("https://www.iplaysoft.com/p/showcal");
        assert!(own.contains("这款软件的介绍") && !own.contains("公众号") && !own.contains("创始人") && !own.contains("本文作者"));
        // Other sites may mean something else by the same names.
        assert!(repeated(&Url::parse("https://blog.example/a").unwrap()).is_none());
    }

    #[test]
    fn keeps_article_figures_and_video_links_without_fetching_embeds() {
        let base = Url::parse("https://example.org/").unwrap();
        let html = r#"<nav><a href="https://youtu.be/nav">Menu</a></nav>
          <main><figure><img src="/diagram.png" alt="Diagram"><figcaption>Architecture</figcaption></figure>
          <figure><img src="https://elsewhere.org/image.jpg"></figure>
          <iframe src="https://www.youtube.com/embed/ABcd1234567" title="Demo"></iframe>
          <a href="https://www.youtube.com.evil.org/watch?v=x">Fake</a>
          <video src="/play.mp4?token=secret"></video>
          <img src="/screen.jpg" alt="Settings screenshot"><img src="/separator.jpg" alt="">
          <video data-animated="true" poster="/cover.jpg"><source src="/demo.mp4"></video></main>"#;
        let media = page_media(&Document::from(html), &base);
        assert_eq!(media.len(), 4);
        assert_eq!(media[0].url, "https://example.org/diagram.png");
        assert_eq!(media[0].title, "Architecture");
        assert_eq!(media[1].title, "Demo");
        assert_eq!(media[2].title, "Settings screenshot");
        assert_eq!(media[3].url, "https://example.org/demo.mp4");
        assert_eq!(media[3].animated, Some(true));
        assert_eq!(media[3].poster.as_deref(), Some("https://example.org/cover.jpg"));
    }

    #[test]
    fn keeps_the_structure_of_an_article_and_nothing_else() {
        let base = Url::parse("https://a.example/post/").unwrap();
        let html = r#"<section style="x" onclick="y()"><p class="z">Hi <a href="../b" target="_blank">b</a><a href="javascript:x()">c</a></p><script>x()</script>
            <img src="https://wechat2rss.xlab.app/img-proxy/?k=1&u=https%3A%2F%2Fmmbiz.qpic.cn%2Fa%2F0%3Fwx_fmt%3Dpng"><img data-src="/late.png" src="data:image/gif;base64,x" alt="A" onerror="x()"><pre class="hl language-rust x"><code>fn</code></pre><td colspan="2">t</td></section>"#;
        let slim = slim(html, &base);
        assert!(slim.contains(r#"<p>Hi <a href="https://a.example/b">b</a><a>c</a></p>"#), "{slim}");
        assert!(slim.contains(r#"src="https://a.example/late.png""#) && slim.contains(r#"alt="A""#), "{slim}");
        assert!(slim.contains(r#"src="https://mmbiz.qpic.cn/a/0?wx_fmt=png""#), "{slim}");
        assert!(slim.contains(r#"<pre class="language-rust">"#), "{slim}");
        for gone in ["style", "onclick", "onerror", "script", "javascript", "data:", "target"] { assert!(!slim.contains(gone), "{gone}: {slim}") }
    }

    #[test]
    fn finds_the_story_among_menus_codes_and_the_imprint() {
        let url = Url::parse("https://news.example/detail/1").unwrap();
        let story_text = "<p>法新社26日援引公开飞行数据报道，美军从全美多地调遣至少22架空军加油机，向东南部集结，外界的猜测持续升温。</p>".repeat(8);
        let page = format!(r#"<html><body><noscript><h1>请开启javascript</h1></noscript><div class="top"><a href="/a">关于我们</a><a href="/b">网站声明</a></div>
            <div class="nav"><h3>首页</h3><h3>电报</h3><h3>话题</h3></div><div class="detail"><div class="content">{story_text}<p><img src="/map.png"></p></div></div>
            <div class="side"><img src="/qr.png"><a href="/app">扫描二维码下载</a></div><div class="foot"><a href="/x">友情链接</a> ©2026 版权所有 沪ICP备1号</div></body></html>"#);
        let found = story(&page, &url).unwrap();
        assert!(found.contains("法新社26日") && found.contains("map.png"), "{found}");
        for gone in ["javascript", "首页", "电报", "关于我们", "qr.png", "二维码", "版权所有"] { assert!(!found.contains(gone), "{gone}: {found}") }
        assert!(story("<body><h1>请开启 JavaScript 以便继续访问本网站的全部内容和服务</h1><p>很抱歉，当前没有启用 javascript，网站无法正常访问。请开启以便继续访问。请在浏览器设置中打开它，然后刷新这个页面，再继续浏览本站内容，谢谢您的配合与理解。</p></body>", &url).is_none());
    }

    #[test]
    fn reads_the_article_and_not_a_card_before_it() {
        let html = "<body><article><h3>Related</h3><p>Another story</p></article><article><h1>Title</h1><p>The story itself, which is longer.</p></article></body>";
        assert_eq!(page_text(html).1, "# Title\nThe story itself, which is longer.");
        let html = format!("<body><div><p>{}</p></div><article><p>Related</p></article></body>", "The story. ".repeat(20));
        assert!(page_text(&html).1.starts_with("The story."));
    }

    #[test]
    fn discovers_first_party_channels_without_assuming_a_platform() {
        let base = Url::parse("https://example.org").unwrap();
        let html = r#"<nav><a href="/news">News</a><a href="/login">Login</a></nav>
            <footer><a href="https://social.example.org/team?track=1">Team</a>
            <a href="https://user:pw@other.example.org/">Private</a></footer>"#;
        assert_eq!(publication_links(&Document::from(html), &base), ["https://example.org/news", "https://social.example.org/team"]);
    }

    #[test]
    fn reads_main_text_in_order_without_scripts_or_menus() {
        let (title, text) = page_text(r#"<html><head><title> SpaceCut ·  Agent 剪辑 </title><script>var x=1</script></head>
            <body><nav><a>菜单</a></nav><main><h1>给视频创作者的剪辑工具</h1><p>一次买断，
            永久调用素材。</p><ul><li>一键接入</li><li>MCP Ready</li></ul><button>下载</button></main>
            <footer>版权</footer></body></html>"#);
        assert_eq!(title, "SpaceCut · Agent 剪辑");
        assert!(text.starts_with("# 给视频创作者的剪辑工具\n一次买断， 永久调用素材。\n一键接入\nMCP Ready"), "{text}");
        assert!(!text.contains("菜单") && !text.contains("下载") && !text.contains("var x"), "{text}");
    }

    #[test]
    fn falls_back_to_visible_text_for_div_layouts() {
        let long = "内容".repeat(150);
        let (_, text) = page_text(&format!("<body><div><span>{long}</span></div><script>no()</script></body>"));
        assert_eq!(text, long);
    }

    #[test]
    #[ignore = "reads a live page: ONEBOX_TEST_PAGE_URL"]
    fn live_page() {
        let url = std::env::var("ONEBOX_TEST_PAGE_URL").unwrap();
        let page = read_page(&url).unwrap();
        println!("{} · {} chars\n{}", page.title, page.text.chars().count(), page.text.chars().take(600).collect::<String>());
    }

    #[test]
    fn keeps_to_public_addresses() {
        for ip in ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["104.21.1.1", "8.8.8.8", "2606:4700::1111"] {
            assert!(public(ip.parse().unwrap()), "{ip}");
        }
        assert!(public_address(&Url::parse("http://127.0.0.1:8080/").unwrap()).is_err());
        assert!(public_address(&Url::parse("http://localhost/").unwrap()).is_err());
        assert!(public_address(&Url::parse("file:///etc/passwd").unwrap()).is_err());
    }
}
