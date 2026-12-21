//! Optional translation-only plugin. Nothing is loaded until Translate is clicked.
use super::{begin, installed, io, real_dir, root, AppHandle, Engine, Manager, MediaJobs};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

pub(super) const VERSION: &str = "1.5.0";
pub(super) const REVISION: &str = "265b2e615a7dc9b06c435dc878829ad99a512ba2";
pub(super) const MODEL: &str = "HY-MT1.5-1.8B-Q6_K.gguf";
pub(super) const SIZE: u64 = 1474785216;
const MODEL_HASH: &str = "c3819200ab9a79cb29b9a05ce8920e2eb01ae7ce520094fc5b57356494f3c641";
const CLI_URL: &str = "https://github.com/ggml-org/llama.cpp/releases/download/b13548/llama-b13548-bin-macos-arm64.tar.gz";
const PACKAGE_HASH: &str = "f636cd17f194e4965781d7f43c45feff663b0bb81afa3563735dfd15deaa6840";
const FILES: &[(&str, &str)] = &[
    (
        "llama-completion",
        "929f0038292c156ef823e9d8df2e5d43e46d018b819cb0ae4c0bfe411e5f201c",
    ),
    (
        "libllama-completion-impl.dylib",
        "c7dd7ab9f94a53a735afc528c8f37d156d80a233f51673b2bbea273463cc0973",
    ),
    (
        "libggml-base.1.dylib",
        "53fabc235db54f5c3a8c6d578338e4a1633c3140101f197d6085174cb227baf2",
    ),
    (
        "libggml-blas.1.dylib",
        "9efcc513016dfb65996c12e273a3b1b601b1de63d9bfe42f882c24a605efbeca",
    ),
    (
        "libggml-cpu.1.dylib",
        "aba4ffd66c8e370d6560f9ecc7848d511457028f873ac734dad5e5176b3f9021",
    ),
    (
        "libggml-metal.1.dylib",
        "09bf8b0185af860fa60f20659f947da39e51681e33cbcbb32712f6b14024b628",
    ),
    (
        "libggml-rpc.1.dylib",
        "36e2ea47816ee35d75dd6c0b0833f9cfac814a4570c9876ff4bef3140a744a0e",
    ),
    (
        "libggml.1.dylib",
        "ebac3289a44b9b2cb882515a84145490b7b6457c1a668bdaaae4a5d7621faf3a",
    ),
    (
        "libllama-common.1.dylib",
        "4ec94548940cf2078408cc3cd5138923b3a53012a60b9552a313641f87410ce0",
    ),
    (
        "libllama.1.dylib",
        "24e70da74c58ada96b2aaee29148d0885b928acea5d89d5eec1564039a7b08ba",
    ),
];

pub(super) fn complete(dir: &Path) -> bool {
    real_dir(dir)
        && dir
            .join(MODEL)
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == SIZE)
        && FILES
            .iter()
            .all(|(name, _)| dir.join(name).symlink_metadata().is_ok_and(|m| m.is_file()))
}

fn verify(path: &Path, hash: &str) -> Result<(), String> {
    if crate::attachments::copy_with_hash(fs::File::open(path).map_err(io)?, std::io::sink())?
        != hash
    {
        return Err("翻译插件校验失败，请修复插件".into());
    }
    Ok(())
}

