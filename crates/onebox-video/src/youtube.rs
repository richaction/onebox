//! Public YouTube videos, read the way Apple's visionOS page does, without an account.
//! Picture and sound come as two files. The caller joins them.
use crate::{fetch, http_error, prefix, request, unreachable, video_extension, Media, Task, Url, MAX_PAGE, MAX_VIDEO};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Seek, SeekFrom, Write},
    path::Path,
    time::Duration,
};
use tempfile::NamedTempFile;

const CLIENT: &str = "101";
const VERSION: &str = "1.02";
const BROWSER: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
/// YouTube slows down requests for more than this at once.
const CHUNK: u64 = 10 * 1024 * 1024;
/// How often in a row a piece may fail before the download gives up.
const PATIENCE: usize = 6;
/// Documents travel through cloud drives. The sharpest version within this size is taken.
const COMFORTABLE: u64 = 200 * 1024 * 1024;

fn site(url: &Url) -> Option<&str> {
    let host = url.host_str()?;
    let host = ["www.", "m.", "music."].iter().find_map(|start| host.strip_prefix(start)).unwrap_or(host);
    matches!(host, "youtube.com" | "youtu.be" | "youtube-nocookie.com").then_some(host)
}

/// `None` for other sites. A YouTube page without a single video is an error.
pub(crate) fn video(url: &Url) -> Result<Option<String>, String> {
    let Some(host) = site(url) else { return Ok(None) };
    let mut parts = url.path_segments().into_iter().flatten();
    let id = match (host, parts.next().unwrap_or_default()) {
        ("youtu.be", id) => Some(id.to_owned()),
        (_, "watch") => url.query_pairs().find(|(key, _)| key == "v").map(|(_, id)| id.into_owned()),
        (_, "shorts" | "live" | "embed") => parts.next().map(str::to_owned),
        _ => None,
    };
    id.filter(|id| id.len() == 11 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .map(Some)
        .ok_or_else(|| "请使用单个 YouTube 视频的链接".into())
}

/// Hosts that may be reached through the configured proxy.
pub(crate) fn hosted(host: &str) -> bool {
    matches!(host, "www.youtube.com" | "i.ytimg.com") || host.ends_with(".googlevideo.com")
}

fn ask(id: &str, visitor: Option<&str>, task: &dyn Task) -> Result<Value, String> {
    let mut client = json!({"clientName": "VISIONOS", "clientVersion": VERSION, "deviceMake": "Apple",
        "deviceModel": "RealityDevice17,1", "osName": "visionOS", "osVersion": "26.5.23O471", "userAgent": BROWSER,
        "hl": "zh-CN", "timeZone": "UTC", "utcOffsetMinutes": 0});
    if let Some(visitor) = visitor {
        client["visitorData"] = visitor.into();
    }
    let body = json!({"context": {"client": client}, "videoId": id, "contentCheckOk": true, "racyCheckOk": true}).to_string();
    let url = Url::parse("https://www.youtube.com/youtubei/v1/player?prettyPrint=false").unwrap();
    let mut failure = String::new();
    for patience in &super::CONNECTING[..4] {
        if task.cancelled() {
            return Err("已取消".into());
        }
        let mut easy = request(&url, None, task, Duration::from_millis(*patience))?;
        let mut answer = Vec::new();
        let sent = (|| -> Result<u32, curl::Error> {
            let mut headers = curl::easy::List::new();
            headers.append("Content-Type: application/json")?;
            headers.append("Origin: https://www.youtube.com")?;
            headers.append(&format!("X-YouTube-Client-Name: {CLIENT}"))?;
            headers.append(&format!("X-YouTube-Client-Version: {VERSION}"))?;
            if let Some(visitor) = visitor {
                headers.append(&format!("X-Goog-Visitor-Id: {visitor}"))?;
            }
            easy.http_headers(headers)?;
            easy.useragent(BROWSER)?;
            easy.timeout(Duration::from_secs(20))?;
            easy.post(true)?;
            easy.post_fields_copy(body.as_bytes())?;
            {
                let mut stream = easy.transfer();
                stream.write_function(|bytes| {
                    if (answer.len() + bytes.len()) as u64 > MAX_PAGE {
                        return Ok(0);
                    }
                    answer.extend_from_slice(bytes);
                    Ok(bytes.len())
                })?;
                stream.progress_function(|_, _, _, _| !task.cancelled())?;
                stream.perform()?;
            }
            easy.response_code()
        })();
        failure = match sent {
            Ok(200) => match serde_json::from_slice(&answer) {
                Ok(value) => return Ok(value),
                Err(_) => "YouTube 返回的内容无法识别".into(),
            },
            Ok(status) => http_error(status),
            Err(error) => format!("连接 YouTube 失败，请检查网络或代理 · {error}"),
        };
    }
    Err(if task.cancelled() { "已取消".into() } else { failure })
}

fn refusal(player: &Value) -> Option<String> {
    let state = &player["playabilityStatus"];
    if state["status"] != "OK" {
        let reason = state["reason"].as_str().unwrap_or("没有说明原因");
        return Some(format!("YouTube 不提供这个视频：{reason}"));
    }
    (player["videoDetails"]["isLive"] == true).then(|| "直播还没结束，结束后才能下载".into())
}

/// YouTube first hands out an anonymous visitor number, then answers to it.
fn player(id: &str, task: &dyn Task) -> Result<Value, String> {
    let first = ask(id, None, task)?;
    let answer = match first["responseContext"]["visitorData"].as_str() {
        Some(visitor) if first["playabilityStatus"]["status"] == "LOGIN_REQUIRED" => ask(id, Some(visitor), task)?,
        _ => first,
    };
    match refusal(&answer) {
        Some(reason) => Err(reason),
        None => Ok(answer),
    }
}

/// The sharpest cover there is. YouTube's own answer often names only a tiny one. Not every video has the
/// large ones, and the last two are always 4:3, with black bars around a wide picture.
fn cover(id: &str, file: &mut File, task: &dyn Task) -> Option<Url> {
    ["maxresdefault", "hq720", "sddefault", "hqdefault"].iter().find_map(|name| {
        let url = Url::parse(&format!("https://i.ytimg.com/vi/{id}/{name}.jpg")).ok()?;
        fetch(url.clone(), None, file, MAX_PAGE, task, false).ok()?;
        prefix(file).ok()?.starts_with(&[255, 216, 255]).then_some(url)
    })
}

fn padded(cover: &Url, wide: bool) -> bool {
    wide && ["/sddefault.jpg", "/hqdefault.jpg"].iter().any(|name| cover.path().ends_with(name))
}

pub(crate) fn preview(id: &str, file: &mut File, task: &dyn Task) -> Option<Url> {
    cover(id, file, task)
}

#[derive(Clone, Debug, PartialEq)]
struct Track {
    url: Url,
    /// The same track in a later answer, where only the address differs.
    key: String,
    size: Option<u64>,
    guess: u64,
    width: u64,
    height: u64,
    /// The 720 of 720p. A wide film has fewer lines than its name says.
    side: u64,
}

impl Track {
    fn wide(&self) -> bool {
        self.width * 2 > self.height * 3
    }
}

fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn track(format: &Value) -> Option<Track> {
    // Segmented streams have no single address to read from.
    if format["type"] == "FORMAT_STREAM_TYPE_OTF" {
        return None;
    }
    let url = Url::parse(format["url"].as_str()?).ok()?;
    if url.scheme() != "https" || !url.host_str()?.ends_with(".googlevideo.com") {
        return None;
    }
    let size = number(&format["contentLength"]).filter(|size| *size > 0);
    let guess = number(&format["bitrate"]).unwrap_or(0) * number(&format["approxDurationMs"]).unwrap_or(0) / 8000;
    let (width, height) = (number(&format["width"]).unwrap_or(0), number(&format["height"]).unwrap_or(0));
    let side = format["qualityLabel"].as_str().and_then(|label| label.split('p').next()?.parse().ok()).unwrap_or(width.min(height));
    Some(Track {
        url,
        key: format!("{} {} {} {}", format["itag"], format["audioTrack"]["id"], format["contentLength"], format["lastModified"]),
        size,
        guess: size.unwrap_or(guess),
        width,
        height,
        side,
    })
}

fn formats<'a>(player: &'a Value, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    player["streamingData"]["adaptiveFormats"].as_array().into_iter().flatten()
        .filter(move |format| format["mimeType"].as_str().is_some_and(|mime| mime.starts_with(kind)))
}

