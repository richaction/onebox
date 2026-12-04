use super::{fetch, Source, Task, MAX_PAGE};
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
                    .filter(|v| (1..=4).contains(v))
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

pub(super) fn metadata(id: &str, file: &mut File, task: &dyn Task) -> Result<Value, String> {
    let mut api = Url::parse("https://cdn.syndication.twimg.com/tweet-result").unwrap();
    api.query_pairs_mut()
        .append_pair("id", id)
        .append_pair("lang", "en")
        .append_pair("token", "1");
    fetch(api, None, file, MAX_PAGE, task, false)?;
    let value: Value = serde_json::from_reader(file).map_err(|_| "无法解析 X 帖子")?;
    if value["id_str"].as_str() != Some(id) {
        return Err("无法读取这条公开 X 帖子".into());
    }
    Ok(value)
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

pub(super) fn video(value: &Value, selected: Option<usize>) -> Result<Source, String> {
    let media = value["mediaDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .find(|(i, media)| {
            selected.is_none_or(|index| index == i + 1)
                && matches!(media["type"].as_str(), Some("video" | "animated_gif"))
        })
        .map(|(_, media)| media)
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
}
