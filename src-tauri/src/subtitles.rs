//! The speech engine and weights live outside the application. No network access is
//! needed for recognition. The existing video path permission check also applies here.
use crate::{
    attachments::{video_asset_path, MediaJobs},
    convert::sidecar,
};
use serde::Deserialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};

pub(crate) mod burn;

// Keep existing sidecars available to workspace moves and cleanup protection.
// The built-in player only exports originals while subtitle editing is retired.
pub(crate) const VIDEO_SUBTITLES: bool = false;

pub(crate) fn require_subtitles() -> Result<(), String> {
    VIDEO_SUBTITLES.then_some(()).ok_or_else(|| "视频字幕功能暂不可用".into())
}

const LIMIT: u64 = 16 * 1024 * 1024;
pub(crate) const CACHE_SUFFIX: &str = ".onebox-subtitles.json";

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Qwen,
    Whisper,
    Hymt,
}

fn video(app: AppHandle, document: String, href: String) -> Result<PathBuf, String> {
    let path = video_asset_path(app, document, href)?;
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if !matches!(ext.as_str(), "mp4" | "mov" | "m4v" | "webm") {
        return Err("请先选择视频".into());
    }
    Ok(path)
}

pub(crate) fn cache_path(video: &Path) -> PathBuf {
    let mut name = video.as_os_str().to_os_string();
    name.push(CACHE_SUFFIX);
    PathBuf::from(name)
}

fn is_track(data: &str) -> bool {
    #[derive(Deserialize)]
    struct Header {
        #[serde(rename = "oneboxSubtitles")]
        version: u8,
        cues: Vec<serde::de::IgnoredAny>,
    }
    serde_json::from_str::<Header>(data).is_ok_and(|h| h.version == 1 && !h.cues.is_empty())
}

fn cache(
    video: &Path,
    content: Option<String>,
    expected: Option<String>,
) -> Result<Option<String>, String> {
    let path = cache_path(video);
    let previous = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= LIMIT => {
            let data = fs::read_to_string(&path).map_err(|e| e.to_string())?;
            if !is_track(&data) {
                return Err("旁边的同名文件不是 Onebox 字幕，已保留原文件".into());
            }
            Some(data)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        _ => return Err("字幕文件过大或路径无效".into()),
    };
    let Some(content) = content else {
        return Ok(previous);
    };
    if expected != previous {
        return Err("字幕文件已更改，请重新打开视频后再编辑".into());
    }
    if content.len() as u64 > LIMIT || !is_track(&content) {
        return Err("字幕格式或大小不符合要求".into());
    }
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    if previous.is_some() {
        file.persist(path)
    } else {
        file.persist_noclobber(path)
    }
    .map_err(|e| e.to_string())?;
    Ok(None)
}

#[tauri::command]
pub async fn video_subtitles(
    app: AppHandle,
    document: String,
    href: String,
    content: Option<String>,
    expected: Option<String>,
) -> Result<Option<String>, String> {
    require_subtitles()?;
    let path = video(app, document, href)?;
    tokio::task::spawn_blocking(move || {
        let _guard = crate::attachments::FILE_OPERATION
            .lock()
            .map_err(|e| e.to_string())?;
        cache(&path, content, expected)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn run(command: &mut Command, cancelled: &AtomicBool, error: &str) -> Result<(), String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("{error}（{e}）"))?;
    loop {
        if cancelled.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("已取消识别".into());
        }
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return if status.success() {
                Ok(())
            } else {
                Err(error.into())
            };
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

pub(crate) fn recognize(
    runtime: &Path,
    source: &Path,
    engine: Engine,
    cancelled: &AtomicBool,
) -> Result<String, String> {
    let runtime = crate::subtitle_plugins::installed(runtime, engine)
        .ok_or("请在设置中安装或修复字幕插件")?;
    use crate::subtitle_plugins::whisper;
    let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
    let audio = scratch.path().join("audio.wav");

    let ffmpeg = sidecar("ffmpeg").ok_or("找不到 FFmpeg")?;
    run(
        Command::new(ffmpeg)
            .args([
                "-nostdin",
                "-protocol_whitelist",
                "file",
                "-format_whitelist",
                "mov,matroska,webm",
                "-i",
            ])
            .arg(source)
            .args([
                "-map",
                "0:a:0",
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-af",
                "aresample=async=1:first_pts=0",
            ])
            .arg(&audio),
        cancelled,
        "视频没有可用音轨或音频提取失败",
    )?;
    let output = match engine {
        Engine::Hymt => return Err("翻译插件不支持语音识别".into()),
        Engine::Qwen => {
            let output = scratch.path().join("transcript.json");
            run(
                Command::new(runtime.join("env/bin/python"))
                    .current_dir(&runtime)
                    .args(["-I", "recognize.py", engine.name()])
                    .arg(audio)
                    .arg(&output),
                cancelled,
                "本地字幕识别失败，请检查模型与可用内存",
            )?;
            output
        }
        Engine::Whisper => {
            let base = scratch.path().join("transcript");
            run(
                whisper::command(&runtime)?
                    .current_dir(scratch.path())
                    .arg("-m")
                    .arg(runtime.join(whisper::MODEL))
                    .args(["-l", "auto", "-ml", "64", "-sow", "-osrt", "-of"])
                    .arg(&base)
                    .arg("-f")
                    .arg(audio),
                cancelled,
                "Whisper 识别失败，请检查模型与可用内存",
            )?;
            base.with_extension("srt")
        }
    };
    if output.metadata().map_err(|e| e.to_string())?.len() > LIMIT {
        return Err("识别结果过大，请分段处理".into());
    }
    fs::read_to_string(output).map_err(|e| e.to_string())
}

// A plugin must not be replaced or removed while a recognition process uses it.
pub(crate) fn begin(jobs: &MediaJobs, id: &str) -> Result<Arc<AtomicBool>, String> {
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut active = jobs.0.lock().map_err(|e| e.to_string())?;
        if !id.starts_with("subtitle:") || active.keys().any(|key| key.starts_with("subtitle:")) {
            return Err("字幕识别或插件管理正在进行，请稍后重试".into());
        }
        active.insert(id.to_owned(), cancelled.clone());
    }
    Ok(cancelled)
}

#[tauri::command]
pub async fn transcribe_video(
    app: AppHandle,
    document: String,
    href: String,
    id: String,
    engine: Engine,
) -> Result<String, String> {
    require_subtitles()?;
    let source = video(app.clone(), document, href)?;
    let runtime = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("subtitles");
    let jobs = app.state::<MediaJobs>();
    let cancelled = begin(&jobs, &id)?;
    let result =
        tokio::task::spawn_blocking(move || recognize(&runtime, &source, engine, &cancelled)).await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    result.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_replace_own_subtitles() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("电影.mp4");
        assert_eq!(cache(&video, None, None).unwrap(), None);
        let data = r#"{"oneboxSubtitles":1,"cues":[{"start":0,"end":1,"en":"Hi","zh":""}]}"#;
        cache(&video, Some(data.into()), None).unwrap();
        let edit = data.replace("Hi", "Hello");
        assert!(cache(&video, Some(edit.clone()), None).is_err());
        cache(&video, Some(edit.clone()), Some(data.into())).unwrap();
        assert!(cache(&video, Some(data.into()), Some(data.into())).is_err());
        assert_eq!(cache(&video, None, None).unwrap(), Some(edit));
        fs::write(cache_path(&video), "unrelated").unwrap();
        assert!(cache(&video, Some(data.into()), None).is_err());
        assert_eq!(fs::read_to_string(cache_path(&video)).unwrap(), "unrelated");
    }
}
