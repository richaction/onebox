//! Signed catalog, optional on-disk plugins. The webview can select an engine,
//! never a package, executable, directory or URL. Only a verified install becomes active.
mod release;
pub(crate) mod hymt;
pub(crate) mod whisper;

enum Package {
    Qwen(Box<release::Release>),
    Whisper,
    Hymt,
}

impl Package {
    fn version(&self) -> &str {
        match self {
            Self::Qwen(r) => &r.version,
            Self::Whisper => whisper::VERSION,
            Self::Hymt => hymt::VERSION,
        }
    }
}

use crate::{
    ai_network::Network,
    attachments::MediaJobs,
    subtitles::{begin, require_subtitles, Engine, VIDEO_SUBTITLES},
};
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const SUPPORTED: bool = cfg!(all(target_os = "macos", target_arch = "aarch64"));
#[cfg(test)]
const WORKER: &str = include_str!("../../scripts/subtitles/recognize.py");
const MODELS: &str = include_str!("../../scripts/subtitles/models.py");
const UV: &str = "https://files.pythonhosted.org/packages/6d/bc/81ab953b7261ae6be40874b1f283a10873871e02eb353d354614dd8da96b/uv-0.12.5-py3-none-macosx_11_0_arm64.whl";
const UV_HASH: &str = "d87156bc174d94fae890bb7a261e2867140abb9fe1e9de81a5295e582fb9d0f5";
const OWNER: &str = ".onebox-subtitle-plugin";

impl Engine {
    pub fn name(self) -> &'static str {
        match self {
            Self::Qwen => "qwen",
            Self::Whisper => "whisper",
            Self::Hymt => "hymt",
        }
    }

    fn models(self) -> &'static [(&'static str, &'static str, u64)] {
        match self {
            Self::Hymt => &[("", hymt::MODEL, hymt::SIZE)],
            Self::Whisper => &[("", whisper::MODEL, whisper::SIZE)],
            Self::Qwen => &[
                ("Qwen3-ASR-1.7B-8bit", "model.safetensors", 2463307541),
                (
                    "Qwen3-ForcedAligner-0.6B-8bit",
                    "model.safetensors",
                    1271924386,
                ),
            ],
        }
    }
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("subtitles"))
}

fn real_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_dir())
}

fn complete(dir: &Path, engine: Engine) -> bool {
    if matches!(engine, Engine::Hymt) {
        return hymt::complete(dir);
    }
    if matches!(engine, Engine::Whisper) {
        return whisper::complete(dir);
    }
    real_dir(dir)
        && dir.join("env/bin/python").is_file()
        && dir
            .join("env/lib/python3.12/site-packages")
            .join("mlx_audio")
            .is_dir()
        && dir.join("recognize.py").is_file()
        && engine.models().iter().all(|(name, weights, size)| {
            let folder = dir.join(name);
            real_dir(&folder)
                && folder.join("config.json").is_file()
                && folder
                    .join(weights)
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.len() == *size)
        })
}

// Keep each venv at its creation path. uv uses absolute paths to its private Python.
// Only switch the small pointer file after all downloads and the smoke test succeed.
fn active(base: &Path) -> Option<&'static str> {
    match fs::read_to_string(base.join("active")).ok()?.as_str() {
        "a" => Some("a"),
        "b" => Some("b"),
        _ => None,
    }
}

fn legacy(root: &Path, engine: Engine) -> bool {
    matches!(engine, Engine::Qwen)
        && root.join("recognize.py").is_file()
        && engine
            .models()
            .iter()
            .any(|(name, _, _)| real_dir(&root.join(name)))
}

