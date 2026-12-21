use super::{fetch, fxtwitter, Source, Task, MAX_PAGE};
use serde_json::Value;
use std::fs::File;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::Url;

pub(super) fn post<'a>(
    url: &'a Url,
    kind: &str,
) -> Result<Option<(&'a str, Option<usize>)>, String> {
    if !matches!(
        url.host_str(),
        Some(
            "x.com"
                | "www.x.com"
                | "mobile.x.com"
                | "twitter.com"
                | "www.twitter.com"
                | "mobile.twitter.com"
        )
    ) {
        return Ok(None);
    }
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅支持公共 HTTPS 地址".into());
    }
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    let rest = match parts.as_slice() {
        ["i", "web", "status", rest @ ..] | [_, "status", rest @ ..] => rest,
        ["i", "videos", "tweet", rest @ ..] if kind == "video" => rest,
        _ => return Err("请粘贴公开 X 帖子或对应的媒体链接".into()),
    };
    let (id, index) = match rest {
        [id] => (*id, None),
        [id, suffix, index] if *suffix == kind => (
            *id,
            Some(
                index
                    .parse::<usize>()
                    .ok()
                    .filter(|v| (1..=MAX_MEDIA).contains(v))
                    .ok_or("X 媒体序号无效")?,
            ),
        ),
        _ => return Err("请粘贴公开 X 帖子或对应的媒体链接".into()),
    };
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|v| v.is_ascii_digit()) {
        return Err("X 帖子编号无效".into());
    }
    Ok(Some((id, index)))
}

/// Posts may carry more than four media items now; links number them from 1.
pub(super) const MAX_MEDIA: usize = 20;

