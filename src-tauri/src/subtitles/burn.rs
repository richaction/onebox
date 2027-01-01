//! Render once per cue. The concat timeline uses generated names only. No user
//! text or external file paths enter the FFmpeg filter or playlist.
use super::{video, MediaJobs};
use crate::{
    attachments::ConvertTask,
    convert::{encode_mp4, CaptionStrip, Job},
};
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

#[derive(Deserialize, Serialize)]
pub(crate) struct Cue {
    start: f64,
    end: f64,
    zh: String,
    en: String,
}

const STRIP_WIDTH: u32 = 1280;

#[cfg(target_os = "macos")]
fn draw(file: &Path, height: u32, zh: &str, en: &str) -> Result<(), String> {
    use std::ffi::{c_char, c_int, CString};
    extern "C" {
        fn onebox_caption_png(
            path: *const c_char,
            width: u32,
            height: u32,
            zh: *const c_char,
            en: *const c_char,
        ) -> c_int;
    }
    let cstr = |s: &str| CString::new(s).map_err(|_| "字幕格式或大小不符合要求");
    let path = cstr(file.to_str().ok_or("无效文件名")?)?;
    let (zh, en) = (cstr(zh)?, cstr(en)?);
    // All UTF-8 buffers outlive the synchronous AppKit drawing call.
    let rendered =
        unsafe { onebox_caption_png(path.as_ptr(), STRIP_WIDTH, height, zh.as_ptr(), en.as_ptr()) };
    if rendered == 0 {
        return Err("无法绘制字幕".into());
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn draw(_: &Path, _: u32, _: &str, _: &str) -> Result<(), String> {
    Err("当前平台不支持字幕视频导出".into())
}

fn copy_original(input: &Path, output: &mut std::fs::File, job: &dyn Job) -> Result<(), String> {
    let mut source = std::fs::File::open(input).map_err(|e| e.to_string())?;
    let length = source.metadata().map_err(|e| e.to_string())?.len();
    let mut buffer = vec![0; 1024 * 1024];
    let mut copied = 0u64;
    let mut percent = 0;
    loop {
        if job.cancelled() {
            return Err("已取消".into());
        }
        let size = source.read(&mut buffer).map_err(|e| e.to_string())?;
        if size == 0 {
            break;
        }
        output
            .write_all(&buffer[..size])
            .map_err(|e| e.to_string())?;
        copied += size as u64;
        let fraction = (copied as f64 / length.max(1) as f64).min(1.0);
        let next = (fraction * 100.0) as u32;
        if next > percent {
            percent = next;
            job.progress(fraction);
        }
    }
    if copied != length {
        return Err("视频文件已更改，请重试".into());
    }
    Ok(())
}

/// Merged videos kept for the next export or copy. Several, because the clipboard may still point to one.
const KEPT: usize = 3;

/// The video with its captions in the picture. Merging takes a while, so exporting and copying share
/// the result for as long as neither the video nor the chosen captions change.
fn merged(cache: &Path, input: &Path, cues: &[Cue], job: &dyn Job) -> Result<PathBuf, String> {
    let text = |e: std::io::Error| e.to_string();
    let meta = input.metadata().map_err(text)?;
    let changed = meta.modified().map_err(text)?.duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_nanos());
    let key = serde_json::to_vec(&(input, meta.len(), changed.to_string(), cues)).map_err(|e| e.to_string())?;
    let key = crate::attachments::copy_with_hash(key.as_slice(), std::io::sink())?;
    let folder = cache.join(&key[..24]);
    let stem = input.file_stem().and_then(|name| name.to_str()).ok_or("无效文件名")?;
    let file = folder.join(format!("{stem}-subtitled.mp4"));
    if !file.is_file() {
        std::fs::create_dir_all(cache).map_err(text)?;
        let staged = tempfile::Builder::new().suffix(".mp4").tempfile_in(cache).map_err(text)?;
        burn(input, staged.path(), cues, job)?;
        if job.cancelled() {
            return Err("已取消".into());
        }
        std::fs::create_dir_all(&folder).map_err(text)?;
        staged.persist(&file).map_err(|e| e.to_string())?;
    }
    // Last used counts, not last made.
    let _ = std::fs::File::open(&file).and_then(|file| file.set_modified(std::time::SystemTime::now()));
    prune(cache, &folder);
    Ok(file)
}

/// Removes copies made here that can be made again, never a video from a document.
fn prune(cache: &Path, current: &Path) {
    let used = |folder: &Path| std::fs::read_dir(folder).ok()?.flatten().filter_map(|file| file.metadata().ok()?.modified().ok()).max();
    let mut folders: Vec<_> = std::fs::read_dir(cache).into_iter().flatten().flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()) && entry.path() != current)
        .map(|entry| (used(&entry.path()), entry.path()))
        .collect();
    folders.sort_by(|a, b| b.cmp(a));
    for (_, folder) in folders.into_iter().skip(KEPT - 1) {
        let _ = std::fs::remove_dir_all(folder);
    }
}

