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
fn fetch(url: &Url, proxy: &Network, accept: &str) -> Result<(u16, Option<String>, Vec<u8>), String> {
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
    let read = request.stdout.take().expect("piped stdout").take(BODY_LIMIT).read_to_end(&mut body);
    if body.len() as u64 == BODY_LIMIT || read.is_err() {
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

/// Visible text in reading order: headings marked with #, one block per line, no scripts, menus or
/// page chrome when the page marks its main content.
pub(crate) fn page_text(html: &str) -> (String, String) {
    let doc = Document::from(html);
    let title = doc.select("head meta[property='og:title']").attr("content").map(|s| s.to_string())
        .unwrap_or_else(|| doc.select("head title").text().to_string());
    doc.select("script, style, noscript, template, svg, iframe, form, button, nav, [aria-hidden='true'], [hidden]").remove();
    let main = doc.select("main, article, [role='main']");
    let root: Selection = if main.exists() { main.first() } else { doc.select("body") };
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
    let mut url = Url::parse(href.trim()).map_err(|_| "网址无效".to_string())?;
    let proxy = Network::resolve();
    for _ in 0..=REDIRECTS {
        let (status, redirect, body) = fetch(&url, &proxy, accept)?;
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

// The same page includes hourly snapshots. Keep each topic's most recent
// appearance, without issuing a request per hour or adding up repeat counts.
fn x_trends(html: &str) -> Result<String, String> {
    let doc = Document::from(html);
    let timeline = doc.select("#timeline-container .list-container");
    let latest = timeline.iter().next().ok_or("X trends unavailable")?;
    let timestamp = latest.select("h3").attr("data-timestamp")
        .and_then(|s| s.parse::<f64>().ok()).ok_or("Missing trend timestamp")?;
    #[derive(serde::Serialize)]
    struct Trend {
        title: String,
        count: Option<u64>,
        rank: usize,
        previous: Option<usize>,
        timestamp: f64,
        appearances: usize,
        peak: usize,
    }
    let mut seen = std::collections::HashMap::<String, usize>::new();
    let mut topics = Vec::<Trend>::new();
    // Older snapshots are a reserve only when the current edition has too few new topics.
    let mut snapshots = timeline.iter().take(24).peekable();
    while let Some(card) = snapshots.next() {
        let Some(at) = card.select("h3").attr("data-timestamp")
            .and_then(|s| s.parse::<f64>().ok()) else { continue };
        if !(0.0..86400.0).contains(&(timestamp - at)) { continue }
        let mut in_snapshot = std::collections::HashSet::new();
        let previous: Vec<_> = snapshots.peek().map(|older| {
            older.select(".trend-card__list .trend-link").iter()
                .take(50).map(|a| a.text().trim().to_lowercase()).collect()
        }).unwrap_or_default();
        for (i, row) in card.select(".trend-card__list li").iter().take(50).enumerate() {
            let title = row.select(".trend-link").text().trim().to_owned();
            let key = title.to_lowercase();
            if title.is_empty() || title.len() > 500 || !in_snapshot.insert(key.clone()) { continue }
            if let Some(&index) = seen.get(&key) {
                let topic = &mut topics[index];
                topic.appearances += 1;
                topic.peak = topic.peak.min(i + 1);
                continue;
            }
            let count = row.select(".tweet-count").attr("data-count").and_then(|s| s.parse::<u64>().ok());
            let before = previous.iter().position(|name| *name == key).map(|n| n + 1);
            seen.insert(key, topics.len());
            topics.push(Trend {
                title, count, rank: i + 1, previous: before, timestamp: at,
                appearances: 1, peak: i + 1,
            });
        }
    }
    Ok(serde_json::json!({"timestamp":timestamp, "data":topics}).to_string())
}

// Scheduled requests are fixed public feeds, independent of the user's queries or documents.
#[tauri::command]
pub async fn daily_news_feed(webview: tauri::Webview, feed: String) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Invalid window".into());
    }
    tauri::async_runtime::spawn_blocking(move || fetch_daily_news(&feed))
        .await
        .map_err(|e| e.to_string())?
}

fn fetch_daily_news(feed: &str) -> Result<String, String> {
    let href = match feed {
        "weibo" => "https://60s.viki.moe/v2/weibo",
        "x" => "https://trends24.in/",
        "zhihu" => "https://60s.viki.moe/v2/zhihu",
        _ => return Err("Unknown feed".into()),
    };
    let (_, body) = download(href, "Accept: application/json, text/html, */*")?;
    let raw = String::from_utf8(body).map_err(|e| e.to_string())?;
    if feed == "x" { x_trends(&raw) } else { Ok(raw) }
}

/// Blocking: call it off the main thread.
pub(crate) fn read_page(href: &str) -> Result<PageText, String> {
    let (url, body) = download(href, "Accept: text/html,application/xhtml+xml")?;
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
    #[ignore = "reads three live public trends feeds"]
    fn live_daily_news() {
        for feed in ["weibo", "x", "zhihu"] {
            let raw = fetch_daily_news(feed).unwrap();
            let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
            let rows = parsed["data"].as_array().unwrap();
            assert!(rows.iter().any(|row| row["title"].as_str().is_some_and(|s| !s.is_empty())));
            println!("{feed}: {}", rows.len());
        }
    }

    #[test]
    fn keeps_latest_rank_per_x_topic_and_recent_departures() {
        let html = r#"<div id="timeline-container">
          <div class=list-container><h3 data-timestamp=1797907469.023></h3><ol class=trend-card__list>
          <li><a class=trend-link>#Topic</a><span class=tweet-count data-count=45989>46K</span></li>
          <li><a class=trend-link>New</a></li></ol></div>
          <div class=list-container><h3 data-timestamp=1797903869.023></h3><ol class=trend-card__list>
          <li><a class=trend-link>Old</a></li><li><a class=trend-link>#topic</a></li></ol></div>
          <div class=list-container><h3 data-timestamp=1797803869.023></h3><ol class=trend-card__list>
          <li><a class=trend-link>Stale</a></li></ol></div></div>"#;
        let parsed: serde_json::Value = serde_json::from_str(&x_trends(html).unwrap()).unwrap();
        let rows = parsed["data"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2]["title"], "Old");
        assert_eq!(rows[2]["timestamp"], 1797903869.023);
        assert_eq!(rows[0]["count"], 45989);
        assert_eq!(rows[0]["previous"], 2);
        assert_eq!(rows[0]["appearances"], 2);
        assert_eq!(rows[0]["peak"], 1);
        assert!(rows[1]["count"].is_null());
        assert!(x_trends("<h1>No timeline</h1>").is_err());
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