pub fn installed(root: &Path, engine: Engine) -> Option<PathBuf> {
    let base = root.join(engine.name());
    let dir = match active(&base) {
        Some(slot) => base.join(slot),
        None if matches!(engine, Engine::Qwen) => root.to_owned(),
        None => return None,
    };
    complete(&dir, engine).then_some(dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    version: Option<String>,
    latest: String,
    notes: String,
    revision: Option<String>,
    latest_revision: String,
    mlx_audio: Option<String>,
    latest_mlx_audio: String,
    runtime_mb: u32,
    can_install: bool,
    ready: bool,
}

// Read the active MLX snapshot and environment, including pre-plugin installs.
// Never label the installed model with the version of a pending release.
fn model_revision(dir: &Path, name: &str) -> Option<String> {
    let metadata = dir
        .join(name)
        .join(".cache/huggingface/download/config.json.metadata");
    let data = fs::read_to_string(metadata).ok()?;
    let rev = data.lines().next()?;
    release::hex(rev, 40).then(|| rev.to_owned())
}

fn mlx_version(dir: &Path) -> Option<String> {
    let packages = fs::read_dir(dir.join("env/lib/python3.12/site-packages")).ok()?;
    packages.flatten().find_map(|entry| {
        let file = entry.file_name();
        let v = file
            .to_str()?
            .strip_prefix("mlx_audio-")?
            .strip_suffix(".dist-info")?;
        release::version(v).map(|_| v.to_owned())
    })
}

fn info(root: &Path, engine: Engine) -> Info {
    let base = root.join(engine.name());
    let version = match active(&base) {
        Some(slot) => Some(fs::read_to_string(base.join(slot).join(OWNER)).unwrap_or_default()),
        None => legacy(root, engine).then(|| "legacy".into()),
    };
    let candidate = release::latest(root);
    let installed = installed(root, engine);
    let can_install =
        version.as_deref().and_then(release::version) <= release::version(&candidate.version);
    Info {
        latest: if can_install {
            candidate.version
        } else {
            version.clone().unwrap_or_default()
        },
        version,
        notes: candidate.notes,
        revision: installed
            .as_deref()
            .and_then(|dir| model_revision(dir, &candidate.models[0].0)),
        latest_revision: candidate.models[0].1.clone(),
        mlx_audio: installed.as_deref().and_then(mlx_version),
        latest_mlx_audio: candidate.mlx_audio,
        runtime_mb: candidate.runtime_mb,
        can_install,
        ready: installed.is_some(),
    }
}

#[derive(Serialize)]
pub struct Catalog {
    supported: bool,
    qwen: Option<Info>,
    whisper: Option<whisper::Info>,
    hymt: whisper::Info,
}

fn catalog(root: &Path) -> Catalog {
    Catalog {
        supported: SUPPORTED,
        qwen: VIDEO_SUBTITLES.then(|| info(root, Engine::Qwen)),
        whisper: VIDEO_SUBTITLES.then(|| {
            whisper::info(root, Engine::Whisper, whisper::VERSION, whisper::REVISION)
        }),
        hymt: whisper::info(root, Engine::Hymt, hymt::VERSION, hymt::REVISION),
    }
}

#[tauri::command]
pub async fn subtitle_plugins(app: AppHandle) -> Result<Catalog, String> {
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || catalog(&root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_subtitle_updates(app: AppHandle) -> Result<(), String> {
    require_subtitles()?;
    if !SUPPORTED {
        return Err("本地识别暂仅支持 Apple Silicon".into());
    }
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || release::check(&root))
        .await
        .map_err(|e| e.to_string())?
}

fn io(e: std::io::Error) -> String {
    format!("无法写入字幕插件目录（{e}）")
}

fn clear_slot(dir: &Path) -> Result<(), String> {
    if dir.try_exists().map_err(io)? {
        if !real_dir(dir) || !dir.join(OWNER).is_file() {
            return Err("发现未知目录，已保留原文件".into());
        }
        fs::remove_dir_all(dir).map_err(io)?;
    }
    Ok(())
}

fn remove_legacy(root: &Path, engine: Engine) -> Result<(), String> {
    if !legacy(root, engine) {
        return Ok(());
    }
    // Only clean up known paths from the original CLI.
    let worker = fs::read_to_string(root.join("recognize.py")).map_err(io)?;
    if !worker.contains("Optional Apple Silicon subtitle worker") {
        return Ok(());
    }
    for (name, _, _) in engine.models() {
        let dir = root.join(name);
        if real_dir(&dir) {
            fs::remove_dir_all(dir).map_err(io)?
        }
    }
    // Preserve a shared CLI runtime if another model still depends on it.
    let shared = fs::read_dir(root)
        .map_err(io)?
        .flatten()
        .any(|entry| entry.path().join("weights.npz").is_file());
    if !shared {
        let env = root.join("env");
        if real_dir(&env) && env.join("pyvenv.cfg").is_file() {
            fs::remove_dir_all(env).map_err(io)?;
        }
        if fs::read_to_string(root.join("models.py")).as_deref().ok() == Some(MODELS) {
            fs::remove_file(root.join("models.py")).map_err(io)?;
        }
        fs::remove_file(root.join("recognize.py")).map_err(io)?;
    }
    Ok(())
}

fn manage(
    root: &Path,
    engine: Engine,
    target_version: Option<&str>,
    prepare: impl FnOnce(&Path, Option<&Path>, &Package) -> Result<(), String>,
) -> Result<(), String> {
    let base = root.join(engine.name());
    fs::create_dir_all(root).map_err(io)?;
    if !real_dir(root) {
        return Err("插件路径无效".into());
    }
    fs::create_dir_all(&base).map_err(io)?;
    if !real_dir(&base) {
        return Err("插件路径无效".into());
    }
    let current = active(&base);
    let target = if current == Some("a") { "b" } else { "a" };
    let dir = base.join(target);
    let Some(expected) = target_version else {
        clear_slot(&dir)?;
        remove_legacy(root, engine)?;
        if let Some(slot) = current {
            clear_slot(&base.join(slot))?;
            fs::remove_file(base.join("active")).map_err(io)?;
        }
        return Ok(());
    };
    // Never accept a package or an unconfirmed newer release from the webview.
    let candidate = match engine {
        Engine::Qwen => Package::Qwen(Box::new(release::latest(root))),
        Engine::Whisper => Package::Whisper,
        Engine::Hymt => Package::Hymt,
    };
    let installed_version = current
        .and_then(|slot| fs::read_to_string(base.join(slot).join(OWNER)).ok())
        .and_then(|v| release::version(&v));
    if candidate.version() != expected || installed_version > release::version(expected) {
        return Err("可用插件版本已变化，请重新检查更新".into());
    }
    clear_slot(&dir)?;
    fs::create_dir(&dir).map_err(io)?;
    fs::write(dir.join(OWNER), candidate.version()).map_err(io)?;
    let activate = || {
        prepare(&dir, installed(root, engine).as_deref(), &candidate)?;
        if !complete(&dir, engine) {
            return Err("字幕插件文件不完整".into());
        }
        let mut pointer = tempfile::NamedTempFile::new_in(&base).map_err(io)?;
        pointer.write_all(target.as_bytes()).map_err(io)?;
        pointer
            .persist(base.join("active"))
            .map_err(|e| io(e.error))?;
        Ok(())
    };
    if let Err(err) = activate() {
        clear_slot(&dir)?;
        return Err(err);
    }
    if let Some(slot) = current {
        clear_slot(&base.join(slot))?
    }
    remove_legacy(root, engine)
}

/// Stage numbers count operations, not elapsed time. Only model files have a
/// known total. Hugging Face writes partial blobs under .cache before renaming.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Progress {
    stage: &'static str,
    step: u8,
    steps: u8,
    bytes: u64,
    total: u64,
}

fn model_bytes(dir: &Path, weight: &str) -> u64 {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            let kind = entry.file_type().ok();
            if kind.is_some_and(|t| t.is_dir()) {
                model_bytes(&entry.path(), weight)
            } else if kind.is_some_and(|t| t.is_file())
                && (entry.file_name() == weight
                    || entry
                        .path()
                        .extension()
                        .is_some_and(|ext| ext == "incomplete"))
            {
                entry.metadata().map_or(0, |m| m.len())
            } else {
                0
            }
        })
        .sum()
}