/// The sound the video was made with, never a machine's dubbing when there is a choice.
fn sound(player: &Value) -> Option<Track> {
    formats(player, "audio/mp4; codecs=\"mp4a").filter_map(|format| {
        let voice = &format["audioTrack"];
        let order = (voice["isAutoDubbed"] != true, voice["audioIsDefault"] == true, format["isDrc"] != true, number(&format["bitrate"]));
        Some((order, track(format)?))
    }).max_by_key(|(order, _)| *order).map(|(_, track)| track)
}

/// H.264, which every Mac plays, up to 1080p. One track for each sharpness, the least sharp first.
fn pictures(player: &Value, sound: u64) -> Vec<Track> {
    let mut found: Vec<_> = formats(player, "video/mp4; codecs=\"avc1").filter_map(track)
        .filter(|row| row.side <= 1080 && row.guess + sound <= MAX_VIDEO).collect();
    found.sort_by_key(|row| (row.side, std::cmp::Reverse(row.guess)));
    found.dedup_by_key(|row| row.side);
    found
}

/// As sharp as the comfortable size allows, but not blurred to fit it.
fn usual(found: &[Track], sound: u64) -> Option<&Track> {
    found.iter().rev().find(|row| row.guess + sound <= COMFORTABLE && row.side >= 360)
        .or_else(|| found.iter().find(|row| row.side >= 360))
        .or(found.last())
}

