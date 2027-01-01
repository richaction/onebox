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

fn excerpt(db: &Connection, file: i64) -> Result<String> {
    db.prepare_cached(
        "SELECT substr(coalesce(group_concat(part, char(10)), ''), 1, 3200)
               FROM (SELECT trim(heading || char(10) || text) AS part FROM passages
                     WHERE file=? AND seq>0 ORDER BY seq LIMIT 6)",
    )?
    .query_row([file], |row| row.get(0))
}

pub(super) fn cached_input(db: &Connection, file: i64) -> Result<Option<String>> {
    let cached: bool = db
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM note_summaries WHERE file=?)")?
        .query_row([file], |row| row.get(0))?;
    cached.then(|| excerpt(db, file)).transpose()
}

// Only the words sent to the model matter. Saving, changing a link target or
// reformatting the same text should not discard a usable summary.
pub(super) fn refresh(
    db: &Connection,
    file: i64,
    root: &str,
    previous: Option<String>,
) -> Result<()> {
    if let Some(before) = previous {
        if before
            .split_whitespace()
            .eq(excerpt(db, file)?.split_whitespace())
        {
            return Ok(());
        }
        db.prepare_cached("DELETE FROM note_summaries WHERE file=?")?
            .execute([file])?;
    }
    // The first passage narrows the lookup. Compare the full excerpt before
    // reusing anything, since many notes start with the same heading.
    let mut lookup = db.prepare_cached(
        "SELECT p.file FROM passages p JOIN files f ON f.id=p.file
         WHERE p.seq=1 AND p.hash=(SELECT hash FROM passages WHERE file=? AND seq=1)
           AND p.file<>? AND f.root=? AND EXISTS(SELECT 1 FROM note_summaries WHERE file=p.file)",
    )?;
    let mut input = None;
    for candidate in lookup.query_map(params![file, file, root], |row| row.get::<_, i64>(0))? {
        let other = candidate?;
        if input.is_none() {
            input = Some(excerpt(db, file)?);
        }
        if input.as_deref() == Some(&excerpt(db, other)?) {
            db.prepare_cached(
                "INSERT INTO note_summaries(file,locale,text)
                SELECT ?,locale,text FROM note_summaries WHERE file=?",
            )?
            .execute([file, other])?;
            break;
        }
    }
    Ok(())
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
            .query_row(params![path, base, stamp, size as i64], |row| {
                row.get::<_, i64>(0)
            })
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
            excerpt(&tx, file)?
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
    fn reuses_summaries_after_formatting_and_moving_but_checks_the_whole_excerpt() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let roots = [root.clone()];
        let path = root.join("note.md");
        let mut db = in_memory().unwrap();
        let read = |db: &mut Connection, path: &Path| {
            previews(db, &roots, &[path.display().to_string()], "en", &[])
                .unwrap()
                .remove(0)
        };
        fs::write(&path, "# Topic\nIntro\n## Details\nA link").unwrap();
        let first = read(&mut db, &path);
        previews(
            &mut db,
            &roots,
            &[first.path.clone()],
            "en",
            &[Summary {
                path: first.path,
                version: first.version,
                text: "Cached".into(),
            }],
        )
        .unwrap();
        fs::write(
            &path,
            "# Topic\nIntro\n## Details\n**A** [link](assets/test.pdf)",
        )
        .unwrap();
        assert_eq!(read(&mut db, &path).summary.as_deref(), Some("Cached"));
        let target = root.join("folder/renamed.md");
        fs::create_dir(root.join("folder")).unwrap();
        fs::rename(&path, &target).unwrap();
        scan(&mut db, &roots).unwrap();
        assert_eq!(read(&mut db, &target).summary.as_deref(), Some("Cached"));
        fs::write(&path, "# Topic\nIntro\n## Details\nAnother body").unwrap();
        assert!(read(&mut db, &path).summary.is_none());
        fs::write(&target, "").unwrap();
        assert!(
            previews(&mut db, &roots, &[target.display().to_string()], "en", &[])
                .unwrap()
                .is_empty()
        );
    }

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