fn measure(dir: &Path, engine: Engine, progress: &mut Progress) {
    progress.bytes = 0;
    progress.total = 0;
    for (name, weight, size) in engine.models() {
        progress.bytes += model_bytes(&dir.join(name), weight).min(*size);
        progress.total += size;
    }
}

fn install(
    dir: &Path,
    previous: Option<&Path>,
    engine: Engine,
    release: &Package,
    cancel: &AtomicBool,
    notify: impl Fn(Progress),
) -> Result<(), String> {
    let network = Network::resolve();
    let scratch = tempfile::tempdir_in(dir).map_err(io)?;
    let tmp = scratch.path();
    let check = || {
        if cancel.load(Ordering::Relaxed) {
            Err("已取消安装".to_string())
        } else {
            Ok(())
        }
    };
    let run =
        |cmd: &mut Command, step: u8, stage: &'static str, download: bool| -> Result<(), String> {
            check()?;
            let mut progress = Progress {
                stage,
                step,
                steps: if matches!(engine, Engine::Whisper) {
                    5
                } else {
                    6
                },
                bytes: 0,
                total: 0,
            };
            if download {
                measure(dir, engine, &mut progress);
            }
            notify(progress);
            network.apply(cmd);
            cmd.current_dir(dir)
                .env("UV_PYTHON_INSTALL_DIR", dir.join("python"))
                .env("UV_PYTHON_BIN_DIR", tmp)
                .env("UV_NO_CONFIG", "1")
                .env("UV_NO_CACHE", "1")
                .env("HF_HOME", tmp)
                .env("TMPDIR", tmp)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(if cfg!(test) {
                    Stdio::inherit()
                } else {
                    Stdio::null()
                });
            let mut child = cmd.spawn().map_err(|e| format!("{stage}失败（{e}）"))?;
            let mut tick = Instant::now();
            loop {
                if let Err(err) = check() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(err);
                }
                if let Some(status) = child.try_wait().map_err(io)? {
                    return if status.success() {
                        Ok(())
                    } else {
                        Err(format!("{stage}失败，请检查网络和磁盘空间后重试"))
                    };
                }
                if download && tick.elapsed() >= Duration::from_millis(500) {
                    measure(dir, engine, &mut progress);
                    notify(progress);
                    tick = Instant::now();
                }
                std::thread::sleep(Duration::from_millis(120));
            }
        };
    let Package::Qwen(release) = release else {
        if matches!(release, Package::Hymt) {
            hymt::install(dir, tmp, run)?;
        } else {
            whisper::install(dir, tmp, run)?;
        }
        return check();
    };
    let wheel = tmp.join("uv.whl");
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
                "180",
                "-o",
            ])
            .arg(&wheel)
            .arg(UV),
        1,
        "下载安装工具",
        false,
    )?;
    if crate::fs::content_version(&fs::read(&wheel).map_err(io)?) != UV_HASH {
        return Err("安装工具校验失败，已停止安装".into());
    }
    run(
        Command::new("/usr/bin/unzip")
            .arg("-j")
            .arg(wheel)
            .arg("*/scripts/uv")
            .arg("-d")
            .arg(tmp),
        2,
        "准备安装工具",
        false,
    )?;
    let uv = tmp.join("uv");
    run(
        Command::new(&uv).args([
            "venv",
            "--no-project",
            "--managed-python",
            "--python",
            "3.12",
            "env",
        ]),
        3,
        "准备独立 Python 环境",
        false,
    )?;
    let python = dir.join("env/bin/python");
    run(
        Command::new(uv)
            .args(["pip", "install", "--only-binary", ":all:", "--python"])
            .arg(&python)
            .args([
                &format!("mlx-audio=={}", release.mlx_audio),
                "soundfile",
                "socksio",
                "huggingface-hub",
            ]),
        4,
        "安装识别引擎",
        false,
    )?;
    fs::write(dir.join("recognize.py"), &release.worker).map_err(io)?;
    let import = "from mlx_audio.stt import load";
    run(
        Command::new(&python).args([
            "-I",
            "-c",
            &format!("import soundfile, numpy, runpy; {import}; runpy.run_path('recognize.py')"),
        ]),
        5,
        "验证运行环境",
        false,
    )?;
    let mut models = Command::new(python);
    models
        .args(["-I", "-c", MODELS])
        .arg(serde_json::to_string(&release.models).map_err(|e| e.to_string())?);
    if let Some(old) = previous {
        models.arg(old);
    }
    run(&mut models, 6, "下载并校验模型", true)?;
    if mlx_version(dir).as_ref() != Some(&release.mlx_audio)
        || release
            .models
            .iter()
            .any(|(name, revision, _)| model_revision(dir, name).as_ref() != Some(revision))
    {
        return Err("模型或识别引擎版本校验失败，已保留原版本".into());
    }
    check()
}

