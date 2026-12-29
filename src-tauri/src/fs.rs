use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
};
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

/// Error text the frontend matches to tell an external edit from a failed write.
pub(crate) const CHANGED_ON_DISK: &str = "changed on disk";

/// Identifies a document's bytes so the editor can tell its own writes from external edits.
pub(crate) fn content_version(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Whether `path` is absolute and free of `.` / `..` components. The fs scope only
/// normalizes paths that already exist, so `<root>/../elsewhere/new.md` would
/// otherwise match `<root>/**`.
fn plain_absolute(path: &Path) -> bool {
    path.is_absolute()
        && path
            .components()
            .all(|part| !matches!(part, Component::ParentDir | Component::CurDir))
}

pub(crate) fn selected_path(app: &AppHandle, path: String) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    if plain_absolute(&path) && app.fs_scope().is_allowed(&path) {
        Ok(path)
    } else {
        Err("file was not selected in a dialog".into())
    }
}

#[tauri::command]
pub async fn read_text(app: AppHandle, path: String) -> Result<String, String> {
    read_file(selected_path(&app, path)?)
        .await
        .map_err(|err| format!("read failed: {err}"))
}

#[tauri::command]
pub async fn write_text(app: AppHandle, path: String, content: String) -> Result<(), String> {
    let path = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || write_file(&path, &content))
        .await
        .map_err(|err| format!("write task failed: {err}"))?
        .map_err(|err| format!("write failed: {err}"))
}

/// Saves a document only if the file still holds the version the editor last read or wrote.
/// Returns the version of the written content.
#[tauri::command]
pub async fn write_document(
    app: AppHandle,
    path: String,
    content: String,
    expected: Option<String>,
) -> Result<String, String> {
    let path = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || write_checked(&path, &content, expected.as_deref()))
        .await
        .map_err(|err| format!("write task failed: {err}"))?
}

/// The version of the file on disk, or `None` if it no longer exists.
#[tauri::command]
pub async fn document_version(app: AppHandle, path: String) -> Result<Option<String>, String> {
    let path = selected_path(&app, path)?;
    match tokio::fs::read(&path).await {
        Ok(bytes) => Ok(Some(content_version(&bytes))),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("read failed: {err}")),
    }
}

fn write_checked(path: &Path, content: &str, expected: Option<&str>) -> Result<String, String> {
    if let Some(expected) = expected {
        match fs::read(path) {
            Ok(bytes) if content_version(&bytes) != expected => return Err(CHANGED_ON_DISK.into()),
            Ok(_) => {}
            // A file removed outside the editor is recreated with the editor's content.
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("read failed: {err}")),
        }
    }
    let bytes = crate::vault::encode(path, content).map_err(|err| format!("write failed: {err}"))?;
    write_bytes(path, &bytes).map_err(|err| format!("write failed: {err}"))?;
    Ok(content_version(&bytes))
}

pub(crate) async fn read_file(path: PathBuf) -> io::Result<String> {
    if !tokio::fs::metadata(&path).await?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a file",
        ));
    }
    tokio::fs::read_to_string(path).await
}

pub(crate) fn write_file(path: &Path, content: &str) -> io::Result<()> {
    write_bytes(path, content.as_bytes())
}

pub(crate) fn write_bytes(path: &Path, content: &[u8]) -> io::Result<()> {
    stage_bytes(path, content, None)
}

/// Recheck immediately before replacement, even if a synced file disappeared during staging.
pub(crate) fn write_existing(path: &Path, content: &[u8], expected: &str) -> io::Result<()> {
    stage_bytes(path, content, Some(expected))
}

fn stage_bytes(path: &Path, content: &[u8], expected: Option<&str>) -> io::Result<()> {
    let (target, permissions) = match fs::symlink_metadata(path) {
        Ok(_) => {
            let target = path.canonicalize()?;
            let metadata = target.metadata()?;
            if !metadata.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "expected a file",
                ));
            }
            OpenOptions::new().write(true).open(&target)?;
            (target, Some(metadata.permissions()))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => (path.to_owned(), None),
        Err(err) => return Err(err),
    };
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing parent directory"))?;
    // Stage the entire write beside the destination so a failure leaves the old file intact.
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(content)?;
    if let Some(permissions) = permissions {
        staged.as_file().set_permissions(permissions)?;
    }
    staged.as_file().sync_all()?;
    if let Some(expected) = expected {
        if target != path || content_version(&fs::read(&target)?) != expected {
            return Err(io::Error::other(CHANGED_ON_DISK));
        }
    }
    staged.persist(target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_relative_and_dot_segments_before_the_scope_check() {
        assert!(plain_absolute(Path::new("/ws/notes/a.md")));
        assert!(!plain_absolute(Path::new("/ws/../etc/new.md")));
        // `Path::components` already drops an interior `.`, which is harmless.
        assert!(plain_absolute(Path::new("/ws/./a.md")));
        assert!(!plain_absolute(Path::new("notes/a.md")));
    }

    #[tokio::test]
    async fn round_trips_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.md");
        write_file(&path, "# 标题\n").unwrap();
        assert_eq!(read_file(path.clone()).await.unwrap(), "# 标题\n");
        write_file(&path, "新的正文").unwrap();
        assert_eq!(read_file(path).await.unwrap(), "新的正文");
    }

    #[test]
    fn checked_write_refuses_to_overwrite_an_external_edit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.md");
        let first = write_checked(&path, "第一版", None).unwrap();
        assert_eq!(first, content_version("第一版".as_bytes()));

        let second = write_checked(&path, "第二版", Some(&first)).unwrap();
        fs::write(&path, "外部修改").unwrap();
        assert_eq!(write_checked(&path, "第三版", Some(&second)), Err(CHANGED_ON_DISK.into()));
        assert_eq!(fs::read_to_string(&path).unwrap(), "外部修改");

        let external = content_version("外部修改".as_bytes());
        write_checked(&path, "第三版", Some(&external)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "第三版");
    }

    #[test]
    fn checked_write_recreates_a_removed_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.md");
        let version = write_checked(&path, "正文", None).unwrap();
        fs::remove_file(&path).unwrap();
        write_checked(&path, "正文", Some(&version)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "正文");
    }

    #[tokio::test]
    async fn missing_file_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing.md");
        assert!(read_file(path).await.is_err());
    }
}
