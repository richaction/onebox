//! Converts videos WebKit cannot play (MKV, AVI, FLV, WMV, ...) to MP4 with the bundled ffmpeg.
//!
//! Streams WebKit already decodes (H.264 in 8-bit 4:2:0, HEVC, AAC) are copied unchanged, so a
//! typical MKV is only rewrapped. Anything else is encoded with VideoToolbox (H.264) and AAC.

use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// Receives conversion progress and can stop it.
pub(crate) trait Job {
    fn cancelled(&self) -> bool;
    fn progress(&self, fraction: f64);
}

/// Locates the bundled `ffmpeg` sidecar next to the app executable.
/// `ONEBOX_FFMPEG_DIR` overrides the folder, which tests use.
pub(crate) fn sidecar(name: &str) -> Option<PathBuf> {
    let mut folders = Vec::new();
    if let Some(dir) = std::env::var_os("ONEBOX_FFMPEG_DIR") {
        folders.push(PathBuf::from(dir));
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_owned)) {
        folders.push(dir);
    }
    // A development build that has not copied the sidecar yet can use the freshly built one.
    #[cfg(debug_assertions)]
    folders.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries"));
    let triple = format!("{}-{}", std::env::consts::ARCH, target_suffix());
    folders.into_iter().find_map(|dir| {
        [dir.join(name), dir.join(format!("{name}-{triple}"))]
            .into_iter()
            .find(|path| path.is_file())
    })
}

fn target_suffix() -> &'static str {
    if cfg!(target_os = "macos") {
        "apple-darwin"
    } else if cfg!(windows) {
        "pc-windows-msvc"
    } else {
        "unknown-linux-gnu"
    }
}

#[derive(Debug, Default, PartialEq)]
struct Probe {
    streams: Vec<Stream>,
    duration: Option<f64>,
}

#[derive(Debug, Default, PartialEq)]
struct Stream {
    index: u32,
    video: bool,
    audio: bool,
    codec: String,
    pixels: String,
    size: Option<(u32, u32)>,
    fps: Option<f64>,
    rotation: i32,
    attached_picture: bool,
}

/// Splits at commas that are not inside brackets, as in `yuv420p(tv, bt709), 1920x1080 [SAR 1:1]`.
fn fields(line: &str) -> Vec<&str> {
    let (mut depth, mut start, mut parts) = (0i32, 0, Vec::new());
    for (at, char) in line.char_indices() {
        match char {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            ',' if depth <= 0 => {
                parts.push(line[start..at].trim());
                start = at + 1;
            }
            _ => {}
        }
    }
    parts.push(line[start..].trim());
    parts
}

/// Reads ffmpeg's own description of its input. The sidecar is built from a pinned
/// version, so this saves shipping ffprobe, which is as large as ffmpeg itself.
fn describe(report: &str) -> Option<Probe> {
    let lines = report.lines().map(str::trim).skip_while(|line| !line.starts_with("Input #0"));
    let mut probe = Probe::default();
    let mut opened = false;
    for line in lines {
        opened = true;
        if let Some(rest) = line.strip_prefix("Duration: ") {
            let time = rest.split(',').next().unwrap_or_default();
            let parts: Option<Vec<f64>> = time.split(':').map(|part| part.parse().ok()).collect();
            probe.duration = parts.filter(|p| p.len() == 3).map(|p| p[0] * 3600.0 + p[1] * 60.0 + p[2]);
        } else if let Some(rest) = line.strip_prefix("Stream #0:") {
            let digits = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
            let Ok(index) = rest[..digits].parse() else { continue };
            let mut stream = Stream { index, ..Default::default() };
            for (kind, video) in [(": Video: ", true), (": Audio: ", false)] {
                let Some(at) = rest.find(kind) else { continue };
                let parts = fields(&rest[at + kind.len()..]);
                (stream.video, stream.audio) = (video, !video);
                let word = |text: &str| text.split([' ', '(']).next().unwrap_or_default().to_owned();
                stream.codec = word(parts[0]);
                if video {
                    stream.pixels = parts.get(1).map(|part| word(part)).unwrap_or_default();
                    stream.size = parts.iter().skip(1).find_map(|part| {
                        let (width, height) = part.split(' ').next()?.split_once('x')?;
                        Some((width.parse().ok()?, height.parse().ok()?))
                    });
                    stream.fps = parts.iter().find_map(|part| part.strip_suffix(" fps")?.parse().ok());
                    stream.attached_picture = rest.ends_with("(attached pic)");
                }
                break;
            }
            probe.streams.push(stream);
        } else if let Some(angle) = line.strip_prefix("Display Matrix: rotation of ") {
            if let (Some(stream), Some(Ok(angle))) = (probe.streams.last_mut(), angle.split(' ').next().map(str::parse::<f64>)) {
                stream.rotation = angle.round() as i32;
            }
        }
    }
    opened.then_some(probe)
}

