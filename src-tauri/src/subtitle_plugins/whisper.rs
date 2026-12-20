//! Pinned Apple Silicon whisper.cpp CLI and multilingual Small Q5_1 weights.
//! No npm install scripts, Python environment or shared Qwen files.
use super::{active, io, real_dir, release, OWNER};
use serde::Serialize;
use std::{fs, path::Path, process::Command};

pub(super) const VERSION: &str = "1.9.6";
const CLI_URL: &str = "https://registry.npmjs.org/@deepailab/whisper-cpp-darwin-arm64/-/whisper-cpp-darwin-arm64-1.9.6.tgz";
const PACKAGE_HASH: &str = "c1a912b5111ca88bf4b834c7d85029fc8cf49249be01d5611c01f42960029f9c";
const CLI_HASH: &str = "c77d49a8823279f7e8023a74aba95c6fef2a199ab20a8d1b27919687dc960473";
const ARCHIVE: &str = "package/whisper-cpp-b5907-darwin-arm64.tar.gz";
pub(super) const REVISION: &str = "5359861c739e955e79d9a303bcbc70fb988958b1";
const MODEL_HASH: &str = "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb";
pub(crate) const MODEL: &str = "ggml-small-q5_1.bin";
pub(super) const SIZE: u64 = 190085487;

pub(super) fn complete(dir: &Path) -> bool {
    real_dir(dir)
        && [("whisper-cli", 7847928), (MODEL, SIZE)]
            .iter()
            .all(|(name, size)| {
                dir.join(name)
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.len() == *size)
            })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Info {
    version: Option<String>,
    latest: &'static str,
    latest_revision: &'static str,
    can_install: bool,
    ready: bool,
}

pub(super) fn info(root: &Path, engine: super::Engine, latest: &'static str, revision: &'static str) -> Info {
    let base = root.join(engine.name());
    let dir = active(&base).map(|slot| base.join(slot));
    let version = dir
        .as_ref()
        .map(|d| fs::read_to_string(d.join(OWNER)).unwrap_or_default());
    let ready = dir.is_some_and(|d| super::complete(&d, engine));
    Info {
        can_install: version.as_deref().and_then(release::version) <= release::version(latest),
        version,
        latest,
        latest_revision: revision,
        ready,
    }
}

fn verify(path: &Path, hash: &str) -> Result<(), String> {
    let file = fs::File::open(path).map_err(io)?;
    if crate::attachments::copy_with_hash(file, std::io::sink())? != hash {
        return Err("Whisper 文件校验失败，请修复插件".into());
    }
    Ok(())
}

pub(crate) fn command(dir: &Path) -> Result<Command, String> {
    let cli = dir.join("whisper-cli");
    verify(&cli, CLI_HASH)?;
    Ok(Command::new(cli))
}

pub(super) fn install(
    dir: &Path,
    tmp: &Path,
    run: impl Fn(&mut Command, u8, &'static str, bool) -> Result<(), String>,
) -> Result<(), String> {
    let download = |url: &str, dest: &Path, limit: u64, step, stage, progress| {
        run(
            Command::new("/usr/bin/curl")
                .args([
                    "-q",
                    "-fsSL",
                    "--proto",
                    "=https",
                    "--connect-timeout",
                    "20",
                    "--retry",
                    "2",
                    "--max-time",
                    "1200",
                    "--max-filesize",
                    &limit.to_string(),
                    "-o",
                ])
                .arg(dest)
                .arg(url),
            step,
            stage,
            progress,
        )
    };
    let package = tmp.join("cli.tgz");
    download(CLI_URL, &package, 3_000_000, 1, "下载 Whisper 引擎", false)?;
    verify(&package, PACKAGE_HASH)?;
    run(
        Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&package)
            .arg("-C")
            .arg(tmp)
            .args([ARCHIVE, "package/NOTICE"]),
        2,
        "校验引擎包",
        false,
    )?;
    run(
        Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(tmp.join(ARCHIVE))
            .args(["whisper-cli", "LICENSE"]),
        3,
        "解压引擎",
        false,
    )?;
    fs::rename(tmp.join("package/NOTICE"), dir.join("NOTICE")).map_err(io)?;
    run(command(dir)?.arg("--help"), 4, "验证 Whisper 引擎", false)?;
    let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/{REVISION}/{MODEL}");
    let model = dir.join(MODEL);
    download(&url, &model, SIZE, 5, "下载 Whisper Small", true)?;
    verify(&model, MODEL_HASH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subtitle_plugins::{install, installed, manage, Engine};
    use std::sync::atomic::AtomicBool;

    #[test]
    fn independent_slots_and_failed_repair() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let engine = Engine::Whisper;
        fs::create_dir(root.join("qwen")).unwrap();
        fs::write(root.join("qwen/active"), "a").unwrap();
        assert!(manage(root, engine, Some("0.0.1"), |_, _, _| unreachable!()).is_err());
        manage(root, engine, Some(VERSION), |slot, _, _| {
            fs::File::create(slot.join(MODEL))
                .unwrap()
                .set_len(SIZE)
                .unwrap();
            fs::File::create(slot.join("whisper-cli"))
                .unwrap()
                .set_len(7847928)
                .unwrap();
            Ok(())
        })
        .unwrap();
        assert!(info(root, engine, VERSION, REVISION).ready);
        let original = installed(root, engine).unwrap();
        assert!(command(&original).is_err());
        assert!(manage(root, engine, Some(VERSION), |_, _, _| Err("cancel".into())).is_err());
        assert_eq!(installed(root, engine), Some(original));
        manage(root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(!info(root, engine, VERSION, REVISION).ready);
        assert_eq!(fs::read_to_string(root.join("qwen/active")).unwrap(), "a");
    }

    #[test]
    #[ignore = "downloads Whisper Small into a temporary plugin directory on Apple Silicon"]
    fn live_install_whisper() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("插件 test");
        let engine = Engine::Whisper;
        let cancel = AtomicBool::new(false);
        manage(&root, engine, Some(VERSION), |dir, old, package| {
            install(dir, old, engine, package, &cancel, |_| {})
        })
        .unwrap();
        assert!(info(&root, Engine::Whisper, VERSION, REVISION).ready);
        if let Some(video) = std::env::var_os("ONEBOX_TEST_VIDEO") {
            let result =
                crate::subtitles::recognize(&root, Path::new(&video), engine, &cancel).unwrap();
            assert!(result.contains(" --> "));
        }
        manage(&root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(installed(&root, engine).is_none());
    }
}
