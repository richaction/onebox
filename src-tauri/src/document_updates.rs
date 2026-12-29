//! Local, compressed pre-change copies. The backup must be durable before the Markdown file changes.
use crate::fs::{content_version, selected_path, write_existing, CHANGED_ON_DISK};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};
use tauri::{Manager, Webview};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Request {
    Read,
    History,
    Preview { id: i64 },
    Update { expected: String, section: String },
    Restore { expected: String, id: i64 },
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

fn snapshot(db: &Connection, key: &str, id: i64) -> Result<String> {
    let (data, version): (Vec<u8>, String) = db.query_row(
        "SELECT body, version FROM snapshots WHERE path=? AND id=?",
        params![key, id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut text = String::new();
    ZlibDecoder::new(data.as_slice()).read_to_string(&mut text)?;
    if content_version(text.as_bytes()) != version {
        return Err("Invalid snapshot".into());
    }
    Ok(text)
}

fn execute(dir: &Path, path: &Path, request: Request) -> Result<Value> {
    let key = path.to_str().ok_or("Invalid path")?;
    let text = fs::read_to_string(path)?;
    let version = content_version(text.as_bytes());
    if matches!(request, Request::Read) {
        if fs::metadata(path)?.permissions().readonly() {
            return Err("Read-only".into());
        }
        return Ok(json!({ "text": text, "version": version }));
    }
    fs::create_dir_all(dir)?;
    let db = Connection::open(dir.join("document-updates.sqlite3"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS snapshots(
        id INTEGER PRIMARY KEY, path TEXT NOT NULL, version TEXT NOT NULL,
        created INTEGER NOT NULL, restoring INTEGER NOT NULL, body BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS snapshots_by_path ON snapshots(path, id);",
    )?;
    let (expected, next, restoring) = match request {
        Request::Read => unreachable!(),
        Request::History => {
            let mut query = db.prepare(
                "SELECT id, created, restoring FROM snapshots WHERE path=? ORDER BY id DESC",
            )?;
            let rows = query
                .query_map([key], |r| {
                    Ok(json!({
                        "id": r.get::<_, i64>(0)?, "created": r.get::<_, i64>(1)?,
                        "restoring": r.get::<_, bool>(2)?
                    }))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(json!({ "version": version, "rows": rows }));
        }
        Request::Preview { id } => return Ok(json!(snapshot(&db, key, id)?)),
        Request::Update { expected, section } => {
            if !section.starts_with("## ") || section.len() > 128_000 || text.trim().is_empty() {
                return Err("Invalid update".into());
            }
            (expected, prepend(&text, &section), false)
        }
        Request::Restore { expected, id } => (expected, snapshot(&db, key, id)?, true),
    };
    if expected != version {
        return Err(CHANGED_ON_DISK.into());
    }
    if next == text {
        return Ok(json!(version));
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(text.as_bytes())?;
    db.execute("INSERT INTO snapshots(path,version,created,restoring,body) VALUES(?,?,CAST(unixepoch('subsec')*1000 AS INTEGER),?,?)",
        params![key, version, restoring, encoder.finish()?])?;
    let backup = db.last_insert_rowid();
    if let Err(error) = write_existing(path, next.as_bytes(), &version) {
        let _ = db.execute("DELETE FROM snapshots WHERE id=?", [backup]);
        return Err(error.into());
    }
    Ok(json!(content_version(next.as_bytes())))
}

/// Removes the earlier versions of a note that was encrypted.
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
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || execute(&dir, &path, request).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_the_original_and_can_undo_a_restore_after_reopening() {
        let tmp = tempfile::tempdir().unwrap();
        let absolute = tmp.path().canonicalize().unwrap();
        let dir = absolute.as_path();
        let file = dir.join("sample.md");
        let original = "\u{feff}---\r\nkey: note\r\n---\r\n# Notes\r\n手写内容  \r\n";
        fs::write(&file, original).unwrap();
        let run = |r| execute(dir, &file, r).unwrap();
        let section = "## Updates\n\nNew";
        let updated = run(Request::Update {
            expected: content_version(original.as_bytes()),
            section: section.into(),
        });
        let new = fs::read_to_string(&file).unwrap();
        assert_eq!(
            new,
            original.replace(
                "# Notes",
                "\r\n## Updates\r\n\r\nNew\r\n\r\n---\r\n\r\n# Notes"
            )
        );
        let history = run(Request::History);
        assert_eq!(history["rows"].as_array().unwrap().len(), 1);
        let id = history["rows"][0]["id"].as_i64().unwrap();
        assert_eq!(run(Request::Preview { id }), original);
        let other = dir.join("other.md");
        fs::write(&other, "second").unwrap();
        assert!(execute(dir, &other, Request::Preview { id }).is_err());
        let restored = run(Request::Restore {
            expected: updated.as_str().unwrap().into(),
            id,
        });
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
        let latest = run(Request::History);
        assert_eq!(latest["rows"][0]["restoring"], true);
        run(Request::Restore {
            expected: restored.as_str().unwrap().into(),
            id: latest["rows"][0]["id"].as_i64().unwrap(),
        });
        assert_eq!(fs::read_to_string(&file).unwrap(), new);
    }

    #[test]
    fn refuses_stale_updates_and_never_recreates_deleted_notes() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("doc.md");
        let run = || {
            execute(
                tmp.path(),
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