/// What a video is made of, as shown to the reader.
#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub(crate) struct Details {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub duration: Option<f64>,
    pub video: Option<String>,
    pub audio: Option<String>,
}

pub(crate) fn details(input: &Path) -> Option<Details> {
    Some(summarize(probe(&sidecar("ffmpeg")?, input).ok()?))
}

fn summarize(probe: Probe) -> Details {
    let video = probe.streams.iter().find(|s| s.video && !s.attached_picture);
    // As it is seen: a phone stores an upright video lying down and turns it.
    let size = video.and_then(|s| s.size.map(|(width, height)| if s.rotation % 180 != 0 { (height, width) } else { (width, height) }));
    Details {
        width: size.map(|size| size.0),
        height: size.map(|size| size.1),
        fps: video.and_then(|s| s.fps),
        duration: probe.duration.filter(|d| *d > 0.0),
        video: video.map(|s| s.codec.clone()),
        audio: probe.streams.iter().find(|s| s.audio).map(|s| s.codec.clone()),
    }
}

/// What to do with each kept stream.
#[derive(Debug, PartialEq)]
pub(crate) struct Plan {
    video: u32,
    copy_video: bool,
    hevc: bool,
    display_width: u32,
    height: u32,
    audio: Option<(u32, bool)>,
    duration: Option<f64>,
}

fn plan(probe: Probe) -> Result<Plan, String> {
    let video = probe
        .streams
        .iter()
        .find(|s| s.video && !s.attached_picture)
        .ok_or("文件里没有可识别的视频画面")?;
    // WebKit's hardware decoder handles 8-bit 4:2:0 H.264 and all common HEVC profiles.
    let copy_video = (video.codec == "h264" && matches!(video.pixels.as_str(), "yuv420p" | "yuvj420p")) || video.codec == "hevc";
    let audio = probe
        .streams
        .iter()
        .find(|s| s.audio)
        .map(|s| (s.index, matches!(s.codec.as_str(), "aac" | "alac")));
    Ok(Plan {
        video: video.index,
        copy_video,
        hevc: video.codec == "hevc",
        display_width: video.size.map_or(0, |(width, height)| if video.rotation % 180 != 0 { height } else { width }),
        height: video.size.map_or(1080, |(_, height)| height),
        audio,
        duration: probe.duration.filter(|d| *d > 0.0),
    })
}

fn bitrate(height: u32) -> &'static str {
    match height {
        0..=480 => "2500k",
        481..=720 => "5000k",
        721..=1080 => "8000k",
        _ => "16000k",
    }
}

#[derive(Clone, Copy)]
pub(crate) struct CaptionStrip<'a> {
    pub playlist: &'a Path,
    pub width: u32,
    pub height: u32,
}

