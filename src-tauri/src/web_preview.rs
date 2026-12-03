use dom_query::Document;
use serde::Serialize;
use std::io::Read;
use std::process::{Command, Stdio};
use tauri::Url;

#[derive(Serialize)]
pub(crate) struct WebPreview {
    title: String,
    description: String,
    image: Option<String>,
    icon: Option<String>,
}

pub(crate) fn web_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
}

fn metadata(html: &str, url: &Url) -> WebPreview {
    let doc = Document::from(html);
    let meta = |selector| doc.select(selector).attr("content").map(|s| s.to_string());
    let title = meta("head meta[property='og:title']")
        .unwrap_or_else(|| doc.select("head title").text().to_string());
    let description = meta("head meta[property='og:description']")
        .or_else(|| meta("head meta[name='description']"))
        .unwrap_or_default();
    let asset_url = |src: &str| url.join(src.trim()).ok().filter(web_url).map(String::from);
    let image = meta("head meta[property='og:image']").and_then(|src| asset_url(&src));
    let icon = doc
        .select("head link[rel~='icon']")
        .attr("href")
        .and_then(|src| asset_url(&src));
    WebPreview {
        title: title.trim().chars().take(300).collect(),
        description: description.trim().chars().take(1500).collect(),
        image,
        icon,
    }
}

#[tauri::command]
pub(crate) async fn web_link_preview(href: String) -> Result<WebPreview, String> {
    let url = Url::parse(&href).map_err(|err| err.to_string())?;
    if !web_url(&url) {
        return Err("expected a web address".into());
    }
    tokio::task::spawn_blocking(move || {
        // Read only the document head even when a site ignores the HTTP range.
        const LIMIT: u64 = 256 * 1024;
        let mut request = Command::new("curl")
            .args([
                "--disable",
                "--globoff",
                "--silent",
                "--fail",
                "--location",
                "--proto",
                "=http,https",
                "--proto-redir",
                "=http,https",
                "--max-redirs",
                "3",
                "--connect-timeout",
                "3",
                "--max-time",
                "6",
                "--range",
                "0-262143",
                "--header",
                "Accept: text/html",
                "--url",
                url.as_str(),
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|err| err.to_string())?;
        let mut bytes = Vec::new();
        let read = request
            .stdout
            .take()
            .unwrap()
            .take(LIMIT)
            .read_to_end(&mut bytes);
        if bytes.len() as u64 == LIMIT || read.is_err() {
            let _ = request.kill();
        }
        let status = request.wait().map_err(|err| err.to_string())?;
        read.map_err(|err| err.to_string())?;
        if !status.success() && bytes.len() as u64 != LIMIT {
            return Err("无法读取网页摘要".into());
        }
        Ok(metadata(&String::from_utf8_lossy(&bytes), &url))
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_page_metadata_and_resolves_relative_images() {
        let url = Url::parse("https://example.org/docs/page").unwrap();
        let card = metadata(
            r#"<head><title>Docs</title><meta property="og:title" content="A &amp; B">
            <link rel="shortcut icon" href="../icon.png"><meta name="description" content="Summary"><meta property="og:image" content="/cover.png"></head>"#,
            &url,
        );
        assert_eq!(card.title, "A & B");
        assert_eq!(card.description, "Summary");
        assert_eq!(card.image.as_deref(), Some("https://example.org/cover.png"));
        assert_eq!(card.icon.as_deref(), Some("https://example.org/icon.png"));
        assert!(metadata(
            r#"<meta property="og:image" content="file:///private/file">"#,
            &url
        )
        .image
        .is_none());
    }
}