/// What can be downloaded: how sharp, how large with its sound, and which one is taken unasked.
pub(crate) fn choices(id: &str, task: &dyn Task) -> Result<Value, String> {
    let info = player(id, task)?;
    Ok(listed(&info))
}

fn listed(info: &Value) -> Value {
    let sound = sound(info).map_or(0, |track| track.guess);
    let found = pictures(info, sound);
    let usual = usual(&found, sound).map(|track| track.side);
    // The tiniest versions only matter where there is nothing better.
    let sizes: Vec<_> = found.iter().filter(|row| row.side >= 360 || Some(row.side) == usual)
        .map(|row| json!({"side": row.side, "bytes": row.guess + sound})).collect();
    json!({"wide": found.last().is_some_and(Track::wide), "sizes": sizes, "usual": usual})
}

/// Reports one of the two files as part of the whole.
struct Part<'a> {
    task: &'a dyn Task,
    before: u64,
    total: u64,
}

impl Task for Part<'_> {
    fn cancelled(&self) -> bool {
        self.task.cancelled()
    }
    fn x_proxy(&self) -> Option<(&str, &str)> {
        self.task.x_proxy()
    }
    fn progress(&self, received: u64, _: Option<u64>) {
        let done = self.before + received;
        self.task.progress(done, Some(self.total.max(done)));
    }
}