fn arguments(plan: &Plan, input: &Path, output: &Path, subtitles: Option<CaptionStrip<'_>>) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = ["-nostdin", "-hide_banner", "-v", "error", "-progress", "pipe:1", "-y", "-i"]
        .map(Into::into)
        .to_vec();
    args.push(input.into());
    if let Some(strip) = subtitles {
        args.extend(["-stats_period", "0.25", "-f", "concat", "-safe", "1", "-i"].map(Into::into));
        args.push(strip.playlist.into());
        // Keep both bars in the padded base, even between cues and after the last one.
        // YUV 4:2:0 requires an even offset for the original picture.
        let width = plan.display_width.next_multiple_of(2);
        let scaled = width as f64 * strip.height as f64 / strip.width as f64;
        let bar = ((scaled / 2.0).round() as u32).max(1) * 2;
        let graph = format!(
            "[1:v]format=rgba,scale={width}:{bar}[subs];[0:{}]pad=ceil(iw/2)*2:ceil(ih/2)*2+2*{bar}:0:{bar}:black[base];[base][subs]overlay=0:H-h:eof_action=pass[out]",
            plan.video
        );
        args.extend(["-filter_complex".into(), graph.into(), "-map".into(), "[out]".into()]);
    } else {
        args.extend(["-map".into(), format!("0:{}", plan.video).into()]);
    }
    if let Some((audio, _)) = plan.audio {
        args.extend(["-map".into(), format!("0:{audio}").into()]);
    }
    if plan.copy_video && subtitles.is_none() {
        args.extend(["-c:v", "copy"].map(Into::into));
        // Apple players only recognize HEVC in MP4 under the hvc1 tag.
        if plan.hevc {
            args.extend(["-tag:v", "hvc1"].map(Into::into));
        }
    } else {
        args.extend(
            ["-c:v", "h264_videotoolbox", "-allow_sw", "1", "-pix_fmt", "yuv420p", "-b:v", bitrate(plan.height)]
                .map(Into::into),
        );
    }
    match plan.audio {
        Some((_, true)) => args.extend(["-c:a", "copy"].map(Into::into)),
        Some((_, false)) => args.extend(["-c:a", "aac", "-b:a", "192k"].map(Into::into)),
        None => {}
    }
    args.extend(["-sn", "-dn", "-map_chapters", "-1", "-movflags", "+faststart", "-f", "mp4"].map(Into::into));
    args.push(output.into());
    args
}

fn probe(ffmpeg: &Path, input: &Path) -> Result<Probe, String> {
    // Without an output ffmpeg describes the input, then exits with an error.
    let output = Command::new(ffmpeg)
        .args(["-nostdin", "-hide_banner", "-i"])
        .arg(input)
        .stdin(Stdio::null())
        .output()
        .map_err(|err| format!("无法启动视频转换组件：{err}"))?;
    describe(&String::from_utf8_lossy(&output.stderr)).ok_or_else(|| "无法识别这个视频文件".into())
}

/// Converts `input` into an MP4 at `output`.
pub(crate) fn to_mp4(input: &Path, output: &Path, job: &dyn Job) -> Result<(), String> {
    encode_mp4(input, output, job, None)
}

pub(crate) fn encode_mp4(input: &Path, output: &Path, job: &dyn Job, subtitles: Option<CaptionStrip<'_>>) -> Result<(), String> {
    let Some(ffmpeg) = sidecar("ffmpeg") else {
        return Err("缺少视频转换组件（ffmpeg），无法导入这种格式".into());
    };
    let plan = plan(probe(&ffmpeg, input)?)?;
    let mut child = Command::new(ffmpeg)
        .args(arguments(&plan, input, output, subtitles))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("无法启动视频转换组件：{err}"))?;
    let stderr = child.stderr.take();
    let errors = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut stderr) = stderr {
            let _ = std::io::Read::read_to_string(&mut stderr, &mut text);
        }
        text
    });
    let mut cancelled = false;
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if job.cancelled() {
                cancelled = true;
                let _ = child.kill();
                break;
            }
            if let (Some(total), Some(done)) = (plan.duration, line.strip_prefix("out_time_us=")) {
                if let Ok(micros) = done.parse::<f64>() {
                    job.progress((micros / 1e6 / total).clamp(0.0, 1.0));
                }
            }
        }
    }
    let status = child.wait().map_err(|err| err.to_string())?;
    let errors = errors.join().unwrap_or_default();
    if cancelled || job.cancelled() {
        return Err("已取消".into());
    }
    if !status.success() {
        let detail = errors.lines().last().unwrap_or("未知错误");
        return Err(format!("视频转换失败：{detail}"));
    }
    job.progress(1.0);
    Ok(())
}

