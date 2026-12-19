//! Converts videos WebKit cannot play (MKV, AVI, FLV, WMV, ...) to MP4 with the bundled ffmpeg.
//!
//! Streams WebKit already decodes (H.264 in 8-bit 4:2:0, HEVC, AAC) are copied unchanged, so a
//! typical MKV is only rewrapped. Anything else is encoded with VideoToolbox (H.264) and AAC.

use serde::Deserialize;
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

/// Locates a bundled sidecar (`ffmpeg`, `ffprobe`) next to the app executable.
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

#[derive(Debug, Deserialize)]
struct Probe {
    #[serde(default)]
    streams: Vec<Stream>,
    format: Option<Format>,
}

#[derive(Debug, Deserialize)]
struct Stream {
    index: u32,
    codec_type: Option<String>,
    codec_name: Option<String>,
    pix_fmt: Option<String>,
    width: Option<u32>,
    #[serde(default)]
    side_data_list: Vec<SideData>,
    height: Option<u32>,
    #[serde(default)]
    disposition: Disposition,
}

#[derive(Debug, Deserialize)]
struct SideData {
    rotation: Option<i32>,
}

#[derive(Debug, Default, Deserialize)]
struct Disposition {
    #[serde(default)]
    attached_pic: u8,
}

#[derive(Debug, Deserialize)]
struct Format {
    duration: Option<String>,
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
        .find(|s| s.codec_type.as_deref() == Some("video") && s.disposition.attached_pic == 0)
        .ok_or("文件里没有可识别的视频画面")?;
    let codec = video.codec_name.as_deref().unwrap_or_default();
    let pix = video.pix_fmt.as_deref().unwrap_or_default();
    // WebKit's hardware decoder handles 8-bit 4:2:0 H.264 and all common HEVC profiles.
    let copy_video = (codec == "h264" && matches!(pix, "yuv420p" | "yuvj420p")) || codec == "hevc";
    let audio = probe
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("audio"))
        .map(|s| (s.index, matches!(s.codec_name.as_deref(), Some("aac" | "alac"))));
    Ok(Plan {
        video: video.index,
        copy_video,
        hevc: codec == "hevc",
        display_width: if video.side_data_list.iter().any(|s| s.rotation.unwrap_or(0) % 180 != 0) {
            video.height
        } else {
            video.width
        }.unwrap_or_default(),
        height: video.height.unwrap_or(1080),
        audio,
        duration: probe
            .format
            .and_then(|f| f.duration)
            .and_then(|d| d.parse().ok())
            .filter(|d: &f64| *d > 0.0),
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

fn probe(ffprobe: &Path, input: &Path) -> Result<Probe, String> {
    let output = Command::new(ffprobe)
        .args(["-v", "error", "-show_entries"])
        .arg("stream=index,codec_type,codec_name,pix_fmt,width,height:stream_side_data=rotation:stream_disposition=attached_pic:format=duration")
        .args(["-of", "json"])
        .arg(input)
        .stdin(Stdio::null())
        .output()
        .map_err(|err| format!("无法启动视频转换组件：{err}"))?;
    if !output.status.success() {
        return Err("无法识别这个视频文件".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "无法识别这个视频文件".into())
}

/// Converts `input` into an MP4 at `output`.
pub(crate) fn to_mp4(input: &Path, output: &Path, job: &dyn Job) -> Result<(), String> {
    encode_mp4(input, output, job, None)
}

pub(crate) fn encode_mp4(input: &Path, output: &Path, job: &dyn Job, subtitles: Option<CaptionStrip<'_>>) -> Result<(), String> {
    let (Some(ffmpeg), Some(ffprobe)) = (sidecar("ffmpeg"), sidecar("ffprobe")) else {
        return Err("缺少视频转换组件（ffmpeg），无法导入这种格式".into());
    };
    let plan = plan(probe(&ffprobe, input)?)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn probe_json(json: &str) -> Probe {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn copies_streams_webkit_can_play() {
        let plan = plan(probe_json(
            r#"{"streams":[{"index":0,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p","height":720},
                {"index":1,"codec_type":"audio","codec_name":"aac"}],"format":{"duration":"12.5"}}"#,
        ))
        .unwrap();
        assert!(plan.copy_video);
        assert_eq!(plan.audio, Some((1, true)));
        assert_eq!(plan.duration, Some(12.5));
    }

    #[test]
    fn encodes_streams_webkit_cannot_play() {
        let plan = plan(probe_json(
            r#"{"streams":[{"index":0,"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}},
                {"index":1,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p10le","height":2160},
                {"index":2,"codec_type":"audio","codec_name":"opus"}]}"#,
        ))
        .unwrap();
        assert_eq!(plan.video, 1);
        assert!(!plan.copy_video);
        assert_eq!(plan.audio, Some((2, false)));
        let args: Vec<String> = arguments(&plan, Path::new("in.mkv"), Path::new("out.mp4"), None)
            .into_iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let joined = args.join(" ");
        assert!(joined.contains("-map 0:1 -map 0:2"));
        assert!(joined.contains("-c:v h264_videotoolbox"));
        assert!(joined.contains("-b:v 16000k"));
        assert!(joined.contains("-c:a aac"));
    }

    #[test]
    fn tags_hevc_for_apple_players() {
        let plan = plan(probe_json(r#"{"streams":[{"index":0,"codec_type":"video","codec_name":"hevc","pix_fmt":"yuv420p10le"}]}"#)).unwrap();
        let joined = arguments(&plan, Path::new("a"), Path::new("b"), None)
            .into_iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(joined.contains("-c:v copy -tag:v hvc1"));
        assert!(!joined.contains("-c:a"));
    }

    #[test]
    fn rejects_files_without_video() {
        assert!(plan(probe_json(r#"{"streams":[{"index":0,"codec_type":"audio","codec_name":"mp3"}]}"#)).is_err());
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
        probe(&sidecar("ffprobe").unwrap(), file)
            .unwrap()
            .streams
            .into_iter()
            .filter_map(|s| s.codec_name)
            .collect()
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
        assert!(plan(probe(&sidecar("ffprobe").unwrap(), &source).unwrap()).unwrap().copy_video);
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
}
