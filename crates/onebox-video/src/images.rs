use super::{fetch, prefix, x, Task};
use serde_json::Value;
use std::path::Path;
use tempfile::NamedTempFile;
use url::Url;

pub(crate) const MAX_IMAGE: u64 = 32 * 1024 * 1024;
pub struct Image {
    pub file: NamedTempFile,
    pub name: String,
}

fn post_photos(value: &Value, selected: Option<usize>, size: &str) -> Result<Vec<Url>, String> {
    let mut urls = Vec::new();
    for (i, media) in value["mediaDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .take(x::MAX_MEDIA)
        .enumerate()
    {
        if selected.is_some_and(|index| index != i + 1) || media["type"] != "photo" {
            continue;
        }
        let mut url = media["media_url_https"]
            .as_str()
            .and_then(|s| Url::parse(s).ok())
            .filter(|url| {
                url.scheme() == "https"
                    && url.host_str() == Some("pbs.twimg.com")
                    && url.path().starts_with("/media/")
            })
            .ok_or("X 返回了无效的图片地址")?;
        url.query_pairs_mut().append_pair("name", size);
        urls.push(url);
    }
    if urls.is_empty() {
        return Err("这条 X 链接没有可下载的公开图片".into());
    }
    Ok(urls)
}

/// How many photos an X post has, and which one the link points at (`/photo/n`).
#[derive(Debug, PartialEq)]
pub struct PostPhotos {
    pub total: usize,
    pub selected: Option<usize>,
    pub thumbnail: Option<String>,
    /// Zero-based index among photos only (the media position can include videos).
    pub initial_index: Option<usize>,
}

/// Looks up an X post link before downloading. Other links, and X links that are
/// not photo posts, give `None` so the caller keeps its normal flow.
pub fn post_photo_count(link: &str, dir: &Path, task: &dyn Task) -> Result<Option<PostPhotos>, String> {
    let Ok(url) = Url::parse(link) else {
        return Ok(None);
    };
    let Ok(Some((id, selected))) = x::post(&url, "photo") else {
        return Ok(None);
    };
    let mut file = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    x::resolve(id, file.as_file_mut(), task, x::Provider::FxTwitter, |post| Ok(count_photos(post, selected)))
}

fn count_photos(value: &Value, selected: Option<usize>) -> Option<PostPhotos> {
    let total = post_photos(value, None, "orig").map_or(0, |urls| urls.len());
    if total == 0 {
        return None;
    }
    let thumbnail = post_photos(value, selected, "small")
        .ok()
        .and_then(|urls| urls.into_iter().next())
        .map(String::from);
    let initial_index = match selected {
        None => Some(0),
        Some(position) => value["mediaDetails"].as_array()?.iter().take(x::MAX_MEDIA)
            .enumerate().filter(|(_, media)| media["type"] == "photo")
            .position(|(index, _)| index + 1 == position),
    };
    Some(PostPhotos { total, selected, thumbnail, initial_index })
}

pub(crate) fn image_extension(data: &[u8]) -> Option<&'static str> {
    infer::get(data).map(|kind| kind.extension()).filter(|ext| {
        matches!(
            *ext,
            "jpg" | "png" | "gif" | "webp" | "bmp" | "ico" | "avif"
        )
    })
}

/// Which photos of an X post a link resolves to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Scope {
    /// The photo a `/photo/n` link names, or every photo of a plain post link.
    Linked,
    /// Every photo of the post, even when the link names one.
    All,
}

/// Resolves a link to the image URLs it stands for, without downloading them.
pub fn sources(link: &str, dir: &Path, task: &dyn Task, scope: Scope) -> Result<Vec<Url>, String> {
    let url = Url::parse(link).map_err(|_| "图片链接无效")?;
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅支持公共 HTTPS 图片链接".into());
    }
    let Some((id, selected)) = x::post(&url, "photo")? else {
        return Ok(vec![url]);
    };
    let mut metadata = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    let selected = if scope == Scope::All { None } else { selected };
    x::resolve(id, metadata.as_file_mut(), task, x::Provider::FxTwitter, |post| post_photos(post, selected, "orig"))
}

/// Downloads one image URL and checks that it really is a supported image.
pub fn fetch_image(url: Url, dir: &Path, task: &dyn Task) -> Result<Image, String> {
    let mut file = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    let resolved = fetch(url, None, file.as_file_mut(), MAX_IMAGE, task, true)?;
    let ext = image_extension(&prefix(file.as_file_mut())?)
        .ok_or("链接未返回支持的图片，请使用图片直链或公开 X 图帖")?;
    let stem = resolved
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .and_then(|name| Path::new(name).file_stem())
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("image");
    let stem = percent_encoding::percent_decode_str(stem).decode_utf8_lossy();
    Ok(Image {
        file,
        name: format!("{stem}.{ext}"),
    })
}

pub fn download(link: &str, dir: &Path, task: &dyn Task) -> Result<Vec<Image>, String> {
    sources(link, dir, task, Scope::Linked)?
        .into_iter()
        .map(|url| fetch_image(url, dir, task))
        .collect()
}