fn export(cache: &Path, input: &Path, output: &Path, cues: Option<&[Cue]>, job: &dyn Job) -> Result<(), String> {
    // A missing track means a byte-for-byte copy. An invalid track must never silently
    // produce an uncaptioned file with an MP4 extension.
    let extension = if cues.is_some() {
        std::ffi::OsStr::new("mp4")
    } else {
        input.extension().ok_or("导出文件扩展名无效")?
    };
    if !output
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(extension))
    {
        return Err("导出文件扩展名无效".into());
    }
    if output.exists() {
        return Err("请选择新的文件名，已有视频不会被覆盖".into());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(output.parent().ok_or("无效文件名")?)
        .map_err(|e| e.to_string())?;
    if let Some(cues) = cues {
        std::fs::copy(merged(cache, input, cues, job)?, tmp.path()).map_err(|e| e.to_string())?;
    } else {
        copy_original(input, tmp.as_file_mut(), job)?;
    }
    if job.cancelled() {
        return Err("已取消".into());
    }
    tmp.persist_noclobber(output).map_err(|e| e.to_string())?;
    Ok(())
}

fn burn(input: &Path, output: &Path, cues: &[Cue], job: &dyn Job) -> Result<(), String> {
    if cues.is_empty() || cues.len() > 50000 {
        return Err("字幕格式或大小不符合要求".into());
    }
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let bilingual = cues
        .iter()
        .any(|cue| !cue.zh.is_empty() && !cue.en.is_empty());
    let height = if bilingual { 108 } else { 68 };
    draw(&dir.path().join("blank.png"), height, "", "")?;
    let mut list = String::from("ffconcat version 1.0\n");
    let mut previous = 0.0;
    for (i, cue) in cues.iter().enumerate() {
        if job.cancelled() {
            return Err("已取消".into());
        }
        if !cue.start.is_finite()
            || !cue.end.is_finite()
            || cue.start < previous
            || cue.end <= cue.start
            || cue.end > 864000.0
            || cue.zh.len() + cue.en.len() > 16384
        {
            return Err("字幕格式或大小不符合要求".into());
        }
        if cue.start > previous {
            list.push_str(&format!(
                "file blank.png\nduration {:.6}\n",
                cue.start - previous
            ));
        }
        draw(
            &dir.path().join(format!("{i}.png")),
            height,
            &cue.zh,
            &cue.en,
        )?;
        list.push_str(&format!(
            "file {i}.png\nduration {:.6}\n",
            cue.end - cue.start
        ));
        previous = cue.end;
    }
    list.push_str("file blank.png\n");
    let playlist = dir.path().join("captions.ffconcat");
    std::fs::write(&playlist, list).map_err(|e| e.to_string())?;
    let strip = CaptionStrip {
        playlist: &playlist,
        width: STRIP_WIDTH,
        height,
    };
    encode_mp4(input, output, job, Some(strip))
}

