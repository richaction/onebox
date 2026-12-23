//! FxTwitter transport and response mapping.
use super::{fetch, Task, MAX_PAGE};
use serde_json::{json, Value};
use std::fs::File;
use url::Url;

/// One request only. A miss is slow, and the caller also has the reader's session to turn to.
pub(super) fn fetch_post(id: &str, file: &mut File, task: &dyn Task) -> Result<Value, String> {
    let url = Url::parse(&format!("https://api.fxtwitter.com/2/status/{id}")).unwrap();
    fetch(url, None, file, MAX_PAGE, task, false)?;
    let value: Value =
        serde_json::from_reader(file).map_err(|_| "无法解析 FxTwitter 返回的数据")?;
    if value["status"]["id"].as_str() != Some(id) {
        return Err("无法读取这条公开 X 帖子".into());
    }
    Ok(value)
}

/// FxTwitter `status` → the embed fields this crate reads (`mediaDetails`, `text`, `article`).
pub(super) fn normalize(value: &Value, id: &str) -> Option<Value> {
    let status = &value["status"];
    if status["id"].as_str() != Some(id) {
        return None;
    }
    let media: Vec<Value> = status["media"]["all"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let without_query = |v: &Value| {
                let mut url = Url::parse(v.as_str()?).ok()?;
                url.set_query(None);
                Some(url.to_string())
            };
            match item["type"].as_str()? {
                "photo" => {
                    Some(json!({"type": "photo", "media_url_https": without_query(&item["url"])?}))
                }
                kind @ ("video" | "gif" | "animated_gif") => {
                    let mut variants = item["variants"].as_array().cloned().unwrap_or_default();
                    // The v2 response also lists MP4 and HLS renditions under formats.
                    for format in item["formats"].as_array().into_iter().flatten() {
                        if format["container"] == "mp4" {
                            variants.push(json!({
                                "content_type": "video/mp4",
                                "bitrate": format["bitrate"],
                                "url": format["url"],
                            }));
                        }
                    }
                    if item["format"].is_null() || item["format"] == "video/mp4" {
                        variants.push(json!({"content_type": "video/mp4", "url": item["url"]}));
                    }
                    Some(json!({
                        "type": if kind == "video" { "video" } else { "animated_gif" },
                        "media_url_https": item["thumbnail_url"],
                        "video_info": {"variants": variants, "duration_millis": item["duration"].as_f64().map(|s| s * 1000.0)},
                    }))
                }
                _ => None,
            }
        })
        .collect();
    let mut out = json!({
        "id_str": id,
        "text": status["text"],
        "mediaDetails": media,
        "user": {"screen_name": status["author"]["screen_name"]},
    });
    if let Some(article) = status["article"]["id"].as_str() {
        out["article"] = json!({"rest_id": article});
    }
    Some(out)
}
