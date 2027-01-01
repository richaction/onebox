//! Writes what a check for updates found to the beginning of a note, under a heading with its date.
use crate::fs::{content_version, selected_path, write_existing, CHANGED_ON_DISK};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{fs, path::Path};
use tauri::{Manager, Webview};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Request {
    Read,
    Update { expected: String, section: String },
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn prepend(text: &str, section: &str) -> String {
    // Preserve the BOM, front matter and original body byte-for-byte.
    let body = text.trim_start_matches('\u{feff}');
    let mut offset = text.len() - body.len();
    let mut lines = body.split_inclusive('\n');
    if let Some(marker @ ("---" | "+++")) = lines.next().map(str::trim_end) {
        let mut end = body.find('\n').map_or(body.len(), |i| i + 1);
        for line in lines {
            end += line.len();
            if line.trim_end() == marker || (marker == "---" && line.trim_end() == "...") {
                offset += end;
                break;
            }
        }
    }
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let (head, tail) = text.split_at(offset);
    let gap = if head.ends_with('\n') {
        nl.to_string()
    } else if head.trim_start_matches('\u{feff}').is_empty() {
        String::new()
    } else {
        nl.repeat(2)
    };
    let section = section.trim().replace('\n', nl);
    format!("{head}{gap}{section}{nl}{nl}---{nl}{nl}{tail}")
}

fn execute(path: &Path, request: Request) -> Result<Value> {
    let text = fs::read_to_string(path)?;
    let version = content_version(text.as_bytes());
    match request {
        Request::Read => {
            if fs::metadata(path)?.permissions().readonly() {
                return Err("Read-only".into());
            }
            Ok(json!({ "text": text, "version": version }))
        }
        Request::Update { expected, section } => {
            if !section.starts_with("## ") || section.len() > 128_000 || text.trim().is_empty() {
                return Err("Invalid update".into());
            }
            if expected != version {
                return Err(CHANGED_ON_DISK.into());
            }
            let next = prepend(&text, &section);
            write_existing(path, next.as_bytes(), &version)?;
            Ok(json!(content_version(next.as_bytes())))
        }
    }
}

/// Removes the earlier versions of a note that was encrypted. Onebox kept them until January 2027.
pub(crate) fn forget(dir: &Path, path: &Path) -> rusqlite::Result<()> {
    let file = dir.join("document-updates.sqlite3");
    if !file.is_file() { return Ok(()) }
    let db = Connection::open(file)?;
    db.execute("DELETE FROM snapshots WHERE path=?", [path.to_string_lossy()])?;
    db.execute_batch("VACUUM")
}

#[tauri::command]
pub async fn document_updates(
    webview: Webview,
    path: String,
    request: Request,
) -> std::result::Result<Value, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    let path = selected_path(webview.app_handle(), path)?;
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    let path = selected_path(webview.app_handle(), path.to_string_lossy().into_owned())?;
    if !matches!(
        path.extension()
            .and_then(|x| x.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("md" | "markdown")
    ) {
        return Err("Expected Markdown".into());
    }
    tokio::task::spawn_blocking(move || execute(&path, request).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_the_update_below_the_front_matter_and_leaves_the_rest_as_it_is() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().canonicalize().unwrap().join("sample.md");
        let original = "\u{feff}---\r\nkey: note\r\n---\r\n# Notes\r\n手写内容  \r\n";
        fs::write(&file, original).unwrap();
        let read = execute(&file, Request::Read).unwrap();
        let version = read["version"].as_str().unwrap().to_owned();
        let updated = execute(&file, Request::Update { expected: version, section: "## Updates\n\nNew".into() }).unwrap();
        let new = fs::read_to_string(&file).unwrap();
        assert_eq!(new, original.replace("# Notes", "\r\n## Updates\r\n\r\nNew\r\n\r\n---\r\n\r\n# Notes"));
        assert_eq!(updated, content_version(new.as_bytes()));
    }

    #[test]
    fn refuses_stale_updates_and_never_recreates_deleted_notes() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("doc.md");
        let run = || {
            execute(
                &file,
                Request::Update {
                    expected: content_version(b"old"),
                    section: "## Test".into(),
                },
            )
        };
        fs::write(&file, "synced").unwrap();
        assert_eq!(run().unwrap_err().to_string(), CHANGED_ON_DISK);
        assert_eq!(fs::read_to_string(&file).unwrap(), "synced");
        fs::remove_file(&file).unwrap();
        assert!(run().is_err());
        assert!(!file.exists());
    }
}
