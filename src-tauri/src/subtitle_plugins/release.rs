//! The feed carries only the small Python worker and its pinned engine version.
//! Schema 1 uses Onebox's fixed model architectures and Python ABI.
use super::{io, Network};
use serde::Deserialize;
use std::{fs, io::Write, path::Path, process::Command, sync::Mutex};

const BUILTIN: &[u8] = include_bytes!("../../../scripts/subtitles/qwen.json");
const PUBLIC_KEY: &[u8] = include_bytes!("../../../scripts/subtitles/release-public.pem");
const FEED: &str =
    "https://raw.githubusercontent.com/richaction/onebox/main/scripts/subtitles/qwen.json";
const CACHE: &str = "qwen-release.json";
const LIMIT: u64 = 65536;
const INVALID: &str = "插件更新清单无效或签名验证失败";
const OFFLINE: &str = "无法连接插件更新源，请稍后重试";

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: Vec<u8>,
}

#[derive(Deserialize, PartialEq)]
pub(super) struct Release {
    schema: u32,
    plugin: String,
    target: String,
    pub version: String,
    pub mlx_audio: String,
    pub notes: String,
    pub runtime_mb: u32,
    pub models: [(String, String, String); 2],
    pub worker: String,
}

// Stable plugin releases only. No prerelease, build metadata or pip specifiers.
pub(super) fn version(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = parts.next()?;
        *number = part.parse().ok()?;
        if part != number.to_string() || part.len() > 9 {
            return None;
        }
    }
    parts.next().is_none().then_some(numbers)
}

pub(super) fn hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse(data: &[u8], verify: bool) -> Result<Release, String> {
    if data.len() > LIMIT as usize {
        return Err(INVALID.into());
    }
    let envelope: Envelope = serde_json::from_slice(data).map_err(|_| INVALID)?;
    if verify {
        let tmp = tempfile::tempdir().map_err(io)?;
        let dir = tmp.path();
        fs::write(dir.join("public.pem"), PUBLIC_KEY).map_err(io)?;
        fs::write(dir.join("signature"), envelope.signature).map_err(io)?;
        fs::write(dir.join("payload"), &envelope.payload).map_err(io)?;
        let result = Command::new("/usr/bin/openssl")
            .current_dir(dir)
            .args([
                "dgst",
                "-sha256",
                "-verify",
                "public.pem",
                "-signature",
                "signature",
                "payload",
            ])
            .output()
            .map_err(|_| INVALID)?;
        if !result.status.success() {
            return Err(INVALID.into());
        }
    }
    let r: Release = serde_json::from_str(&envelope.payload).map_err(|_| INVALID)?;
    if r.schema != 1
        || r.plugin != "qwen"
        || r.target != "darwin-arm64"
        || version(&r.version).is_none()
        || version(&r.mlx_audio).is_none()
        || !(1..=10000).contains(&r.runtime_mb)
        || r.worker.is_empty()
        || r.models.iter().zip(super::Engine::Qwen.models()).any(
            |((id, revision, sha), (name, _, _))| id != name || !hex(revision, 40) || !hex(sha, 64),
        )
    {
        return Err(INVALID.into());
    }
    Ok(r)
}

pub(super) fn builtin() -> Release {
    parse(BUILTIN, false).expect("invalid built-in Qwen release")
}

pub(super) fn latest(root: &Path) -> Release {
    let base = builtin();
    let file = root.join(CACHE);
    if file
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= LIMIT)
    {
        if let Some(saved) = fs::read(file).ok().and_then(|data| parse(&data, true).ok()) {
            if version(&saved.version) > version(&base.version) {
                return saved;
            }
        }
    }
    base
}

pub(super) fn accept(root: &Path, data: &[u8]) -> Result<(), String> {
    let new = parse(data, true)?;
    let current = latest(root);
    if new == current {
        return Ok(());
    }
    if version(&new.version) <= version(&current.version) {
        return Err("更新源版本过旧或版本号冲突，已保留现有版本".into());
    }
    fs::create_dir_all(root).map_err(io)?;
    if !super::real_dir(root) {
        return Err("插件路径无效".into());
    }
    let mut file = tempfile::NamedTempFile::new_in(root).map_err(io)?;
    file.write_all(data).map_err(io)?;
    file.persist(root.join(CACHE)).map_err(|e| io(e.error))?;
    Ok(())
}

pub(super) fn check(root: &Path) -> Result<(), String> {
    static CHECK: Mutex<()> = Mutex::new(());
    let _guard = CHECK.try_lock().map_err(|_| "正在检查插件更新")?;
    let file = tempfile::NamedTempFile::new().map_err(io)?;
    let mut curl = Command::new("/usr/bin/curl");
    Network::resolve().apply(&mut curl);
    let result = curl
        .args([
            "-q",
            "-sS",
            "--proto",
            "=https",
            // A proxy can fail once and connect the next time.
            "--retry",
            "2",
            "--retry-all-errors",
            "--retry-delay",
            "1",
            "--connect-timeout",
            "8",
            "--max-time",
            "15",
            "--max-filesize",
            &LIMIT.to_string(),
            "-w",
            "%{http_code}",
            "-o",
        ])
        .arg(file.path())
        .arg(FEED)
        .output()
        .map_err(|_| OFFLINE)?;
    if result.stdout == b"404" {
        return Err("插件更新清单尚未发布或暂时不可用".into());
    }
    if !result.status.success()
        || result.stdout != b"200"
        || file.as_file().metadata().map_err(io)?.len() > LIMIT
    {
        return Err(OFFLINE.into());
    }
    accept(root, &fs::read(file.path()).map_err(io)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_versions_are_numeric_and_cannot_inject_package_options() {
        assert!(version("1.10.0") > version("1.9.99"));
        for text in ["1.0", "+1.2.3", "01.2.3", "1.2.3.4", "2.0.0b1", "1.0.0; x"] {
            assert_eq!(version(text), None);
        }
        assert_eq!(
            serde_json::to_value(builtin().models).unwrap(),
            serde_json::from_str::<serde_json::Value>(include_str!(
                "../../../scripts/subtitles/models.json"
            ))
            .unwrap()
        );
        assert_eq!(
            builtin().worker,
            include_str!("../../../scripts/subtitles/recognize.py")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn signed_release_rejects_tampering_without_replacing_cached_data() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        accept(root, BUILTIN).unwrap();
        let changed = std::str::from_utf8(BUILTIN)
            .unwrap()
            .replace("import json", "import sys");
        fs::write(root.join(CACHE), BUILTIN).unwrap();
        assert!(accept(root, changed.as_bytes()).is_err());
        assert_eq!(fs::read(root.join(CACHE)).unwrap(), BUILTIN);
        fs::write(root.join(CACHE), changed).unwrap();
        assert!(latest(root) == builtin());
    }
}
