use super::{fetch, fxtwitter, Source, Task, MAX_PAGE};
use serde_json::Value;
use std::fs::File;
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

/// Only contact a third party if the official response cannot satisfy the request.
pub(super) fn with_fallback<T>(
    task: &dyn Task,
    official: Result<T, String>,
    fallback: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    if task.cancelled() {
        return Err("已取消".into());
    }
    official.or_else(|primary| {
        let result = fallback();
        if task.cancelled() {
            return Err("已取消".into());
        }
        result.map_err(|secondary| {
            format!("X 解析失败（官方：{primary}；FxTwitter：{secondary}）")
        })
    })
}

pub(super) fn resolve<T>(
    id: &str,
    file: &mut File,
    task: &dyn Task,
    extract: impl Fn(&Value) -> Result<T, String>,
) -> Result<T, String> {
    let primary = official_metadata(id, file, task).and_then(|post| extract(&post));
    with_fallback(task, primary, || {
        let value = fxtwitter::fetch_post(id, file, task)?;
        let post = fxtwitter::normalize(&value, id).ok_or("无法读取这条公开 X 帖子")?;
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

pub(super) fn video_cover(value: &Value, selected: Option<usize>) -> Option<Url> {
    let media = video_item(value, selected)?;
    cdn_url(&media["media_url_https"], "pbs.twimg.com")
}

pub(super) fn video(value: &Value, selected: Option<usize>) -> Result<Source, String> {
    let media = video_item(value, selected)
        .ok_or("这条 X 链接没有可下载的公开视频")?;
    let variants = media["video_info"]["variants"]
        .as_array()
        .ok_or("X 未提供可下载的 MP4 视频")?;
    let (_, url) = variants
        .iter()
        .filter(|v| v["content_type"] == "video/mp4")
        .filter_map(|v| {
            Some((
                v["bitrate"].as_u64().unwrap_or(0),
                cdn_url(&v["url"], "video.twimg.com")?,
            ))
        })
        .max_by_key(|(rate, _)| *rate)
        .ok_or("X 未提供可下载的 MP4 视频")?;
    let title = value["text"]
        .as_str()
        .unwrap_or("")
        .split_whitespace()
        .take_while(|word| !word.starts_with("https://t.co/"))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(Source {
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
    fn tries_the_backup_only_after_failure_and_preserves_both_errors() {
        let active = Probe(false);
        let forbidden = || Err::<i32, _>("服务器返回 HTTP 403".to_string());
        assert_eq!(with_fallback(&active, Ok(1), || panic!()), Ok(1));
        assert_eq!(with_fallback(&active, forbidden(), || Ok(2)), Ok(2));
        assert_eq!(
            with_fallback(&active, forbidden(), forbidden).unwrap_err(),
            "X 解析失败（官方：服务器返回 HTTP 403；FxTwitter：服务器返回 HTTP 403）"
        );
        let result = with_fallback(&active, forbidden(), || Err("服务器返回 HTTP 502".into()));
        assert_eq!(result.unwrap_err(), "X 解析失败（官方：服务器返回 HTTP 403；FxTwitter：服务器返回 HTTP 502）");
        assert_eq!(with_fallback(&Probe(true), forbidden(), || panic!()).unwrap_err(), "已取消");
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
        assert_eq!(source.media.path(), "/high.mp4");
        assert_eq!(source.cover.unwrap().path(), "/thumb.jpg");
        assert_eq!(video(&tweet, None).unwrap().media.path(), "/high.mp4");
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
