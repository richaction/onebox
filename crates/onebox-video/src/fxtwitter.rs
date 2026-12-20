//! FxTwitter transport and response mapping. The caller controls when to fall back.
use super::{fetch, http_error, Task, MAX_PAGE};
use serde_json::{json, Value};
use std::fs::File;
use url::Url;

pub(super) fn fetch_post(id: &str, file: &mut File, task: &dyn Task) -> Result<Value, String> {
    let url = Url::parse(&format!("https://api.fxtwitter.com/2/status/{id}")).unwrap();
    // The same public post can transiently return 404 and then 200. Only retry
    // this metadata lookup, never a media download or a denied request.
    retry_missing(task, || {
        fetch(url.clone(), None, file, MAX_PAGE, task, false)
    })?;
    let value: Value =
        serde_json::from_reader(file).map_err(|_| "无法解析 FxTwitter 返回的数据")?;
    if value["status"]["id"].as_str() != Some(id) {
        return Err("无法读取这条公开 X 帖子".into());
    }
    Ok(value)
}

fn retry_missing<T>(
    task: &dyn Task,
    mut request: impl FnMut() -> Result<T, String>,
) -> Result<T, String> {
    let mut result = request();
    for delay in [350, 1200] {
        if !matches!(&result, Err(error) if error == &http_error(404)) {
            break;
        }
        for _ in 0..delay / 50 {
            if task.cancelled() {
                return Err("已取消".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        if task.cancelled() {
            return Err("已取消".into());
        }
        result = request();
    }
    result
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

#[cfg(test)]
mod tests {
    use super::*;

    struct Active;
    impl Task for Active {
        fn cancelled(&self) -> bool {
            false
        }
        fn progress(&self, _: u64, _: Option<u64>) {}
    }

    #[test]
    fn bounds_missing_post_retries_and_stops_on_denial_or_rate_limit() {
        for (status, count) in [(404, 3), (403, 1), (429, 1)] {
            let mut calls = 0;
            let result = retry_missing(&Active, || {
                calls += 1;
                Err::<(), _>(http_error(status))
            });
            assert_eq!(result, Err(http_error(status)));
            assert_eq!(calls, count);
        }
    }
}
