//! Resolve shared media and stream it into caller-owned staging.
pub mod article;
mod fxtwitter;
pub mod images;
#[cfg(target_os = "macos")]
mod public_player;
mod x;
mod youtube;

use curl::easy::{Easy, List};
use serde_json::Value;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    net::{IpAddr, ToSocketAddrs},
    path::Path,
    time::Duration,
};
use tempfile::NamedTempFile;
pub use url::Url;

const MAX_VIDEO: u64 = 1024 * 1024 * 1024;
const MAX_PAGE: u64 = 5 * 1024 * 1024;
const MOBILE: &str = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36";

pub struct Media {
    pub animated_gif: bool,
    pub video: NamedTempFile,
    /// Sound that came apart from the picture and still has to be joined to it.
    pub audio: Option<NamedTempFile>,
    pub extension: &'static str,
    pub title: String,
    pub cover: Option<(NamedTempFile, &'static str)>,
    /// The cover is 4:3 with black bars above and below a 16:9 picture.
    pub cover_padded: bool,
}

pub trait Task {
    fn cancelled(&self) -> bool;
    fn x_proxy(&self) -> Option<(&str, &str)> {
        None
    }
    fn progress(&self, received: u64, total: Option<u64>);
    /// A folder for large downloads that are not complete, so that a later attempt can go on with them.
    fn parts(&self) -> Option<&Path> {
        None
    }
    /// Reports a multi-file job reaching item `done` of `total`.
    fn step(&self, _done: usize, _total: usize) {}
}

pub fn share_url(text: &str) -> Result<Url, String> {
    let text = text.replace(r"\:", ":");
    let start = text.find("https://").ok_or("请输入 HTTPS 视频链接")?;
    let raw = text[start..]
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_end_matches(['。', '，', '！', '）', '】', '>', '"']);
    Url::parse(raw).map_err(|_| "视频链接无效".into())
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..128).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..32).contains(&b))
                || (a == 192
                    && (b == 168 || (b == 0 && (c == 0 || c == 2)) || (b == 88 && c == 99)))
                || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}

fn request(
    url: &Url,
    referer: Option<&str>,
    task: &dyn Task,
    patience: Duration,
) -> Result<Easy, String> {
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅支持公共 HTTPS 地址".into());
    }
    let host = url.host_str().ok_or("链接缺少域名")?;
    // Only the fixed X and YouTube metadata and media hosts may delegate DNS to a configured proxy.
    let proxy = match host {
        "pbs.twimg.com"
        | "video.twimg.com"
        | "api.fxtwitter.com" => task.x_proxy(),
        host if youtube::hosted(host) => task.x_proxy(),
        _ => None,
    };
    let mut easy = Easy::new();
    if let Some((proxy, bypass)) = proxy {
        easy.proxy(proxy).map_err(|e| e.to_string())?;
        easy.noproxy(bypass).map_err(|e| e.to_string())?;
    } else {
        easy.proxy("").map_err(|e| e.to_string())?;
        pin_public_host(&mut easy, host)?;
    }
    let setup = || -> Result<Easy, curl::Error> {
        easy.url(url.as_str())?;
        easy.useragent(MOBILE)?;
        easy.connect_timeout(patience)?;
        easy.timeout(Duration::from_secs(300))?;
        easy.low_speed_limit(1)?;
        easy.low_speed_time(Duration::from_secs(25))?;
        if let Some(origin) = referer {
            easy.referer(origin)?;
        }
        easy.progress(true)?;
        Ok(easy)
    };
    setup().map_err(|e| e.to_string())
}

