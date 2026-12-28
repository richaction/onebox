use super::{active_roots, selected_path, workspace_preference, FILE_OPERATION};
use std::{fs, io::Write, path::{Path, PathBuf}};
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

fn valid_date(date: &str) -> bool {
    date.len() == 10 && date.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() })
}

fn stem(date: &str, keyword: &str) -> Result<String, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() || !valid_date(date) {
        return Err("无效的搜索日期或关键词".into());
    }
    let mut stem: String = keyword.chars().take(48).map(|ch| {
        if ch.is_control() || r#"/\:*?"<>|"#.contains(ch) { '_' } else { ch }
    }).collect();
    // Don't merge two unrelated queries when replacing filename characters or clipping.
    if stem != keyword {
        stem.push('-');
        stem.push_str(&crate::fs::content_version(keyword.as_bytes())[..8]);
    }
    Ok(stem)
}

fn inbox(root: &Path, name: &str) -> Result<PathBuf, String> {
    if root.file_name().is_some_and(|part| part.eq_ignore_ascii_case("Inbox")) {
        // Older versions nested a second Inbox. Keep an existing daily note
        // and its relative attachments together, but never create that subfolder.
        let legacy = root.join("Inbox");
        if root.join(name).symlink_metadata().is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            && legacy.symlink_metadata().is_ok_and(|meta| meta.is_dir())
            && legacy.join(name).symlink_metadata().is_ok_and(|meta| meta.is_file())
        {
            return Ok(legacy);
        }
        return Ok(root.to_path_buf());
    }
    let folder = root.join("Inbox");
    match fs::create_dir(&folder) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.to_string()),
    }
    if !folder.symlink_metadata().map_err(|e| e.to_string())?.is_dir() {
        return Err("Inbox 不是普通文件夹".into());
    }
    Ok(folder)
}

/// Everything put into the Inbox lies in the folder of its day: `Inbox/2026-12-27/name.md`, with its pictures in `assets` beside it.
fn day(inbox: &Path, date: &str) -> Result<PathBuf, String> {
    let folder = inbox.join(date);
    match fs::create_dir(&folder) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.to_string()),
    }
    if !folder.symlink_metadata().map_err(|e| e.to_string())?.is_dir() {
        return Err("日期文件夹不是普通文件夹".into());
    }
    Ok(folder)
}

/// A new note in the folder of the day. An existing one is never touched: the new one gets a number.
fn create(root: &Path, date: &str, name: &str, content: &str) -> Result<PathBuf, String> {
    let name = name.trim();
    if !valid_date(date) || name.is_empty() || name.starts_with('.') || name.chars().count() > 120
        || name.chars().any(|ch| ch.is_control() || "\\/:*?\"<>|".contains(ch)) {
        return Err("请输入有效的名称".into());
    }
    let folder = day(&inbox(root, "")?, date)?;
    for copy in 1..100 {
        let path = folder.join(if copy == 1 { format!("{name}.md") } else { format!("{name} {copy}.md") });
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("同名笔记太多".into())
}

/// Whether this is a note of the Inbox in which nothing was written.
fn is_empty_note(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "md")
        && path.parent().and_then(Path::file_name).and_then(|name| name.to_str()).is_some_and(valid_date)
        && path.symlink_metadata().is_ok_and(|meta| meta.is_file() && meta.len() < 256)
        && fs::read_to_string(path).is_ok_and(|text| text.trim().is_empty())
}

fn append(root: &Path, date: &str, keyword: &str, content: &str) -> Result<PathBuf, String> {
    let stem = stem(date, keyword)?;
    // Notes begun before the days had folders go on where they are.
    let before = format!("{date}_{stem}.md");
    let folder = inbox(root, &before)?;
    let path = if folder.join(&before).symlink_metadata().is_ok() { folder.join(before) } else { day(&folder, date)?.join(format!("{stem}.md")) };
    if let Ok(info) = path.symlink_metadata() {
        if !info.is_file() { return Err("目标不是普通文件".into()) }
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    let mut file = options.open(&path).map_err(|e| e.to_string())?;
    // An empty append prepares the destination before importing relative attachments.
    if content.is_empty() { return Ok(path); }
    let separator = if file.metadata().map_err(|e| e.to_string())?.len() == 0 { "" } else { "\n\n" };
    file.write_all(format!("{separator}{}\n", content.trim_end()).as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command]
pub(crate) async fn create_inbox_note(app: AppHandle, root: String, date: String, name: String, content: String) -> Result<PathBuf, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let root = selected_path(&app, root)?;
        if !active_roots(&settings)?.contains(&root) || root.canonicalize().ok().as_ref() != Some(&root) {
            return Err("工作区已变更".into());
        }
        let path = create(&root, &date, &name, &content)?;
        app.fs_scope().allow_file(&path).map_err(|e| e.to_string())?;
        Ok(path)
    }).await.map_err(|e| e.to_string())?
}