#[tauri::command]
pub async fn manage_subtitle_plugin(
    app: AppHandle,
    engine: Engine,
    remove: bool,
    target_version: Option<String>,
    id: String,
    updates: tauri::ipc::Channel<Progress>,
) -> Result<(), String> {
    if !matches!(engine, Engine::Hymt) {
        require_subtitles()?;
    }
    if !SUPPORTED {
        return Err("本地识别暂仅支持 Apple Silicon".into());
    }
    let root = root(&app)?;
    let jobs = app.state::<MediaJobs>();
    let cancel = begin(&jobs, &id)?;
    let result = tokio::task::spawn_blocking(move || {
        let target = if remove {
            None
        } else {
            Some(target_version.as_deref().ok_or("缺少插件版本")?)
        };
        manage(&root, engine, target, |dir, old, release| {
            install(dir, old, engine, release, &cancel, |msg| {
                let _ = updates.send(msg);
            })
        })
    })
    .await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    result.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_search_translation_is_listed_while_subtitles_are_unavailable() {
        let temp = tempfile::tempdir().unwrap();
        let plugins = serde_json::to_value(catalog(temp.path())).unwrap();
        assert!(plugins["hymt"].is_object());
        assert!(plugins["qwen"].is_null() && plugins["whisper"].is_null());
        assert!(require_subtitles().is_err());
    }

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    #[ignore = "uses read-only local Qwen weights to test an isolated legacy update"]
    fn live_qwen_update() {
        let source = PathBuf::from(std::env::var_os("ONEBOX_TEST_QWEN").unwrap());
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let engine = Engine::Qwen;
        assert!(complete(&source, engine));
        fixture(root, engine);
        for (name, file, _) in engine.models() {
            fs::remove_file(root.join(name).join(file)).unwrap();
            fs::copy(source.join(name).join(file), root.join(name).join(file)).unwrap();
        }
        if let Some(feed) = std::env::var_os("ONEBOX_TEST_RELEASE") {
            release::accept(root, &fs::read(feed).unwrap()).unwrap();
            assert_ne!(info(root, engine).latest, release::builtin().version);
        }
        let target = info(root, engine).latest;
        manage(root, engine, Some(&target), |dir, old, release| {
            install(dir, old, engine, release, &AtomicBool::new(false), |s| {
                println!("{s:?}")
            })
        })
        .unwrap();
        let installed = installed(root, engine).unwrap();
        let current = info(root, engine);
        assert_eq!(current.version, Some(target));
        assert_eq!(current.revision, Some(current.latest_revision));
        assert_eq!(current.mlx_audio, Some(current.latest_mlx_audio));
        assert_ne!(installed, root);
        assert!(!root.join("env").exists());
        if let Some(wav) = std::env::var_os("ONEBOX_TEST_WAV") {
            let output = root.join("transcript.json");
            assert!(Command::new(installed.join("env/bin/python"))
                .current_dir(&installed)
                .args(["-I", "recognize.py", "qwen"])
                .arg(wav)
                .arg(&output)
                .status()
                .unwrap()
                .success());
            assert!(output.metadata().unwrap().len() > 100);
        }
        manage(root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(complete(&source, engine));
    }

    fn fixture(dir: &Path, engine: Engine) {
        fs::create_dir_all(dir.join("env/bin")).unwrap();
        assert!(matches!(engine, Engine::Qwen));
        fs::create_dir_all(
            dir.join("env/lib/python3.12/site-packages")
                .join("mlx_audio"),
        )
        .unwrap();
        fs::write(dir.join("env/bin/python"), "").unwrap();
        fs::write(dir.join("env/pyvenv.cfg"), "").unwrap();
        fs::write(dir.join("recognize.py"), WORKER).unwrap();
        for (name, file, len) in engine.models() {
            let folder = dir.join(name);
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("config.json"), "{}").unwrap();
            fs::File::create(folder.join(file))
                .unwrap()
                .set_len(*len)
                .unwrap();
        }
    }

    #[test]
    fn progress_counts_partial_and_reused_weights_without_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let models = Engine::Qwen.models();
        let mut progress = Progress {
            stage: "test",
            step: 6,
            steps: 6,
            bytes: 0,
            total: 0,
        };
        let first = root.join(models[0].0);
        let partial = first.join(".cache/huggingface/download");
        fs::create_dir_all(&partial).unwrap();
        fs::write(partial.join("hash.incomplete"), [0; 80]).unwrap();
        fs::write(first.join("config.json"), [0; 32]).unwrap();
        measure(root, Engine::Qwen, &mut progress);
        assert_eq!(progress.bytes, 80);
        assert_eq!(progress.total, models[0].2 + models[1].2);
        fs::rename(partial.join("hash.incomplete"), first.join(models[0].1)).unwrap();
        let second = root.join(models[1].0);
        fs::create_dir(&second).unwrap();
        fs::write(second.join(models[1].1), [0; 100]).unwrap();
        measure(root, Engine::Qwen, &mut progress);
        assert_eq!(progress.bytes, 180);
    }

    #[test]
    fn failed_and_cancelled_updates_keep_the_working_slot() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let engine = Engine::Qwen;
        let target = release::builtin().version;
        let prepare = |dir: &Path, _: Option<&Path>, _: &Package| {
            fixture(dir, engine);
            Ok(())
        };
        manage(root, engine, Some(&target), prepare).unwrap();
        let before = installed(root, engine).unwrap();
        assert!(manage(root, engine, Some("0.0.1"), |_, _, _| unreachable!()).is_err());
        fs::write(before.join(OWNER), "999999999.0.0").unwrap();
        assert!(!info(root, engine).can_install);
        assert!(manage(root, engine, Some(&target), |_, _, _| unreachable!()).is_err());
        fs::write(before.join(OWNER), &target).unwrap();
        assert!(manage(root, engine, Some(&target), |_, old, _| {
            assert_eq!(old, Some(before.as_path()));
            Err("已取消安装".into())
        })
        .is_err());
        assert!(manage(root, engine, Some(&target), |_, _, _| Ok(())).is_err());
        assert_eq!(installed(root, engine).unwrap(), before);
        manage(root, engine, Some(&target), prepare).unwrap();
        assert_ne!(installed(root, engine).unwrap(), before);
        assert!(!before.exists());
        manage(root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(info(root, engine).version.is_none());
    }

    #[test]
    fn legacy_removal_keeps_other_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fixture(root, Engine::Qwen);
        fs::write(root.join("keep.vtt"), "WEBVTT").unwrap();
        assert_eq!(info(root, Engine::Qwen).version.as_deref(), Some("legacy"));
        manage(root, Engine::Qwen, None, |_, _, _| unreachable!()).unwrap();
        assert!(!info(root, Engine::Qwen).ready);
        assert!(!root.join("env").exists());
        assert!(root.join("keep.vtt").exists());
    }

    #[test]
    fn rejects_unknown_slot_and_conflicting_jobs() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("qwen/a");
        fs::create_dir_all(&path).unwrap();
        assert!(manage(tmp.path(), Engine::Qwen, None, |_, _, _| unreachable!()).is_err());
        assert!(path.is_dir());
        let jobs = MediaJobs::default();
        begin(&jobs, "subtitle:recognize").unwrap();
        assert!(begin(&jobs, "subtitle:plugin:update").is_err());
    }

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    #[ignore = "downloads the Qwen plugin and a private Python runtime"]
    fn live_install() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("插件 test");
        let engine = Engine::Qwen;
        manage(
            &root,
            engine,
            Some(&release::builtin().version),
            |dir, old, release| {
                install(dir, old, engine, release, &AtomicBool::new(false), |s| {
                    println!("{s:?}")
                })
            },
        )
        .unwrap();
        assert!(info(&root, engine).ready);
        manage(&root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(installed(&root, engine).is_none());
    }
}