fn pin_public_host(easy: &mut Easy, host: &str) -> Result<(), String> {
    let addresses: Vec<_> = (host.trim_matches(['[', ']']), 443)
        .to_socket_addrs()
        .map_err(|_| "无法解析媒体域名")?
        .map(|addr| addr.ip())
        .filter(|ip| public(*ip))
        .collect();
    let ip = addresses
        .iter()
        .find(|ip| ip.is_ipv4())
        .or(addresses.first())
        .ok_or("链接必须指向公网服务器")?;
    if host.parse::<std::net::Ipv4Addr>().is_err() && !host.starts_with('[') {
        let address = if ip.is_ipv6() {
            format!("[{ip}]")
        } else {
            ip.to_string()
        };
        let mut resolve = List::new();
        resolve
            .append(&format!("{host}:443:{address}"))
            .map_err(|e| e.to_string())?;
        easy.resolve(resolve).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn http_error(status: u32) -> String {
    format!("服务器返回 HTTP {status}")
}

/// How long each attempt may take to connect, in milliseconds. Through a proxy a connection is there in a moment or,
/// every now and then, never. A new one is then quicker than waiting. The later ones have time for slow networks.
const CONNECTING: [u64; 5] = [1_200, 2_000, 4_000, 8_000, 12_000];
const ATTEMPTS: usize = CONNECTING.len();
const UNREACHABLE: &str = "连接失败";

/// Whether an operation failed for the route to the server, not for what the server answered.
pub fn unreachable(error: &str) -> bool {
    error.starts_with(UNREACHABLE)
}

/// A proxy can take long to reach a server once and answer at once the next time.
fn passing(error: &curl::Error) -> bool {
    error.is_operation_timedout() || error.is_couldnt_connect() || error.is_ssl_connect_error()
        || error.is_got_nothing() || error.is_recv_error() || error.is_send_error()
}

fn fetch(
    mut url: Url,
    referer: Option<&str>,
    file: &mut File,
    limit: u64,
    task: &dyn Task,
    report: bool,
) -> Result<Url, String> {
    let (mut redirects, mut failures) = (0, 0);
    while redirects < 6 {
        if task.cancelled() {
            return Err("已取消".into());
        }
        let mut easy = request(&url, referer, task, Duration::from_millis(CONNECTING[failures]))?;
        file.set_len(0)
            .and_then(|_| file.seek(SeekFrom::Start(0)))
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        let available = rustix::fs::fstatvfs(&*file)
            .ok()
            .map(|fs| fs.f_bavail.saturating_mul(fs.f_frsize));
        #[cfg(not(unix))]
        let available: Option<u64> = None;
        let mut written = 0u64;
        let mut fault = None;
        let mut last = std::time::Instant::now();
        let result = {
            let mut stream = easy.transfer();
            stream
                .write_function(|bytes| {
                    written += bytes.len() as u64;
                    if available.is_some_and(|space| written > space) {
                        fault = Some("磁盘空间不足".to_owned());
                        return Ok(0);
                    }
                    if written > limit {
                        fault = Some("媒体超过大小限制".to_owned());
                        return Ok(0);
                    }
                    if let Err(e) = file.write_all(bytes) {
                        fault = Some(e.to_string());
                        return Ok(0);
                    }
                    Ok(bytes.len())
                })
                .map_err(|e| e.to_string())?;
            stream
                .progress_function(|total, received, _, _| {
                    if report && last.elapsed() >= Duration::from_millis(150) {
                        task.progress(received as u64, (total > 0.).then_some(total as u64));
                        last = std::time::Instant::now();
                    }
                    !task.cancelled()
                })
                .map_err(|e| e.to_string())?;
            stream.perform()
        };
        if task.cancelled() {
            return Err("已取消".into());
        }
        if let Some(error) = fault {
            return Err(error);
        }
        if let Err(error) = result {
            if written > 0 || !passing(&error) {
                return Err(format!("请求失败 · {error}"));
            }
            failures += 1;
            if failures < ATTEMPTS {
                continue;
            }
            let host = url.host_str().unwrap_or_default();
            return Err(format!("{UNREACHABLE}，已试 {ATTEMPTS} 次，请检查网络或更换代理节点（{host}）"));
        }
        let status = easy.response_code().map_err(|e| e.to_string())?;
        if (300..400).contains(&status) {
            let next = easy
                .redirect_url()
                .map_err(|e| e.to_string())?
                .ok_or("重定向地址缺失")?;
            url = url.join(next).map_err(|_| "重定向地址无效")?;
            redirects += 1;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(http_error(status));
        }
        file.rewind().map_err(|e| e.to_string())?;
        return Ok(url);
    }
    Err("链接重定向过多".into())
}

fn douyin(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        ["douyin.com", "iesdouyin.com"]
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
    })
}