/// A merged video on the clipboard, with the clipboard's change count.
#[derive(Serialize)]
pub(crate) struct Copied {
    path: PathBuf,
    stamp: isize,
}

#[cfg(target_os = "macos")]
fn copy(path: PathBuf) -> Result<Copied, String> {
    let stamp = objc2::rc::autoreleasepool(|_| {
        let board = objc2_app_kit::NSPasteboard::generalPasteboard();
        crate::clipboard::write_files_to_pasteboard(&board, std::slice::from_ref(&path))
    })?;
    Ok(Copied { path, stamp })
}

#[cfg(not(target_os = "macos"))]
fn copy(_: PathBuf) -> Result<Copied, String> {
    Err("当前平台不支持复制媒体到系统剪贴板".into())
}

/// Saves the video, with captions in the picture if there are any. Without a path it goes to the clipboard.
#[tauri::command]
pub(crate) async fn export_video(
    app: AppHandle,
    document: String,
    href: String,
    path: Option<String>,
    cues: Option<Vec<Cue>>,
    id: String,
    updates: tauri::ipc::Channel<f64>,
) -> Result<Option<Copied>, String> {
    if cues.is_some() || path.is_none() {
        super::require_subtitles()?;
    }
    let input = video(app.clone(), document, href)?;
    let output = path.map(|path| crate::fs::selected_path(&app, path)).transpose()?;
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("merged-videos");
    let jobs = app.state::<MediaJobs>();
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut active = jobs.0.lock().map_err(|e| e.to_string())?;
        if !id.starts_with("export:") || active.contains_key(&id) {
            return Err("任务已存在".into());
        }
        active.insert(id.clone(), cancelled.clone());
    }
    let result = tokio::task::spawn_blocking(move || {
        let job = ConvertTask { cancelled, updates };
        match output {
            Some(output) => export(&cache, &input, &output, cues.as_deref(), &job).map(|()| None),
            None => copy(merged(&cache, &input, cues.as_deref().ok_or("没有可用的字幕")?, &job)?).map(Some),
        }
    })
    .await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    let copied = result.map_err(|e| e.to_string())??;
    if let Some(copied) = &copied {
        // Pasting it into a document reads it from here.
        app.fs_scope().allow_file(&copied.path).map_err(|e| e.to_string())?;
    }
    Ok(copied)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::convert::sidecar;
    use std::{fs, process::Command};

    struct TestJob(bool);
    impl Job for TestJob {
        fn cancelled(&self) -> bool {
            self.0
        }
        fn progress(&self, fraction: f64) {
            assert!((0.0..=1.0).contains(&fraction));
        }
    }

    #[test]
    fn copies_the_original_without_transcoding_or_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.MOV");
        let output = dir.path().join("copy.mov");
        let cache = dir.path().join("cache");
        let original = vec![17u8; 1024 * 1024 + 37];
        fs::write(&source, &original).unwrap();
        assert!(export(
            &cache,
            &source,
            &output.with_extension("mp4"),
            None,
            &TestJob(false)
        )
        .is_err());
        assert!(export(&cache, &source, &output, None, &TestJob(true)).is_err());
        assert!(!output.exists());
        export(&cache, &source, &output, None, &TestJob(false)).unwrap();
        assert_eq!(fs::read(&output).unwrap(), original);
        fs::write(&output, b"existing").unwrap();
        assert!(export(&cache, &source, &output, None, &TestJob(false)).is_err());
        assert_eq!(fs::read(&output).unwrap(), b"existing");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn burns_bilingual_text_only_during_cues_and_preserves_the_source_and_audio() {
        let Some(ffmpeg) = sidecar("ffmpeg") else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let source = path.join("source.mp4");
        let output = path.join("带字幕 1.mp4");
        let cache = path.join("cache");
        let cues = [Cue {
            start: 0.24,
            end: 0.68,
            zh: "你好，世界".into(),
            en: "Hello world!".into(),
        }];
        fs::write(path.join("frames.yuv"), vec![128u8; 640 * 360 * 3 / 2 * 25]).unwrap();
        fs::write(path.join("sound.pcm"), vec![0u8; 44100 * 2]).unwrap();
        assert!(Command::new(&ffmpeg)
            .current_dir(path)
            .args([
                "-v",
                "error",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "yuv420p",
                "-s",
                "640x360",
                "-r",
                "25",
                "-i",
                "frames.yuv"
            ])
            .args([
                "-f",
                "s16le",
                "-ar",
                "44100",
                "-ac",
                "1",
                "-i",
                "sound.pcm",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac"
            ])
            .arg(&source)
            .status()
            .unwrap()
            .success());
        let original = fs::read(&source).unwrap();
        assert!(export(&cache, &source, &source, Some(&cues), &TestJob(false)).is_err());
        assert!(export(&cache, &source, &output, Some(&cues), &TestJob(true)).is_err());
        assert!(!output.exists());
        export(&cache, &source, &output, Some(&cues), &TestJob(false)).unwrap();
        assert_eq!(original, fs::read(&source).unwrap());
        let report = Command::new(&ffmpeg).args(["-hide_banner", "-i"]).arg(&output).output().unwrap();
        let report = String::from_utf8_lossy(&report.stderr).into_owned();
        assert!(report.contains(": Video: h264") && report.contains(": Audio: aac"));
        let check_frames = |file: &Path, bar: usize| {
            let frames = Command::new(&ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(file)
                .args(["-an", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
                .output()
                .unwrap();
            assert!(frames.status.success());
            let bottom = bar + 360;
            let frame_size = 640 * (bottom + bar);
            assert_eq!(frames.stdout.len(), 25 * frame_size);
            let frames: Vec<_> = frames.stdout.chunks_exact(frame_size).collect();
            for frame in &frames {
                assert!(frame[..640 * bar].iter().all(|&v| v < 16));
                assert!(frame[640 * bar..640 * bottom]
                    .iter()
                    .all(|&v| (110..=145).contains(&v)));
            }
            for index in [2, 21] {
                assert!(frames[index][640 * bottom..].iter().all(|&v| v < 16));
            }
            for half in frames[10][640 * bottom..].chunks_exact(640 * bar / 2) {
                assert!(half.iter().filter(|&&v| v > 185).count() > 30);
            }
        };
        check_frames(&output, 54);
        // The next export or copy reuses the merged file, which a cancelled job could not make.
        let kept = merged(&cache, &source, &cues, &TestJob(true)).unwrap();
        assert_eq!(fs::read(&kept).unwrap(), fs::read(&output).unwrap());
        assert_eq!(kept.file_name().unwrap(), "source-subtitled.mp4");
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
        let single = path.join("English.mp4");
        let mut single_cues = cues;
        single_cues[0].zh.clear();
        export(&cache, &source, &single, Some(&single_cues), &TestJob(false)).unwrap();
        check_frames(&single, 34);
        // Other captions make another file, and so does a changed video.
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 2);
        fs::File::options().append(true).open(&source).unwrap().write_all(b"x").unwrap();
        assert!(merged(&cache, &source, &single_cues, &TestJob(true)).is_err());
        assert!(kept.is_file());
    }

    #[test]
    fn keeps_only_the_merged_videos_used_last() {
        let dir = tempfile::tempdir().unwrap();
        let make = |name: &str, age: u64| {
            let folder = dir.path().join(name);
            fs::create_dir(&folder).unwrap();
            let file = fs::File::create(folder.join("v.mp4")).unwrap();
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(age)).unwrap();
            folder
        };
        let [current, old, recent, newer] = [("a", 900), ("b", 300), ("c", 200), ("d", 100)].map(|(name, age)| make(name, age));
        prune(dir.path(), &current);
        assert!(current.exists() && recent.exists() && newer.exists() && !old.exists());
    }
}