/// Moves a note without any text to the Trash, and the folder of its day with it when that is empty now.
#[tauri::command]
pub(crate) async fn discard_empty_note(app: AppHandle, root: String, path: String) -> Result<bool, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let root = selected_path(&app, root)?;
        let path = selected_path(&app, path)?;
        if !active_roots(&settings)?.contains(&root) || !path.starts_with(&root) {
            return Err("工作区已变更".into());
        }
        if !is_empty_note(&path) {
            return Ok(false);
        }
        trash::delete(&path).map_err(|e| e.to_string())?;
        // Only succeeds for an empty folder.
        let _ = path.parent().map(fs::remove_dir);
        Ok(true)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn append_source_note(
    app: AppHandle, root: Option<String>, date: String, keyword: String, content: String,
) -> Result<PathBuf, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let folder = if let Some(root) = root {
            let path = selected_path(&app, root)?;
            if !active_roots(&settings)?.contains(&path) || path.canonicalize().ok().as_ref() != Some(&path) {
                return Err("工作区已变更".into());
            }
            path
        } else {
            let dir = app.path().document_dir().map_err(|e| e.to_string())?.join("Onebox");
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            if !dir.symlink_metadata().map_err(|e| e.to_string())?.is_dir() {
                return Err("无效的文稿目录".into());
            }
            dir
        };
        let path = append(&folder, &date, &keyword, &content)?;
        if content.is_empty() {
            app.fs_scope().allow_file(&path).map_err(|e| e.to_string())?;
        }
        Ok(path)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_in_place_and_keeps_topics_and_days_separate() {
        let dir = tempfile::tempdir().unwrap();
        let write = |date, topic, text| append(dir.path(), date, topic, text).unwrap();
        let prepared = write("2026-12-20", " Rattle ", "");
        assert_eq!(fs::metadata(&prepared).unwrap().len(), 0);
        let first = write("2026-12-20", " Rattle ", "X post");
        assert_eq!(write("2026-12-20", "Rattle", ""), first);
        assert_eq!(first, dir.path().join("Inbox/2026-12-20/Rattle.md"));
        assert_eq!(first, write("2026-12-20", "Rattle", "知乎"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "X post\n\n\n知乎\n");
        assert_ne!(first, write("2026-12-21", "Rattle", "new day"));
        assert_ne!(first, write("2026-12-20", "notes", "another topic"));
        assert_ne!(stem("2026-12-20", "a/b"), stem("2026-12-20", "a:b"));
        assert_eq!(write("2026-12-20", "../文件", "ok").parent(), Some(dir.path().join("Inbox/2026-12-20").as_path()));
        assert!(stem("../../x.md", "topic").is_err());
    }

    #[test]
    fn inbox_root_is_the_destination_and_existing_notes_are_reused() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Inbox");
        fs::create_dir(&root).unwrap();
        let write = |topic| append(&root, "2026-12-21", topic, "clip").unwrap();
        assert_eq!(write("new"), root.join("2026-12-21/new.md"));
        assert!(!root.join("Inbox").exists());
        fs::create_dir(root.join("Inbox")).unwrap();
        let existing = root.join("Inbox/2026-12-21_old.md");
        fs::write(&existing, "original").unwrap();
        assert_eq!(write("old"), existing);
        assert!(fs::read_to_string(&existing).unwrap().starts_with("original"));
        assert_eq!(write("another"), root.join("2026-12-21/another.md"));
        let direct = root.join("2026-12-21_old.md");
        fs::write(&direct, "preferred").unwrap();
        assert_eq!(write("old"), direct);
    }

    #[test]
    fn creates_notes_of_the_day_and_never_replaces_one() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name| create(dir.path(), "2026-12-27", name, "text");
        assert_eq!(write("Dav1d 1.6").unwrap(), dir.path().join("Inbox/2026-12-27/Dav1d 1.6.md"));
        assert_eq!(write("Dav1d 1.6").unwrap(), dir.path().join("Inbox/2026-12-27/Dav1d 1.6 2.md"));
        for bad in ["", " ", "../x", "a/b", ".hidden", "a\nb"] { assert!(write(bad).is_err(), "{bad:?}") }
        assert!(create(dir.path(), "../2026-12", "x", "").is_err());
    }

    #[test]
    fn only_a_note_of_a_day_without_text_counts_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let empty = create(dir.path(), "2026-12-28", "14-32", "").unwrap();
        assert!(is_empty_note(&empty));
        fs::write(&empty, " \n\n").unwrap();
        assert!(is_empty_note(&empty));
        fs::write(&empty, "![](assets/a.png)").unwrap();
        assert!(!is_empty_note(&empty));
        let own = dir.path().join("plan.md");
        fs::write(&own, "").unwrap();
        assert!(!is_empty_note(&own) && !is_empty_note(&dir.path().join("Inbox/2026-12-28/gone.md")));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_follow_a_note_symlink() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(dir.path(), dir.path().join("Inbox")).unwrap();
        assert!(append(dir.path(), "2026-12-20", "topic", "bad").is_err());
        fs::remove_file(dir.path().join("Inbox")).unwrap();
        let root = dir.path().join("Inbox");
        fs::create_dir(&root).unwrap();
        let target = dir.path().join("other.md");
        fs::write(&target, "unrelated").unwrap();
        std::os::unix::fs::symlink(&target, root.join("2026-12-20_topic.md")).unwrap();
        assert!(append(&root, "2026-12-20", "topic", "bad").is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "unrelated");
    }
}