fn work_id(url: &Url) -> Option<String> {
    if !douyin(url) {
        return None;
    }
    let parts: Vec<_> = url.path_segments()?.collect();
    let id = parts
        .windows(2)
        .find(|s| s[0] == "video")
        .map(|s| s[1].to_owned())
        .or_else(|| {
            url.query_pairs()
                .find(|(k, _)| k == "aweme_id")
                .map(|(_, v)| v.into_owned())
        })?;
    ((8..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

#[derive(Clone)]
struct Source {
    animated_gif: bool,
    media: Url,
    title: String,
    cover: Option<Url>,
}
fn media_url(value: &Value) -> Option<Url> {
    let raw = value
        .as_str()
        .or_else(|| value["url_list"][0].as_str())
        .or_else(|| value["urlList"][0].as_str())?;
    let mut url = Url::parse(raw).ok()?;
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?
    }
    (url.scheme() == "https").then_some(url)
}
fn find_work(value: &Value, id: &str) -> Option<Source> {
    if let Some(obj) = value.as_object() {
        let matches = ["aweme_id", "awemeId", "id"].iter().any(|key| {
            obj.get(*key).is_some_and(|v| {
                v.as_str() == Some(id) || v.as_u64().is_some_and(|n| n.to_string() == id)
            })
        });
        if matches && value["images"].as_array().is_none_or(Vec::is_empty) {
            let video = &value["video"];
            if let Some(media) = [
                "play_addr",
                "playAddr",
                "playUrl",
                "playAddrH264",
                "play_api",
            ]
            .iter()
            .find_map(|k| media_url(&video[*k]))
            {
                return Some(Source {
                    animated_gif: false,
                    media,
                    title: value["desc"]
                        .as_str()
                        .or(value["title"].as_str())
                        .unwrap_or("抖音视频")
                        .into(),
                    cover: ["cover", "origin_cover", "originCover", "dynamic_cover"]
                        .iter()
                        .find_map(|k| media_url(&video[*k])),
                });
            }
        }
        return obj.values().find_map(|v| find_work(v, id));
    }
    value.as_array()?.iter().find_map(|v| find_work(v, id))
}
fn parse_work(page: &str, id: &str) -> Option<Source> {
    if let Ok(v) = serde_json::from_str(page) {
        return find_work(&v, id);
    }
    for script in page.split("<script").skip(1) {
        let Some((_, body)) = script.split_once('>') else {
            continue;
        };
        let body = body.split("</script>").next()?.trim();
        let decoded = if body.starts_with("%7B") || body.starts_with("%7b") {
            percent_encoding::percent_decode_str(body).decode_utf8_lossy()
        } else {
            body.into()
        };
        if let Some(start) = decoded.find('{') {
            if let Some(Ok(value)) = serde_json::Deserializer::from_str(&decoded[start..])
                .into_iter::<Value>()
                .next()
            {
                if let Some(work) = find_work(&value, id) {
                    return Some(work);
                }
            }
        }
    }
    None
}

pub fn video_extension(data: &[u8]) -> Option<&'static str> {
    if data.len() >= 16
        && data.get(4..8) == Some(b"ftyp")
        && !matches!(
            &data[8..12],
            b"avif" | b"avis" | b"heic" | b"heix" | b"mif1" | b"m4a " | b"M4A "
        )
    {
        Some(if data.get(8..12) == Some(b"qt  ") {
            "mov"
        } else {
            "mp4"
        })
    } else if data.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && data.windows(4).any(|s| s == b"webm") {
        Some("webm")
    } else {
        None
    }
}
fn prefix(file: &mut File) -> Result<Vec<u8>, String> {
    file.rewind().map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(512)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    file.rewind().map_err(|e| e.to_string())?;
    Ok(bytes)
}
fn douyin_source(
    url: Url,
    file: &mut File,
    task: &dyn Task,
    _allow_player: bool,
) -> Result<(Source, String), String> {
    let mut page = String::new();
    let (id, visited) = if let Some(id) = work_id(&url) {
        (id, None)
    } else {
        let final_url = fetch(url, None, file, MAX_PAGE, task, false)?;
        let id = work_id(&final_url).ok_or("未识别到抖音单视频作品")?;
        file.read_to_string(&mut page)
            .map_err(|_| "无法读取作品页")?;
        (id, Some(final_url))
    };
    let origin = format!("https://www.douyin.com/video/{id}");
    let mut data = parse_work(&page, &id);
    let share = format!("https://www.iesdouyin.com/share/video/{id}/");
    for detail in [&share, &origin] {
        if data.is_some() || task.cancelled() {
            break;
        }
        if visited.as_ref().is_some_and(|url| url.as_str() == detail) {
            continue;
        }
        if fetch(
            Url::parse(detail).unwrap(),
            Some("https://www.douyin.com/"),
            file,
            MAX_PAGE,
            task,
            false,
        )
        .is_ok()
        {
            page.clear();
            if file.read_to_string(&mut page).is_ok() {
                data = parse_work(&page, &id)
            }
        }
    }
    if task.cancelled() {
        return Err("已取消".into());
    }
    let mut referer = origin;
    #[cfg(target_os = "macos")]
    if _allow_player && data.is_none() {
        let player = format!("https://open.douyin.com/player/video?vid={id}");
        data = public_player::resolve(&player, task);
        referer = player;
    }
    if task.cancelled() {
        return Err("已取消".into());
    }
    let source = data.ok_or_else(|| format!("已识别作品 {id}，公开作品页未提供可下载的视频"))?;
    Ok((source, referer))
}

/// A public post lookup sends only the validated ID, never a user's session.
pub fn public_x_post(link: &str, task: &dyn Task) -> Result<Value, String> {
    let url = share_url(link)?;
    let (id, _) = x::post(&url, "video")?.ok_or("请输入公开 X 帖子链接")?;
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    x::resolve(id, &mut file, task, |post| {
        let author = post["user"]["screen_name"].as_str().ok_or("拿不到帖子作者")?;
        let media = x::post_previews(post);
        let text = post["text"].as_str().unwrap_or_default();
        if text.is_empty() && media.is_empty() {
            return Err("拿不到帖子正文".into());
        }
        Ok(serde_json::json!({
            "title": format!("@{author}"), "excerpt": text, "media": media,
            "href": format!("https://x.com/{author}/status/{id}")
        }))
    })
}

/// Resolve fresh public playback metadata on demand, without staging video bytes.
pub fn x_playback(link: &str, task: &dyn Task) -> Result<Value, String> {
    let url = share_url(link)?;
    let (id, index) = x::post(&url, "video")?.ok_or("请输入公开 X 帖子链接")?;
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    x::resolve(id, &mut file, task, |post| x::playback(post, index))
}

/// The post behind an X link. Other links have none.
pub fn x_post_id(link: &str) -> Option<String> {
    let url = share_url(link).ok()?;
    ["video", "photo"].iter().find_map(|kind| x::post(&url, kind).ok().flatten()).map(|(id, _)| id.to_owned())
}

/// The post's own page. A short `/i/status` address costs another redirect.
pub fn x_post_page(link: &str, id: &str) -> String {
    let handle = share_url(link).ok()
        .and_then(|url| url.path_segments()?.next().map(str::to_owned))
        .filter(|name| name.len() <= 15 && !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .unwrap_or_else(|| "i".into());
    format!("https://x.com/{handle}/status/{id}")
}

/// Look a post up once, without an account.
pub fn x_lookup(id: &str, task: &dyn Task) -> Result<Value, String> {
    x::lookup(id, &mut tempfile::tempfile().map_err(|e| e.to_string())?, task)
}

pub fn x_post_supplied(id: &str) -> bool {
    x::is_supplied(id)
}

pub fn forget_x_post(id: &str) {
    x::forget(id)
}

/// Hand over a post for the operations that follow. Media outside X's own hosts is still refused.
pub fn supply_x_post(id: &str, post: Value) -> Result<(), String> {
    x::supply(id, post)
}

/// Look up the poster from public metadata only. Never open a player or fetch a direct video URL.
pub fn video_cover(text: &str, task: &dyn Task) -> Result<Option<String>, String> {
    let url = share_url(text)?;
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    let cover = if let Some((id, index)) = x::post(&url, "video")? {
        Some(x::preview_cover(id, index, &mut file, task)?)
    } else if douyin(&url) {
        douyin_source(url, &mut file, task, false)?.0.cover
    } else if let Some(id) = youtube::video(&url)? {
        youtube::preview(&id, &mut file, task)
    } else {
        None
    };
    Ok(cover.map(String::from))
}

/// Removes unfinished downloads that nobody went on with for this long.
pub fn tidy_parts(parts: &Path, age: Duration) {
    youtube::tidy(parts, age)
}

/// The sizes a video comes in, where its site offers several.
pub fn video_choices(text: &str, task: &dyn Task) -> Result<Value, String> {
    let id = youtube::video(&share_url(text)?)?.ok_or("请使用单个 YouTube 视频的链接")?;
    youtube::choices(&id, task)
}

pub fn download(text: &str, dir: &Path, task: &dyn Task) -> Result<Media, String> {
    download_sized(text, None, dir, task)
}

/// `side` is the 720 of 720p, for sites that offer several. Elsewhere it changes nothing.
pub fn download_sized(text: &str, side: Option<u64>, dir: &Path, task: &dyn Task) -> Result<Media, String> {
    let url = share_url(text)?;
    if let Some(id) = youtube::video(&url)? {
        return youtube::download(&id, side, dir, task);
    }
    let temp = || NamedTempFile::new_in(dir).map_err(|e| e.to_string());
    let mut file = temp()?;
    let mut referer = None;
    let x_post = x::post(&url, "video")?;
    let resolved_post = x_post.is_some();
    let source = if let Some((id, index)) = x_post {
        x::video_source(id, index, file.as_file_mut(), task)?
    } else if douyin(&url) {
        let (source, origin) = douyin_source(url, file.as_file_mut(), task, true)?;
        referer = Some(origin);
        source
    } else {
        let name = url
            .path_segments()
            .and_then(|mut p| p.next_back())
            .filter(|v| !v.is_empty())
            .unwrap_or("视频");
        let title = percent_encoding::percent_decode_str(name)
            .decode_utf8_lossy()
            .into_owned();
        Source {
            animated_gif: url.host_str() == Some("video.twimg.com") && url.path().starts_with("/tweet_video/"),
            media: url,
            title,
            cover: None,
        }
    };
    fetch(
        source.media,
        referer.as_deref(),
        file.as_file_mut(),
        MAX_VIDEO,
        task,
        true,
    )
    .map_err(|error| {
        if resolved_post && error == http_error(403) {
            "X 帖子已解析，视频服务器返回 HTTP 403".into()
        } else {
            error
        }
    })?;
    let extension = video_extension(&prefix(file.as_file_mut())?)
        .ok_or("返回内容不是可播放的 MP4、MOV 或 WebM 视频")?;
    let cover = source.cover.and_then(|url| {
        let mut cover = temp().ok()?;
        fetch(
            url,
            referer.as_deref(),
            cover.as_file_mut(),
            MAX_PAGE,
            task,
            false,
        )
        .ok()?;
        let data = prefix(cover.as_file_mut()).ok()?;
        if data.starts_with(&[255, 216, 255]) {
            Some((cover, "jpg"))
        } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some((cover, "png"))
        } else {
            None
        }
    });
    if task.cancelled() {
        return Err("已取消".into());
    }
    Ok(Media {
        animated_gif: source.animated_gif,
        video: file,
        audio: None,
        extension,
        title: source.title,
        cover,
        cover_padded: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_copy_and_work_id() {
        let raw = r"1.20 复制打开抖音，看看【武汉脱口秀 解师傅的作品】为自己的家乡而骄傲# 武汉 # 武汉话 # 脱口秀... https\://v.douyin.com/PuaX1GYmd2o/ l@p.Dh :9pm anq:/ 04/25&#x20;";
        assert_eq!(
            share_url(raw).unwrap().as_str(),
            "https://v.douyin.com/PuaX1GYmd2o/"
        );
        let url = Url::parse("https://www.iesdouyin.com/share/video/7713906970054511887/").unwrap();
        assert_eq!(work_id(&url).as_deref(), Some("7713906970054511887"));
    }

    #[test]
    fn collector_metadata_matches_only_requested_video() {
        let page = r#"<script>window._ROUTER_DATA={"loaderData":{"video":{"videoInfoRes":{"item_list":[{"aweme_id":"7581111111111111111","desc":"示例标题","video":{"play_addr":{"url_list":["https://cdn.invalid/video.mp4"]},"cover":{"url_list":["https://cdn.invalid/cover.png"]}}}]}}}};</script>"#;
        let source = parse_work(page, "7581111111111111111").unwrap();
        assert_eq!(source.title, "示例标题");
        assert_eq!(source.media.path(), "/video.mp4");
        assert_eq!(source.cover.unwrap().path(), "/cover.png");
        assert!(parse_work(page, "7713906970054511887").is_none());
    }

    #[test]
    fn retries_only_failures_to_reach_the_server() {
        for code in [7, 28, 35, 52, 56] {
            assert!(passing(&curl::Error::new(code)), "{code}");
        }
        // A cancelled or refused transfer and a bad certificate are final.
        for code in [23, 42, 60] {
            assert!(!passing(&curl::Error::new(code)), "{code}");
        }
        struct Unproxied(std::cell::Cell<usize>);
        impl Task for Unproxied {
            // Nothing listens on this port, so every attempt is refused at once.
            fn x_proxy(&self) -> Option<(&str, &str)> {
                self.0.set(self.0.get() + 1);
                Some(("http://127.0.0.1:1", ""))
            }
            fn cancelled(&self) -> bool { false }
            fn progress(&self, _: u64, _: Option<u64>) {}
        }
        let task = Unproxied(Default::default());
        let url = Url::parse("https://video.twimg.com/a.mp4").unwrap();
        let error = fetch(url, None, &mut tempfile::tempfile().unwrap(), MAX_PAGE, &task, false).unwrap_err();
        assert!(unreachable(&error) && error.contains("video.twimg.com"), "{error}");
        assert_eq!(task.0.get(), ATTEMPTS);
        assert!(!unreachable(&http_error(403)));
    }

    #[test]
    fn rejects_html_and_nonpublic_destinations() {
        assert_eq!(video_extension(b"<html>verification</html>"), None);
        for ip in [
            "127.0.0.1",
            "10.0.0.2",
            "::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!public(ip.parse().unwrap()));
        }
    }

    #[test]
    #[ignore = "requires an explicitly supplied live video URL"]
    fn live_download() {
        struct Probe(Option<String>);
        impl Task for Probe {
            fn x_proxy(&self) -> Option<(&str, &str)> {
                Some((self.0.as_deref()?, ""))
            }
            fn cancelled(&self) -> bool {
                false
            }
            fn progress(&self, _: u64, _: Option<u64>) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let sample = std::env::var("ONEBOX_TEST_VIDEO_URL").unwrap();
        if x::post(&share_url(&sample).unwrap(), "video").unwrap().is_some() {
            let preview = x_playback(&sample, &Probe(std::env::var("HTTPS_PROXY").ok())).unwrap();
            println!("{} playback URLs, still={}", preview["urls"].as_array().unwrap().len(), preview["still"].is_string());
        }
        let media = download_sized(
            &sample,
            std::env::var("ONEBOX_TEST_VIDEO_SIDE").ok().and_then(|side| side.parse().ok()),
            dir.path(),
            &Probe(std::env::var("HTTPS_PROXY").ok()),
        )
        .unwrap();
        if let Ok(choices) = video_choices(&sample, &Probe(std::env::var("HTTPS_PROXY").ok())) {
            println!("choices · {choices}");
        }
        println!(
            "cover address={:?} · cover file={} bytes · separate sound={}",
            video_cover(&sample, &Probe(std::env::var("HTTPS_PROXY").ok())).unwrap(),
            media.cover.as_ref().map_or(0, |(file, _)| file.as_file().metadata().unwrap().len()),
            media.audio.is_some(),
        );
        println!(
            "{} · {} · animated={} · {} bytes",
            media.title,
            media.extension,
            media.animated_gif,
            media.video.as_file().metadata().unwrap().len()
        );
        if let Ok(path) = std::env::var("ONEBOX_TEST_VIDEO_OUTPUT") {
            if let Some(audio) = media.audio {
                audio.persist_noclobber(path.clone() + ".m4a").unwrap();
            }
            media.video.persist_noclobber(path).unwrap();
        }
    }
}
