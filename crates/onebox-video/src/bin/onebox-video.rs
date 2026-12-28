//! Download one share to an existing directory; emit the local files as JSON.
use onebox_video::{download, Task};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

struct Console;
impl Task for Console {
    fn cancelled(&self) -> bool {
        false
    }
    fn progress(&self, _: u64, _: Option<u64>) {}
}

fn keep(file: NamedTempFile, ext: &str) -> Result<PathBuf, String> {
    let name = file.path().file_name().unwrap().to_string_lossy();
    let path = file
        .path()
        .with_file_name(format!("video-{}.{ext}", name.trim_start_matches('.')));
    file.persist_noclobber(&path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn run() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [text, directory] = args.as_slice() else {
        return Err("用法：onebox-video <视频链接或分享文案> <输出目录>".into());
    };
    let media = download(text, Path::new(directory), &Console)?;
    let video = keep(media.video, media.extension)?;
    // Without ffmpeg at hand the sound of a YouTube video stays a file of its own.
    let audio = media.audio.map(|file| keep(file, "m4a")).transpose()?;
    let cover = media.cover.and_then(|(file, ext)| keep(file, ext).ok());
    println!(
        "{}",
        serde_json::json!({"title":media.title,"video":video,"audio":audio,"cover":cover})
    );
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1)
    }
}