fn command(dir: &Path) -> Result<Command, String> {
    for (name, hash) in FILES {
        verify(&dir.join(name), hash)?;
    }
    let mut cmd = Command::new(dir.join("llama-completion"));
    cmd.env_clear().env("PATH", "/usr/bin:/bin");
    Ok(cmd)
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
    let archive = tmp.join("llama.tgz");
    download(CLI_URL, &archive, 20_000_000, 1, "下载翻译引擎", false)?;
    verify(&archive, PACKAGE_HASH)?;
    run(
        Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(tmp),
        2,
        "解压引擎",
        false,
    )?;
    let src = tmp.join("llama-b13548");
    for name in FILES.iter().map(|(name, _)| *name).chain(["LICENSE"]) {
        fs::copy(src.join(name), dir.join(name)).map_err(io)?;
    }
    run(command(dir)?.arg("--help"), 3, "验证翻译引擎", false)?;
    let base = format!("https://huggingface.co/tencent/HY-MT1.5-1.8B-GGUF/resolve/{REVISION}");
    download(
        &format!("{base}/License.txt"),
        &dir.join("License.txt"),
        100_000,
        4,
        "下载模型许可",
        false,
    )?;
    let model = dir.join(MODEL);
    download(
        &format!("{base}/{MODEL}"),
        &model,
        SIZE,
        5,
        "下载 HY-MT 模型",
        true,
    )?;
    verify(&model, MODEL_HASH)?;
    run(
        command(dir)?.args([
            "-m",
            MODEL,
            "--no-warmup",
            "--no-conversation",
            "-c",
            "512",
            "-n",
            "1",
            "-p",
            "Hello",
        ]),
        6,
        "验证翻译模型",
        false,
    )
}

fn translate(dir: &Path, text: &str, cancel: &AtomicBool) -> Result<String, String> {
    if text.is_empty() || text.len() > 4800 {
        return Err("翻译文本长度无效".into());
    }
    // Private temporary files keep input out of the process list. No listener or background server.
    let scratch = tempfile::tempdir().map_err(io)?;
    let prompt = scratch.path().join("prompt");
    let output = scratch.path().join("output");
    let text = text.replace("<｜hy_", "<|hy_");
    fs::write(&prompt, format!("<｜hy_User｜>将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n{text}<｜hy_Assistant｜>")).map_err(io)?;
    let mut child = command(dir)?
        .current_dir(scratch.path())
        .arg("-m")
        .arg(dir.join(MODEL))
        .args([
            "--no-escape",
            "--no-display-prompt",
            "--no-conversation",
            "--no-warmup",
            "--simple-io",
            "-c",
            "8192",
            "-n",
            "3072",
            "--temp",
            "0.2",
            "--seed",
            "42",
            "--top-k",
            "20",
            "--top-p",
            "0.6",
            "--repeat-penalty",
            "1.05",
            "-f",
        ])
        .arg(prompt)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(fs::File::create(&output).map_err(io)?)
        .spawn()
        .map_err(io)?;
    let start = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) || start.elapsed() > Duration::from_secs(150) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("本地翻译中断".into());
        }
        if let Some(status) = child.try_wait().map_err(io)? {
            if !status.success() {
                return Err("本地翻译中断".into());
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    let result = fs::read_to_string(output).map_err(io)?;
    let translated = result
        .trim()
        .strip_suffix("[end of text]")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("本地翻译中断")?;
    Ok(translated.to_owned())
}

#[tauri::command]
pub async fn translate_local(app: AppHandle, id: String, text: String) -> Result<String, String> {
    let dir = installed(&root(&app)?, Engine::Hymt).ok_or("请先安装本地翻译插件")?;
    let jobs = app.state::<MediaJobs>();
    let cancel = begin(&jobs, &id)?;
    let result = tokio::task::spawn_blocking(move || translate(&dir, &text, &cancel)).await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    result.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subtitle_plugins::{install, manage};

    #[test]
    #[ignore = "downloads HY-MT and runs an offline translation on Apple silicon"]
    fn live_install_hymt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let engine = Engine::Hymt;
        let cancel = AtomicBool::new(false);
        manage(root, engine, Some(VERSION), |dir, old, package| {
            install(dir, old, engine, package, &cancel, |_| {})
        }).unwrap();
        let dir = installed(root, engine).unwrap();
        let output = translate(&dir, "The meeting starts at 9 AM.", &cancel).unwrap();
        assert!(output.contains("会议") && !output.contains("[end of text]"), "{output}");
        manage(root, engine, None, |_, _, _| unreachable!()).unwrap();
        assert!(installed(root, engine).is_none());
    }
}