/// Cuts the black bars off a 4:3 cover that holds a 16:9 picture.
pub(crate) fn unpad(cover: &Path, output: &Path) -> bool {
    still(cover, "crop=iw:iw*9/16", output)
}

/// A telling picture from the start of a video, as large as the video itself.
pub(crate) fn frame(video: &Path, output: &Path) -> bool {
    still(video, "thumbnail=60", output)
}

fn still(input: &Path, filter: &str, output: &Path) -> bool {
    let Some(ffmpeg) = sidecar("ffmpeg") else { return false };
    Command::new(ffmpeg)
        .args(["-nostdin", "-v", "error", "-y", "-i"]).arg(input)
        .args(["-an", "-vf", filter, "-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "2", "-update", "1", "-f", "image2", "-c:v", "mjpeg"]).arg(output)
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|made| made.status.success()) && output.metadata().is_ok_and(|file| file.len() > 0)
}

/// Puts a picture and a sound that were published apart into one MP4, both unchanged.
pub(crate) fn join(video: &Path, audio: &Path, output: &Path) -> Result<(), String> {
    let ffmpeg = sidecar("ffmpeg").ok_or("缺少视频转换组件（ffmpeg），无法合并声音")?;
    let made = Command::new(ffmpeg)
        .args(["-nostdin", "-v", "error", "-y", "-i"]).arg(video).arg("-i").arg(audio)
        .args(["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4"]).arg(output)
        .stdin(Stdio::null())
        .output()
        .map_err(|err| format!("无法启动视频转换组件：{err}"))?;
    if made.status.success() {
        return Ok(());
    }
    let errors = String::from_utf8_lossy(&made.stderr);
    Err(format!("视频转换失败：{}", errors.lines().last().unwrap_or("未知错误")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn described(streams: &str) -> Probe {
        describe(&format!("Input #0, matroska,webm, from 'a, b.mkv':\n  Duration: 00:00:12.50, start: 0.000000, bitrate: 9 kb/s\n{streams}")).unwrap()
    }

    fn joined(plan: &Plan) -> String {
        arguments(plan, Path::new("in.mkv"), Path::new("out.mp4"), None)
            .into_iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn copies_streams_webkit_can_play() {
        let plan = plan(described(
            "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1280x720 [SAR 1:1 DAR 16:9], 25 fps (default)
    Side data:
      Display Matrix: rotation of -90.00 degrees
  Stream #0:1(eng): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp (default)",
        ))
        .unwrap();
        assert!(plan.copy_video);
        assert_eq!((plan.display_width, plan.height), (720, 720));
        assert_eq!(plan.audio, Some((1, true)));
        assert_eq!(plan.duration, Some(12.5));
    }

    #[test]
    fn tells_what_a_video_is_made_of() {
        let found = summarize(described(
            "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 5218 kb/s, 59.94 fps, 60 tbr, 15360 tbn (default)
    Side data:
      Display Matrix: rotation of -90.00 degrees
  Stream #0:1(eng): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp (default)"));
        assert_eq!(found, Details { width: Some(1080), height: Some(1920), fps: Some(59.94), duration: Some(12.5), video: Some("h264".into()), audio: Some("aac".into()) });
    }

    #[test]
    fn encodes_streams_webkit_cannot_play() {
        let plan = plan(described(
            "  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 300x300, 90k tbr (attached pic)
    Metadata:
      title           : Stream #0:7: Video: h264, yuv420p, 1x1
  Stream #0:1: Video: h264 (High 10), yuv420p10le(tv), 3840x2160, 24 fps
  Stream #0:2: Audio: opus, 48000 Hz, stereo, fltp",
        ))
        .unwrap();
        assert_eq!(plan.video, 1);
        assert!(!plan.copy_video);
        assert_eq!(plan.audio, Some((2, false)));
        let joined = joined(&plan);
        assert!(joined.contains("-map 0:1 -map 0:2"));
        assert!(joined.contains("-c:v h264_videotoolbox"));
        assert!(joined.contains("-b:v 16000k"));
        assert!(joined.contains("-c:a aac"));
    }

    #[test]
    fn tags_hevc_for_apple_players() {
        let joined = joined(&plan(described("  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv), 64x64, 25 fps")).unwrap());
        assert!(joined.contains("-c:v copy -tag:v hvc1"));
        assert!(!joined.contains("-c:a"));
    }

    #[test]
    fn rejects_files_without_video() {
        assert!(plan(described("  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp")).is_err());
        assert!(describe("in.bin: Invalid data found when processing input").is_none());
    }

    struct Quiet;
    impl Job for Quiet {
        fn cancelled(&self) -> bool {
            false
        }
        fn progress(&self, _: f64) {}
    }

    /// The real sidecar, when it has been built (scripts/build-ffmpeg.sh).
    fn built_sidecar() -> Option<PathBuf> {
        let found = sidecar("ffmpeg");
        if found.is_none() {
            assert!(
                !Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").exists(),
                "ffmpeg was built but the sidecar lookup did not find it"
            );
        }
        found
    }

    fn codecs(file: &Path) -> Vec<String> {
        probe(&sidecar("ffmpeg").unwrap(), file).unwrap().streams.into_iter().map(|s| s.codec).collect()
    }

    #[test]
    fn rewraps_h264_mkv_without_reencoding() {
        let Some(ffmpeg) = built_sidecar() else { return };
        let dir = tempfile::tempdir().unwrap();
        let frames: Vec<u8> = (0..10u32)
            .flat_map(|frame| (0..64 * 64 * 3 / 2).map(move |i| ((i as u32 * 3 + frame) % 251) as u8))
            .collect();
        std::fs::write(dir.path().join("video.yuv"), frames).unwrap();
        let source = dir.path().join("h264.mkv");
        let made = Command::new(ffmpeg)
            .current_dir(dir.path())
            .args(["-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "64x64", "-r", "10", "-i", "video.yuv"])
            .args(["-c:v", "h264_videotoolbox", "-allow_sw", "1", "-b:v", "500k"])
            .arg(&source)
            .status()
            .unwrap();
        assert!(made.success());
        let output = dir.path().join("out.mp4");
        to_mp4(&source, &output, &Quiet).unwrap();
        assert_eq!(codecs(&output), ["h264"]);
        assert!(plan(probe(&sidecar("ffmpeg").unwrap(), &source).unwrap()).unwrap().copy_video);
        // Check the wording of the shipped version, which a sample in a test cannot.
        let turned = dir.path().join("turned.mov");
        let ffmpeg = sidecar("ffmpeg").unwrap();
        assert!(Command::new(&ffmpeg).args(["-v", "error", "-display_rotation", "90", "-i"]).arg(&output)
            .args(["-c", "copy"]).arg(&turned).status().unwrap().success());
        let found = probe(&ffmpeg, &turned).unwrap();
        assert_eq!((found.streams[0].rotation, found.streams[0].size), (90, Some((64, 64))));
        assert!((found.duration.unwrap() - 1.0).abs() < 0.2);
    }

    #[test]
    fn converts_an_mkv_end_to_end() {
        let Some(ffmpeg) = built_sidecar() else { return };
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("sample.mkv");
        // One second of raw 64x64 frames and a sine tone, packed as MPEG-4 Part 2 + MP2 in MKV:
        // neither stream is playable in WebKit, so both must be re-encoded.
        let frames: Vec<u8> = (0..25u32)
            .flat_map(|frame| (0..64 * 64 * 3 / 2).map(move |i| ((i as u32 + frame * 7) % 251) as u8))
            .collect();
        let tone: Vec<u8> = (0..44_100)
            .flat_map(|i| (((i as f64 * 440.0 * std::f64::consts::TAU / 44_100.0).sin() * 8000.0) as i16).to_le_bytes())
            .collect();
        std::fs::write(dir.path().join("video.yuv"), frames).unwrap();
        std::fs::write(dir.path().join("audio.pcm"), tone).unwrap();
        let made = Command::new(ffmpeg)
            .current_dir(dir.path())
            .args(["-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "64x64", "-r", "25", "-i", "video.yuv"])
            .args(["-f", "s16le", "-ar", "44100", "-ac", "1", "-i", "audio.pcm"])
            .args(["-c:v", "mpeg4", "-c:a", "mp2"])
            .arg(&source)
            .status()
            .unwrap();
        assert!(made.success());
        let output = dir.path().join("out.mp4");
        to_mp4(&source, &output, &Quiet).unwrap();
        let bytes = std::fs::read(&output).unwrap();
        assert_eq!(onebox_video::video_extension(&bytes[..64]), Some("mp4"));
        assert_eq!(codecs(&output), ["h264", "aac"]);
    }

    #[test]
    fn joins_a_picture_and_a_sound_unchanged() {
        let Some(ffmpeg) = built_sidecar() else { return };
        let dir = tempfile::tempdir().unwrap();
        let (video, audio, output) = (dir.path().join("v.mp4"), dir.path().join("a.m4a"), dir.path().join("out.mp4"));
        if let (Ok(v), Ok(a)) = (std::env::var("ONEBOX_TEST_JOIN_VIDEO"), std::env::var("ONEBOX_TEST_JOIN_AUDIO")) {
            std::fs::copy(v, &video).unwrap();
            std::fs::copy(a, &audio).unwrap();
        } else {
            std::fs::write(dir.path().join("v.yuv"), vec![90u8; 64 * 64 * 3 / 2 * 25]).unwrap();
            std::fs::write(dir.path().join("a.pcm"), vec![0u8; 88_200]).unwrap();
            assert!(Command::new(&ffmpeg).current_dir(dir.path())
                .args(["-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "64x64", "-r", "25", "-i", "v.yuv"])
                .args(["-f", "s16le", "-ar", "44100", "-ac", "1", "-i", "a.pcm"])
                .args(["-map", "0:v", "-c:v", "h264_videotoolbox", "-allow_sw", "1", "-b:v", "500k", "-f", "mp4", "v.mp4"])
                .args(["-map", "1:a", "-c:a", "aac", "-f", "mp4", "a.m4a"]).status().unwrap().success());
        }
        join(&video, &audio, &output).unwrap();
        let found = probe(&ffmpeg, &output).unwrap();
        println!("{found:?}");
        assert_eq!(found.streams.iter().map(|s| (s.codec.as_str(), s.video, s.audio)).collect::<Vec<_>>(), [("h264", true, false), ("aac", false, true)]);
        assert!(join(&audio, &video, &output).is_err());
        // Its own picture stands in for a cover, and a cover loses its bars.
        let (picture, cut) = (dir.path().join("frame.jpg"), dir.path().join("cut.jpg"));
        assert!(frame(&output, &picture) && unpad(&picture, &cut));
        let size = found.streams[0].size.unwrap();
        assert_eq!(probe(&ffmpeg, &picture).unwrap().streams[0].size, Some(size));
        assert_eq!(probe(&ffmpeg, &cut).unwrap().streams[0].size.unwrap().0, size.0);
        assert!(!frame(&audio, &cut.with_extension("none")));
    }
}