pub(super) fn official_metadata(id: &str, file: &mut File, task: &dyn Task) -> Result<Value, String> {
    let mut api = Url::parse("https://cdn.syndication.twimg.com/tweet-result").unwrap();
    api.query_pairs_mut()
        .append_pair("id", id)
        .append_pair("lang", "en")
        .append_pair("token", "1");
    fetch(api, None, file, MAX_PAGE, task, false).and_then(|_| {
        let value: Value = serde_json::from_reader(&mut *file).map_err(|_| "无法解析 X 帖子")?;
        if value["id_str"].as_str() == Some(id) {
            Ok(value)
        } else if value["__typename"] == "TweetTombstone" {
            Err("这条帖子被 X 标记为敏感内容，需要登录才能查看".into())
        } else {
            Err("无法读取这条公开 X 帖子".into())
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Provider {
    Official,
    FxTwitter,
}

pub(super) fn with_fallback<T>(
    task: &dyn Task,
    first: Provider,
    mut attempt: impl FnMut(Provider) -> Result<T, String>,
) -> Result<T, String> {
    use Provider::*;
    if task.cancelled() {
        return Err("已取消".into());
    }
    let primary = attempt(first);
    if task.cancelled() {
        return Err("已取消".into());
    }
    primary.or_else(|error| {
        let result = attempt(match first {
            Official => FxTwitter,
            FxTwitter => Official,
        });
        if task.cancelled() {
            return Err("已取消".into());
        }
        result.map_err(|other| {
            // Keep error labels stable for nativeMessage in both languages.
            let (official, fx) = match first {
                Official => (error, other),
                FxTwitter => (other, error),
            };
            if [&official, &fx].iter().all(|e| e.trim_start_matches("X ") == "未返回文章正文") {
                return "未能读取公开 X 文章或长帖，请检查链接或插入原始链接".into();
            }
            if official == fx {
                return official;
            }
            format!("X 解析失败（官方：{official}；FxTwitter：{fx}）")
        })
    })
}

pub(super) fn resolve<T>(
    id: &str,
    file: &mut File,
    task: &dyn Task,
    first: Provider,
    extract: impl Fn(&Value) -> Result<T, String>,
) -> Result<T, String> {
    with_fallback(task, first, |provider| {
        let post = match provider {
            Provider::Official => official_metadata(id, file, task)?,
            Provider::FxTwitter => {
                let value = fxtwitter::fetch_post(id, file, task)?;
                fxtwitter::normalize(&value, id).ok_or("无法读取这条公开 X 帖子")?
            }
        };
        extract(&post)
    })
}

fn cdn_url(value: &Value, host: &str) -> Option<Url> {
    let url = Url::parse(value.as_str()?).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

pub(super) fn post_previews(post: &Value) -> Vec<Value> {
    post["mediaDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .take(MAX_MEDIA)
        .enumerate()
        .filter_map(|(index, item)| {
            let url = cdn_url(&item["media_url_https"], "pbs.twimg.com").map(String::from);
            match item["type"].as_str()? {
                "photo" => Some(serde_json::json!({"kind": "image", "url": url?})),
                "animated_gif" => Some(serde_json::json!({
                    "kind": "video", "animated": true, "poster": url, "index": index + 1
                })),
                "video" => Some(serde_json::json!({
                    "kind": "video", "poster": url, "index": index + 1
                })),
                _ => None,
            }
        })
        .collect()
}

fn video_item(value: &Value, selected: Option<usize>) -> Option<&Value> {
    value["mediaDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .find(|(i, media)| {
            selected.is_none_or(|index| index == i + 1)
                && matches!(media["type"].as_str(), Some("video" | "animated_gif"))
        })
        .map(|(_, media)| media)
}

// Keep the last validated preview in memory so clicking Insert doesn't need
// a second metadata lookup. Never cache an error or the video itself.
struct Preview {
    id: String,
    selected: Option<usize>,
    created: Instant,
    source: Source,
}

static PREVIEW: Mutex<Option<Preview>> = Mutex::new(None);

fn cached_video(id: &str, selected: Option<usize>, consume: bool) -> Option<Source> {
    let mut slot = PREVIEW.lock().ok()?;
    let entry = slot.as_ref()?;
    if entry.created.elapsed() >= Duration::from_secs(300) {
        *slot = None;
        return None;
    }
    if entry.id != id || entry.selected != selected {
        return None;
    }
    if consume {
        slot.take().map(|p| p.source)
    } else {
        Some(entry.source.clone())
    }
}

pub(super) fn preview_cover(
    id: &str,
    selected: Option<usize>,
    file: &mut File,
    task: &dyn Task,
) -> Result<Url, String> {
    if task.cancelled() {
        return Err("已取消".into());
    }
    if let Some(url) = cached_video(id, selected, false).and_then(|s| s.cover) {
        return Ok(url);
    }
    let (cover, source) = resolve(id, file, task, Provider::FxTwitter, |post| {
        let cover = video_cover(post, selected).ok_or("没有可用的视频封面")?;
        Ok((cover, video(post, selected).ok()))
    })?;
    if let (Some(source), Ok(mut slot)) = (source, PREVIEW.lock()) {
        *slot = Some(Preview {
            id: id.to_owned(),
            selected,
            created: Instant::now(),
            source,
        });
    }
    Ok(cover)
}

pub(super) fn video_source(
    id: &str,
    selected: Option<usize>,
    file: &mut File,
    task: &dyn Task,
) -> Result<Source, String> {
    if task.cancelled() {
        return Err("已取消".into());
    }
    // Consume the entry so a retry after a failed CDN download gets fresh URLs.
    if let Some(source) = cached_video(id, selected, true) {
        return Ok(source);
    }
    resolve(id, file, task, Provider::FxTwitter, |post| video(post, selected))
}

fn video_cover(value: &Value, selected: Option<usize>) -> Option<Url> {
    let media = video_item(value, selected)?;
    cdn_url(&media["media_url_https"], "pbs.twimg.com")
}

fn mp4_urls(media: &Value) -> Vec<Url> {
    let mut sources: Vec<_> = media["video_info"]["variants"].as_array().into_iter().flatten()
        .filter(|v| v["content_type"] == "video/mp4")
        .filter_map(|v| Some((v["bitrate"].as_u64().unwrap_or(0), cdn_url(&v["url"], "video.twimg.com")?)))
        .collect();
    sources.sort_by_key(|(rate, _)| std::cmp::Reverse(*rate));
    let mut urls = Vec::new();
    for (_, url) in sources {
        if !urls.contains(&url) { urls.push(url); }
        if urls.len() == 4 { break; }
    }
    urls
}

pub(super) fn playback(post: &Value, selected: Option<usize>) -> Result<Value, String> {
    let media = video_item(post, selected).ok_or("这条 X 链接没有可下载的公开视频")?;
    let urls: Vec<String> = mp4_urls(media).into_iter().map(String::from).collect();
    if urls.is_empty() { return Err("X 未提供可下载的 MP4 视频".into()); }
    let duration = media["video_info"]["duration_millis"].as_f64();
    let poster = duration.filter(|ms| *ms > 0.0 && *ms <= 50.0)
        .and_then(|_| video_cover(post, selected)).map(String::from);
    Ok(serde_json::json!({"urls": urls, "still": poster}))
}

fn video(value: &Value, selected: Option<usize>) -> Result<Source, String> {
    let media = video_item(value, selected)
        .ok_or("这条 X 链接没有可下载的公开视频")?;
    let url = mp4_urls(media).into_iter().next().ok_or("X 未提供可下载的 MP4 视频")?;
    let title = value["text"]
        .as_str()
        .unwrap_or("")
        .split_whitespace()
        .take_while(|word| !word.starts_with("https://t.co/"))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(Source {
        animated_gif: media["type"] == "animated_gif",
        media: url,
        title: if title.is_empty() {
            "X 视频".into()
        } else {
            title.chars().take(100).collect()
        },
        cover: cdn_url(&media["media_url_https"], "pbs.twimg.com"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Probe(bool);
    impl Task for Probe {
        fn cancelled(&self) -> bool { self.0 }
        fn progress(&self, _: u64, _: Option<u64>) {}
    }

    #[test]
    fn prefers_the_requested_provider_and_keeps_error_labels_in_either_order() {
        use Provider::*;
        for (first, second) in [(FxTwitter, Official), (Official, FxTwitter)] {
            let mut calls = vec![];
            let result = with_fallback(&Probe(false), first, |provider| {
                calls.push(provider);
                Ok(1)
            });
            assert_eq!(result, Ok(1));
            assert_eq!(calls, [first]);
            calls.clear();
            let result = with_fallback(&Probe(false), first, |provider| {
                calls.push(provider);
                if provider == first {
                    Err("没有可用的视频封面".into())
                } else {
                    Ok(2)
                }
            });
            assert_eq!(result, Ok(2));
            assert_eq!(calls, [first, second]);
            let result = with_fallback(&Probe(false), first, |provider| {
                let code = if provider == Official { 403 } else { 502 };
                Err::<(), _>(crate::http_error(code))
            });
            assert_eq!(result.unwrap_err(), "X 解析失败（官方：服务器返回 HTTP 403；FxTwitter：服务器返回 HTTP 502）");
            let missing = with_fallback::<()>(&Probe(false), first, |provider| match provider {
                Official => Err("X 未返回文章正文".into()),
                FxTwitter => Err("未返回文章正文".into()),
            });
            assert_eq!(missing.unwrap_err(), "未能读取公开 X 文章或长帖，请检查链接或插入原始链接");
            assert_eq!(with_fallback::<()>(&Probe(true), first, |_| panic!()).unwrap_err(), "已取消");
        }
    }

    #[test]
    fn resolves_fx_formats_and_falls_back_to_the_direct_mp4() {
        let mut fx = json!({"status": {"id": "42", "media": {"all": [{
            "type": "video", "format": "video/mp4", "url": "https://video.twimg.com/default.mp4",
            "thumbnail_url": "https://pbs.twimg.com/cover.jpg",
            "formats": [
                {"container":"mp4", "bitrate": 950000, "url":"https://video.twimg.com/large.mp4"},
                {"container":"mp4", "bitrate": 632000, "url":"https://video.twimg.com/small.mp4"},
                {"container":"m3u8", "bitrate": 2000000, "url":"https://video.twimg.com/list.m3u8"},
                {"container":"mp4", "bitrate": 3000000, "url":"https://other.invalid/bad.mp4"}
            ]
        }]}}});
        let post = fxtwitter::normalize(&fx, "42").unwrap();
        assert_eq!(video_cover(&post, Some(1)).unwrap().path(), "/cover.jpg");
        assert_eq!(video(&post, Some(1)).unwrap().media.path(), "/large.mp4");
        assert_eq!(playback(&post, Some(1)).unwrap(), json!({
            "urls":["https://video.twimg.com/large.mp4","https://video.twimg.com/small.mp4","https://video.twimg.com/default.mp4"],
            "still":null
        }));
        fx["status"]["media"]["all"][0]["duration"] = json!(0.04);
        let brief = fxtwitter::normalize(&fx, "42").unwrap();
        assert_eq!(playback(&brief, Some(1)).unwrap()["still"], "https://pbs.twimg.com/cover.jpg");
        fx["status"]["media"]["all"][0]["formats"] = json!([]);
        let post = fxtwitter::normalize(&fx, "42").unwrap();
        assert_eq!(video(&post, Some(1)).unwrap().media.path(), "/default.mp4");
    }

    #[test]
    fn reuses_only_a_matching_recent_preview_and_consumes_it_on_insert() {
        let preview = |created| Preview {
            id: "42".into(),
            selected: Some(1),
            created,
            source: Source {
                animated_gif: false,
                media: Url::parse("https://video.twimg.com/a.mp4").unwrap(),
                title: String::new(),
                cover: Some(Url::parse("https://pbs.twimg.com/a.jpg").unwrap()),
            },
        };
        let mut file = tempfile::tempfile().unwrap();
        *PREVIEW.lock().unwrap() = Some(preview(Instant::now()));
        assert!(cached_video("43", Some(1), true).is_none());
        assert!(cached_video("42", Some(2), true).is_none());
        assert!(video_source("42", Some(1), &mut file, &Probe(true)).is_err());
        let cover = preview_cover("42", Some(1), &mut file, &Probe(false)).unwrap();
        assert_eq!(cover.path(), "/a.jpg");
        let source = video_source("42", Some(1), &mut file, &Probe(false)).unwrap();
        assert_eq!(source.media.path(), "/a.mp4");
        assert!(cached_video("42", Some(1), false).is_none());
        *PREVIEW.lock().unwrap() = Some(preview(Instant::now() - Duration::from_secs(301)));
        assert!(cached_video("42", Some(1), false).is_none());
    }

    #[test]
    fn previews_only_the_requested_video_even_without_an_mp4_variant() {
        let post = json!({"mediaDetails": [
            {"type": "photo", "media_url_https": "https://pbs.twimg.com/photo.jpg"},
            {"type": "video", "media_url_https": "https://pbs.twimg.com/cover.jpg"},
            {"type": "video", "media_url_https": "https://other.invalid/fake.jpg"}
        ]});
        assert_eq!(video_cover(&post, None).unwrap().path(), "/cover.jpg");
        assert_eq!(video_cover(&post, Some(2)), video_cover(&post, None));
        assert!(video_cover(&post, Some(1)).is_none());
        assert!(video_cover(&post, Some(3)).is_none());
    }

    #[test]
    fn previews_preserve_positions_without_exposing_playback_urls() {
        let post = json!({"mediaDetails": [
            {"type": "photo", "media_url_https": "https://pbs.twimg.com/media/img.jpg"},
            {"type": "video", "media_url_https": "https://pbs.twimg.com/media/thumb.jpg",
                "video_info": {"variants": [{"url": "https://video.twimg.com/movie.mp4"}]}},
            {"type": "photo", "media_url_https": "https://other.invalid/fake.jpg"},
            {"type": "animated_gif", "media_url_https": "https://pbs.twimg.com/media/gif.jpg"}
        ]});
        assert_eq!(post_previews(&post), vec![
            json!({"kind": "image", "url": "https://pbs.twimg.com/media/img.jpg"}),
            json!({"kind": "video", "poster": "https://pbs.twimg.com/media/thumb.jpg", "index": 2}),
            json!({"kind": "video", "animated": true, "poster": "https://pbs.twimg.com/media/gif.jpg", "index": 4}),
        ]);
    }

    #[test]
    fn resolves_the_selected_video_and_its_highest_bitrate_mp4() {
        let tweet = json!({"mediaDetails": [
            {"type": "photo"},
            {"type": "video", "media_url_https": "https://pbs.twimg.com/thumb.jpg", "video_info": {"variants": [
                {"content_type": "application/x-mpegURL", "url": "https://video.twimg.com/list.m3u8"},
                {"content_type": "video/mp4", "bitrate": 100, "url": "https://video.twimg.com/high.mp4"},
                {"content_type": "video/mp4", "bitrate": 10, "url": "https://video.twimg.com/low.mp4"}
            ]}},
            {"type": "animated_gif", "video_info": {"variants": [
                {"content_type": "video/mp4", "url": "https://video.twimg.com/anim.mp4"}
            ]}}
        ]});
        let url = Url::parse("https://twitter.com/example/status/42/video/2?s=12").unwrap();
        let (id, index) = post(&url, "video").unwrap().unwrap();
        assert_eq!(id, "42");
        let source = video(&tweet, index).unwrap();
        assert!(!source.animated_gif);
        assert_eq!(source.media.path(), "/high.mp4");
        assert_eq!(source.cover.unwrap().path(), "/thumb.jpg");
        assert_eq!(video(&tweet, None).unwrap().media.path(), "/high.mp4");
        assert!(video(&tweet, Some(3)).unwrap().animated_gif);
        assert_eq!(video(&tweet, Some(3)).unwrap().media.path(), "/anim.mp4");
        assert!(video(&tweet, Some(1)).is_err());
        assert!(video(&tweet, Some(4)).is_err());
        assert!(post(&url, "photo").is_err());
    }

    #[test]
    fn accepts_photo_numbers_beyond_four() {
        let url = Url::parse("https://x.com/a/status/42/photo/10").unwrap();
        assert_eq!(post(&url, "photo").unwrap(), Some(("42", Some(10))));
        let url = Url::parse("https://x.com/a/status/42/photo/21").unwrap();
        assert!(post(&url, "photo").is_err());
    }

    #[test]
    fn reshapes_fxtwitter_posts_for_sensitive_content() {
        let fx = json!({"code": 200, "status": {"id": "42", "text": "hi", "author": {"screen_name": "a"},
            "media": {"all": [
                {"type": "photo", "url": "https://pbs.twimg.com/media/A.jpg?name=orig"},
                {"type": "video", "url": "https://video.twimg.com/v.mp4", "thumbnail_url": "https://pbs.twimg.com/t.jpg"},
                {"type": "photo", "url": "https://pbs.twimg.com/media/B.png"}
            ]}}});
        let value = fxtwitter::normalize(&fx, "42").unwrap();
        let photos = crate::images::tests_support::photos(&value);
        assert_eq!(photos, ["https://pbs.twimg.com/media/A.jpg?name=orig", "https://pbs.twimg.com/media/B.png?name=orig"]);
        assert_eq!(video(&value, Some(2)).unwrap().media.as_str(), "https://video.twimg.com/v.mp4");
        assert!(fxtwitter::normalize(&fx, "43").is_none());
    }
}
