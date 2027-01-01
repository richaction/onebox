//! Short sidebar descriptions use the same plain-text passages as note search.
//! Only requested, currently accessible workspace notes participate.
use super::*;
use rusqlite::OptionalExtension;

#[derive(Serialize)]
pub(crate) struct Preview {
    path: String,
    version: String,
    text: String,
    summary: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Summary {
    path: String,
    version: String,
    text: String,
}

fn previews(
    db: &mut Connection,
    roots: &[PathBuf],
    paths: &[String],
    locale: &str,
    updates: &[Summary],
) -> Result<Vec<Preview>> {
    let tx = db.transaction()?;
    let mut rows = Vec::new();
    for path in paths {
        let target = Path::new(path);
        let Some(root) = roots.iter().find(|root| target.starts_with(root)) else {
            continue;
        };
        if !document_name(target) || !target.canonicalize().is_ok_and(|real| real == target) {
            continue;
        }
        let Ok(meta) = target.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > LARGEST_FILE {
            continue;
        }
        let Some(age) = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        else {
            continue;
        };
        let stamp = age.as_nanos() as i64;
        let size = meta.len();
        let version = format!("{stamp}:{size}");
        let Some(base) = root.to_str() else { continue };
        let current = || {
            tx.prepare_cached(
                "SELECT id FROM files WHERE path=? AND root=? AND stamp=? AND size=?",
            )?
            .query_row(params![path, base, stamp, size as i64], |row| row.get::<_, i64>(0))
            .optional()
        };
        let file = match current()? {
            Some(file) => file,
            None => {
                index_note(
                    &tx,
                    base,
                    &Found {
                        path: path.clone(),
                        name: target.file_name().unwrap().to_string_lossy().into_owned(),
                        modified: age.as_millis() as i64,
                        stamp,
                        size,
                    },
                )?;
                let Some(file) = current()? else { continue };
                file
            }
        };
        if let Some(update) = updates
            .iter()
            .find(|s| s.path == *path && s.version == version && !s.text.trim().is_empty())
        {
            tx.prepare_cached(
                "INSERT OR REPLACE INTO note_summaries(file,locale,text) VALUES(?,?,?)",
            )?
            .execute(params![file, locale, update.text])?;
        }
        let summary = tx
            .prepare_cached("SELECT text FROM note_summaries WHERE file=? AND locale=?")?
            .query_row(params![file, locale], |row| row.get(0))
            .optional()?;
        let text = if summary.is_none() {
            tx.prepare_cached(
                "SELECT substr(coalesce(group_concat(part, char(10)), ''), 1, 3200)
               FROM (SELECT trim(heading || char(10) || text) AS part FROM passages
                     WHERE file=? AND seq>0 ORDER BY seq LIMIT 6)",
            )?
            .query_row([file], |row| row.get::<_, String>(0))?
        } else {
            String::new()
        };
        if summary.is_some() || !text.trim().is_empty() {
            rows.push(Preview {
                path: path.clone(),
                version,
                text,
                summary,
            });
        }
    }
    tx.commit()?;
    Ok(rows)
}

#[tauri::command]
pub(crate) async fn knowledge_previews(
    app: AppHandle,
    paths: Vec<String>,
    locale: String,
    updates: Vec<Summary>,
) -> std::result::Result<Vec<Preview>, String> {
    let dir = app.path().app_data_dir().map_err(text_error)?;
    tokio::task::spawn_blocking(move || {
        let _guard = SCAN.lock().map_err(text_error)?;
        let roots = workspace::roots(&app)?;
        previews(&mut connect(&dir)?, &roots, &paths, &locale, &updates).map_err(text_error)
    })
    .await
    .map_err(text_error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_by_language_and_rejects_stale_summaries_and_outside_files() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let roots = [base.join("notes")];
        fs::create_dir(&roots[0]).unwrap();
        let note = roots[0].join("note.md");
        let outside = base.join("outside.md");
        let locked = roots[0].join("secret.md.age");
        for path in [&note, &outside, &locked] {
            fs::write(path, "First **topic**").unwrap();
        }
        let paths = [note.clone(), outside, locked].map(|p| p.to_string_lossy().into_owned());
        let mut db = in_memory().unwrap();
        let mut fetch = |lang: &str, changes: &[Summary]| {
            previews(&mut db, &roots, &paths, lang, changes).unwrap()
        };
        let first = fetch("en", &[]);
        assert_eq!(first.len(), 1);
        assert!(first[0].text.contains("topic"));
        let updates = [Summary {
            path: paths[0].clone(),
            version: first[0].version.clone(),
            text: "Short".into(),
        }];
        fetch("en", &updates);
        assert_eq!(fetch("en", &[])[0].summary.as_deref(), Some("Short"));
        assert!(fetch("zh-CN", &[])[0].summary.is_none());
        fs::write(note, "A completely different topic").unwrap();
        let after = fetch("en", &updates);
        assert_eq!(after[0].text.trim(), "A completely different topic");
        assert!(after[0].summary.is_none());
    }
}