/// Where a track is kept while it is not complete. What an earlier attempt left is found again, whether that one
/// failed, was cancelled or ended with the app. Only the very same file goes on, never another size or a new version.
fn begin(id: &str, track: &Track, dir: &Path, task: &dyn Task) -> Result<NamedTempFile, String> {
    let fresh = || NamedTempFile::new_in(dir).map_err(|e| e.to_string());
    let (Some(parts), Some(size)) = (task.parts(), track.size) else { return fresh() };
    let name: String = track.key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '.' { c } else { '_' }).collect();
    let path = parts.join(format!("{id}-{name}.part"));
    let open = || -> std::io::Result<File> {
        std::fs::create_dir_all(parts)?;
        let file = File::options().read(true).write(true).create(true).truncate(false).open(&path)?;
        // The same video on its way into another document.
        file.try_lock()?;
        if file.metadata()?.len() > size {
            file.set_len(0)?;
        }
        Ok(file)
    };
    let Ok(file) = open() else { return fresh() };
    let mut kept = NamedTempFile::from_parts(file, tempfile::TempPath::try_from_path(&path).map_err(|e| e.to_string())?);
    kept.disable_cleanup(true);
    Ok(kept)
}

/// Lets go of what nobody came back for.
pub(crate) fn tidy(parts: &Path, age: Duration) {
    for entry in std::fs::read_dir(parts).into_iter().flatten().flatten() {
        let path = entry.path();
        let old = entry.metadata().and_then(|file| file.modified()).is_ok_and(|time| time.elapsed().is_ok_and(|past| past >= age));
        if old && path.extension().is_some_and(|ext| ext == "part") && File::open(&path).is_ok_and(|file| file.try_lock().is_ok()) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Reads a track piece by piece, after what is there already. An address only serves the network exit it was given to, and a proxy may
/// change exits on the way. `renew` then asks for a new one, and the download goes on where it stopped.
fn save(track: &Track, file: &mut File, before: u64, total: u64, task: &dyn Task,
    renew: &dyn Fn() -> Result<Url, String>) -> Result<u64, String> {
    let mut piece = tempfile::tempfile().map_err(|e| e.to_string())?;
    let (mut url, mut failures) = (track.url.clone(), 0);
    // Pieces are added in order, so whatever is there is the beginning of it.
    let mut done = file.seek(SeekFrom::End(0)).map_err(|e| e.to_string())?;
    while track.size.is_none_or(|size| done < size) {
        let end = track.size.unwrap_or(u64::MAX).min(done + CHUNK) - 1;
        let mut part = url.clone();
        part.query_pairs_mut().append_pair("range", &format!("{done}-{end}"));
        let result = fetch(part, None, &mut piece, CHUNK, &Part { task, before: before + done, total }, true);
        if task.cancelled() {
            return Err("已取消".into());
        }
        let error = match result {
            Ok(_) => {
                let got = piece.seek(SeekFrom::End(0)).and_then(|_| piece.rewind())
                    .and_then(|_| std::io::copy(&mut piece, file)).map_err(|e| e.to_string())?;
                done += got;
                if track.size.is_none() && got < CHUNK {
                    break;
                }
                if got > 0 {
                    failures = 0;
                    continue;
                }
                "YouTube 没有返回视频内容".into()
            }
            Err(error) => error,
        };
        if track.size.is_none() && done > 0 && error == http_error(416) {
            break;
        }
        let refused = error == http_error(403);
        if !(refused || unreachable(&error) || error.starts_with("请求失败") || error.starts_with("服务器返回 HTTP 5") || error.starts_with("YouTube")) {
            return Err(error);
        }
        failures += 1;
        if failures >= PATIENCE {
            return Err(if refused { "YouTube 拒绝了下载（HTTP 403），请稍后重试或更换代理节点".into() } else { error });
        }
        if refused {
            // Failing to get one counts as another try with the old address.
            if let Ok(next) = renew() {
                url = next;
            }
        }
    }
    file.flush().and_then(|_| file.rewind()).map_err(|e| e.to_string())?;
    Ok(done)
}

pub(crate) fn download(id: &str, side: Option<u64>, dir: &Path, task: &dyn Task) -> Result<Media, String> {
    let temp = || NamedTempFile::new_in(dir).map_err(|e| e.to_string());
    let info = player(id, task)?;
    let sound = sound(&info);
    let sound_size = sound.as_ref().map_or(0, |track| track.guess);
    let found = pictures(&info, sound_size);
    let picture = found.iter().find(|track| Some(track.side) == side).or_else(|| usual(&found, sound_size)).cloned().ok_or("这个 YouTube 视频没有可下载的版本，或超过 1 GB")?;
    let total = picture.guess + sound_size;
    let again = |old: &Track, audio: bool| {
        let info = player(id, task)?;
        let same = formats(&info, if audio { "audio/mp4" } else { "video/mp4" }).filter_map(track).find(|track| track.key == old.key);
        same.map(|track| track.url).ok_or_else(|| String::from("YouTube 更换了视频文件，请重试"))
    };
    let mut video = begin(id, &picture, dir, task)?;
    let done = save(&picture, video.as_file_mut(), 0, total, task, &|| again(&picture, false))?;
    let Some(extension) = video_extension(&prefix(video.as_file_mut())?) else {
        video.disable_cleanup(false);
        return Err("YouTube 返回的内容不是视频".into());
    };
    let mut audio = match &sound {
        Some(track) => {
            let mut file = begin(id, track, dir, task)?;
            save(track, file.as_file_mut(), done, total, task, &|| again(track, true))?;
            Some(file)
        }
        None => None,
    };
    // Covers are always landscape. An upright video gets one from its own picture instead.
    let mut image = temp()?;
    let found = (picture.width >= picture.height).then(|| cover(id, image.as_file_mut(), task)).flatten();
    if task.cancelled() {
        return Err("已取消".into());
    }
    // Complete. From here on they are like any other temporary file.
    video.disable_cleanup(false);
    if let Some(audio) = &mut audio {
        audio.disable_cleanup(false);
    }
    Ok(Media {
        animated_gif: false,
        video,
        audio,
        extension,
        title: info["videoDetails"]["title"].as_str().filter(|title| !title.is_empty()).unwrap_or("YouTube 视频").into(),
        cover_padded: found.as_ref().is_some_and(|url| padded(url, picture.wide())),
        cover: found.map(|_| (image, "jpg")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_video_in_every_kind_of_link() {
        let id = |link: &str| video(&Url::parse(link).unwrap());
        for link in ["https://youtu.be/WqsgEsKzm00", "https://youtu.be/WqsgEsKzm00?si=abc&t=30", "https://www.youtube.com/watch?app=desktop&v=WqsgEsKzm00&list=PL1",
            "https://m.youtube.com/watch?v=WqsgEsKzm00", "https://youtube.com/shorts/WqsgEsKzm00?feature=share", "https://www.youtube.com/live/WqsgEsKzm00",
            "https://music.youtube.com/watch?v=WqsgEsKzm00", "https://www.youtube-nocookie.com/embed/WqsgEsKzm00"] {
            assert_eq!(id(link).unwrap().as_deref(), Some("WqsgEsKzm00"), "{link}");
        }
        for link in ["https://www.youtube.com/@Johnny_vlog", "https://www.youtube.com/playlist?list=PL1", "https://youtu.be/short", "https://youtu.be/WqsgEsKzm0%22"] {
            assert!(id(link).is_err(), "{link}");
        }
        assert_eq!(id("https://youtube.com.evil.org/watch?v=WqsgEsKzm00"), Ok(None));
        assert!(hosted("rr2---sn-i3b7knsl.googlevideo.com") && !hosted("googlevideo.com.evil.org") && !hosted("evilgooglevideo.com"));
    }

    fn row(itag: u32, mime: &str, size: u64, more: Value) -> Value {
        let mut row = json!({"itag": itag, "mimeType": mime, "url": format!("https://rr1---a.googlevideo.com/videoplayback?itag={itag}"),
            "contentLength": (size << 20).to_string(), "bitrate": 1});
        row.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        row
    }

    #[test]
    fn takes_the_original_sound_and_a_picture_of_reasonable_size() {
        let avc = "video/mp4; codecs=\"avc1.4D401F\"";
        let aac = "audio/mp4; codecs=\"mp4a.40.2\"";
        let sizes = |list: &[(u64, u64)]| json!({"streamingData": {"adaptiveFormats": list.iter()
            .map(|(side, size)| row(*side as u32, avc, *size, json!({"width": side * 2, "height": side}))).collect::<Vec<_>>()}});
        let side = |list: &[(u64, u64)]| usual(&pictures(&sizes(list), 14 << 20), 14 << 20).map(|track| track.height);
        assert_eq!(side(&[(2160, 90), (1080, 80), (720, 40), (480, 20)]), Some(1080));
        assert_eq!(side(&[(1080, 560), (720, 305), (480, 65), (360, 38)]), Some(480));
        // A long video is not blurred beyond use, only what is tiny anyway stays tiny.
        assert_eq!(side(&[(1080, 2000), (480, 700), (360, 400), (240, 180)]), Some(360));
        assert_eq!(side(&[(240, 3), (144, 1)]), Some(240));
        assert_eq!(side(&[(360, 3000)]), None);

        // What is offered, with the sound counted in. A wide film goes by its name.
        let offer = json!({"streamingData": {"adaptiveFormats": [
            row(1, avc, 305, json!({"width": 1280, "height": 536, "qualityLabel": "720p60"})), row(2, avc, 65, json!({"width": 854, "height": 480})),
            row(3, avc, 8, json!({"width": 256, "height": 144})), row(4, avc, 3000, json!({"width": 1920, "height": 1080})), row(5, aac, 14, json!({}))]}});
        assert_eq!(listed(&offer), json!({"wide": true, "usual": 480, "sizes": [{"side": 480, "bytes": 79u64 << 20}, {"side": 720, "bytes": 319u64 << 20}]}));

        let voices = json!({"streamingData": {"adaptiveFormats": [
            row(1, aac, 14, json!({"bitrate": 131, "audioTrack": {"id": "zh-Hant.4", "audioIsDefault": true}})),
            row(2, aac, 15, json!({"bitrate": 135, "audioTrack": {"id": "en-US.10", "audioIsDefault": false, "isAutoDubbed": true}})),
            row(3, aac, 5, json!({"bitrate": 49, "audioTrack": {"id": "zh-Hant.4", "audioIsDefault": true}})),
            row(4, "audio/webm; codecs=\"opus\"", 14, json!({"bitrate": 160})), row(5, avc, 9, json!({}))]}});
        assert!(sound(&voices).unwrap().key.starts_with("1 "));
        let foreign = json!({"streamingData": {"adaptiveFormats": [{"itag": 1, "mimeType": aac, "url": "https://example.org/a"},
            {"itag": 2, "type": "FORMAT_STREAM_TYPE_OTF", "mimeType": aac, "url": "https://rr1---a.googlevideo.com/"}]}});
        assert_eq!(sound(&foreign), None);
    }

    struct Kept(std::path::PathBuf);
    impl Task for Kept {
        fn cancelled(&self) -> bool { false }
        fn progress(&self, _: u64, _: Option<u64>) {}
        fn parts(&self) -> Option<&Path> { Some(&self.0) }
    }

    #[test]
    fn goes_on_with_what_an_earlier_attempt_left() {
        let (dir, scratch) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let task = Kept(dir.path().join("parts"));
        let format = |version: &str| track(&json!({"itag": 135, "url": "https://rr1---a.googlevideo.com/v", "contentLength": "10", "lastModified": version})).unwrap();
        let length = |file: &NamedTempFile| file.as_file().metadata().unwrap().len();
        let one = format("1");
        let mut first = begin("WqsgEsKzm00", &one, scratch.path(), &task).unwrap();
        first.write_all(b"01234").unwrap();
        // Another document that wants it at the same time does not touch it.
        let other = begin("WqsgEsKzm00", &one, scratch.path(), &task).unwrap();
        assert!(other.path().starts_with(scratch.path()) && length(&other) == 0);
        drop(first);
        let mut again = begin("WqsgEsKzm00", &one, scratch.path(), &task).unwrap();
        assert_eq!(length(&again), 5);
        // What is complete needs no network any more, and is gone after use.
        again.as_file_mut().seek(SeekFrom::End(0)).unwrap();
        again.write_all(b"56789").unwrap();
        assert_eq!(save(&one, again.as_file_mut(), 0, 10, &task, &|| unreachable!()), Ok(10));
        assert_eq!(prefix(again.as_file_mut()).unwrap(), b"0123456789");
        // A newer version of the video starts anew.
        assert_eq!(length(&begin("WqsgEsKzm00", &format("2"), scratch.path(), &task).unwrap()), 0);
        again.disable_cleanup(false);
        let path = again.path().to_owned();
        drop(again);
        assert!(!path.exists());
        // Old ones go, but not one in use.
        let held = begin("WqsgEsKzm00", &one, scratch.path(), &task).unwrap();
        assert_eq!(std::fs::read_dir(&task.0).unwrap().count(), 2);
        tidy(&task.0, Duration::from_secs(60));
        assert_eq!(std::fs::read_dir(&task.0).unwrap().count(), 2);
        tidy(&task.0, Duration::ZERO);
        assert!(held.path().exists() && std::fs::read_dir(&task.0).unwrap().count() == 1);
    }

    #[test]
    #[ignore = "downloads a public video over the network, twice interrupted"]
    fn live_resume() {
        struct Impatient { parts: std::path::PathBuf, proxy: Option<String>, most: u64, first: std::cell::Cell<Option<u64>>, now: std::cell::Cell<u64> }
        impl Task for Impatient {
            fn cancelled(&self) -> bool { self.now.get() >= self.most }
            fn x_proxy(&self) -> Option<(&str, &str)> { Some((self.proxy.as_deref()?, "")) }
            fn progress(&self, done: u64, _: Option<u64>) {
                if self.first.get().is_none() { self.first.set(Some(done)) }
                self.now.set(done);
            }
            fn parts(&self) -> Option<&Path> { Some(&self.parts) }
        }
        let (dir, scratch) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let id = std::env::var("ONEBOX_TEST_YOUTUBE").unwrap_or_else(|_| "WqsgEsKzm00".into());
        for most in [25 << 20, 45 << 20, u64::MAX] {
            let task = Impatient { parts: dir.path().into(), proxy: std::env::var("HTTPS_PROXY").ok(), most, first: Default::default(), now: Default::default() };
            let result = download(&id, Some(360), scratch.path(), &task);
            println!("began at {:?}, ended at {}: {:?}", task.first.get(), task.now.get(), result.as_ref().map(|media| media.title.clone()));
            if most == u64::MAX {
                let media = result.unwrap();
                if let Ok(path) = std::env::var("ONEBOX_TEST_VIDEO_OUTPUT") {
                    media.video.persist(path.clone()).unwrap();
                    media.audio.unwrap().persist(path + ".m4a").unwrap();
                }
            }
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn says_why_a_video_is_not_there() {
        assert_eq!(refusal(&json!({"playabilityStatus": {"status": "ERROR", "reason": "此视频不能观看"}})).unwrap(), "YouTube 不提供这个视频：此视频不能观看");
        assert!(refusal(&json!({"playabilityStatus": {"status": "OK"}, "videoDetails": {"isLive": true}})).unwrap().contains("直播"));
        assert_eq!(refusal(&json!({"playabilityStatus": {"status": "OK"}})), None);
    }
}