#[cfg(test)]
pub(crate) mod tests_support {
    pub(crate) fn photos(value: &serde_json::Value) -> Vec<String> {
        super::post_photos(value, None, "orig")
            .unwrap()
            .into_iter()
            .map(String::from)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_links_resolve_to_themselves_without_a_request() {
        struct Offline;
        impl Task for Offline {
            fn cancelled(&self) -> bool {
                false
            }
            fn progress(&self, _: u64, _: Option<u64>) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let link = "https://example.com/a/photo_003.jpg";
        for scope in [Scope::Linked, Scope::All] {
            let urls = sources(link, dir.path(), &Offline, scope).unwrap();
            assert_eq!(urls.iter().map(Url::as_str).collect::<Vec<_>>(), [link]);
        }
        assert!(sources("http://example.com/a.jpg", dir.path(), &Offline, Scope::All).is_err());
    }

    #[test]
    fn recognizes_x_and_twitter_photo_links() {
        for (link, index) in [
            ("https://x.com/one/status/42", None),
            ("https://twitter.com/one/status/42/photo/3?s=20", Some(3)),
            ("https://x.com/i/web/status/42", None),
        ] {
            let url = Url::parse(link).unwrap();
            assert_eq!(x::post(&url, "photo").unwrap(), Some(("42", index)));
        }
        assert!(x::post(
            &Url::parse("https://x.com/one/status/42/photo/0").unwrap(),
            "photo"
        )
        .is_err());
    }

    #[test]
    fn selects_original_photos_by_media_position_and_ignores_video_thumbnails() {
        let tweet = serde_json::json!({"id_str":"42","mediaDetails":[
            {"type":"photo","media_url_https":"https://pbs.twimg.com/media/A.jpg"},
            {"type":"video","media_url_https":"https://pbs.twimg.com/media/preview.jpg"},
            {"type":"photo","media_url_https":"https://pbs.twimg.com/media/B.png"}
        ]});
        let all = post_photos(&tweet, None, "orig").unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(
            all[0].as_str(),
            "https://pbs.twimg.com/media/A.jpg?name=orig"
        );
        assert_eq!(post_photos(&tweet, Some(3), "orig").unwrap(), all[1..]);
        assert_eq!(
            count_photos(&tweet, Some(3)),
            Some(PostPhotos {
                total: 2,
                selected: Some(3),
                initial_index: Some(1),
                thumbnail: Some("https://pbs.twimg.com/media/B.png?name=small".into()),
            })
        );
        assert_eq!(count_photos(&serde_json::json!({"mediaDetails": []}), None), None);
        assert!(post_photos(&tweet, Some(2), "orig").is_err());
        assert!(image_extension(b"<!doctype html>").is_none());
    }

    #[test]
    #[ignore = "requires ONEBOX_TEST_X_PHOTO, a live X photo link"]
    fn counts_and_downloads_live_post() {
        struct Live(Option<String>);
        impl Task for Live {
            fn cancelled(&self) -> bool {
                false
            }
            fn progress(&self, _: u64, _: Option<u64>) {}
            fn x_proxy(&self) -> Option<(&str, &str)> {
                Some((self.0.as_deref()?, ""))
            }
        }
        let link = std::env::var("ONEBOX_TEST_X_PHOTO").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let task = Live(std::env::var("HTTPS_PROXY").ok());
        let info = post_photo_count(&link, dir.path(), &task).unwrap().unwrap();
        println!("photos: {} selected: {:?}", info.total, info.selected);
        let thumbnail = Url::parse(info.thumbnail.as_deref().unwrap()).unwrap();
        assert!(thumbnail.query_pairs().any(|(key, value)| key == "name" && value == "small"));
        let preview = fetch_image(thumbnail, dir.path(), &task).unwrap();
        assert!(preview.file.as_file().metadata().unwrap().len() > 0);
        let one = download(&link, dir.path(), &task).unwrap();
        assert_eq!(one.len(), usize::from(info.selected.is_some()).max(1).min(info.total));
        println!("downloaded {} · {} bytes", one[0].name, one[0].file.as_file().metadata().unwrap().len());
    }

    #[test]
    #[ignore = "downloads a public X photo over the network"]
    fn downloads_public_x_photo() {
        struct Live(Option<String>);
        impl Task for Live {
            fn cancelled(&self) -> bool {
                false
            }
            fn progress(&self, _: u64, _: Option<u64>) {}
            fn x_proxy(&self) -> Option<(&str, &str)> {
                Some((self.0.as_deref()?, ""))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let task = Live(std::env::var("HTTPS_PROXY").ok());
        let photos = download(
            "https://x.com/TheEllenShow/status/440322224407314432/photo/1",
            dir.path(),
            &task,
        )
        .unwrap();
        assert_eq!(photos.len(), 1);
        assert!(photos[0].name.ends_with(".jpg"));
        assert!(photos[0].file.as_file().metadata().unwrap().len() > 10000);
    }
}
