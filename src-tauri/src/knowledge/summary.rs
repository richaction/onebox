//! Short sidebar descriptions use the same plain-text passages as note search.
//! Only requested, currently accessible workspace notes participate.
use super::*;
use rusqlite::OptionalExtension;

const EXCERPT_CHARS: usize = 2400;

pub(super) fn init(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS note_summaries(
        file INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        locale TEXT NOT NULL, text TEXT NOT NULL, day TEXT, baseline TEXT,
        major INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(file,locale));
        CREATE INDEX IF NOT EXISTS summary_first_passage ON passages(hash) WHERE seq=1;",
    )?;
    let legacy = |db: &Connection| -> Result<bool> {
        Ok(!db
            .prepare("SELECT 1 FROM pragma_table_info('note_summaries') WHERE name='day'")?
            .exists([])?)
    };
    if legacy(db)? {
        let tx =
            rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
        if legacy(&tx)? {
            tx.execute_batch(
                "ALTER TABLE note_summaries ADD COLUMN day TEXT;
                ALTER TABLE note_summaries ADD COLUMN baseline TEXT;
                ALTER TABLE note_summaries ADD COLUMN major INTEGER NOT NULL DEFAULT 0;
                UPDATE note_summaries SET day=date('now','localtime');",
            )?;
        }
        tx.commit()?;
    }
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Refresh {
    Due,
    Deferred,
}

#[derive(Serialize)]
pub(crate) struct Preview {
    path: String,
    version: String,
    text: String,
    summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh: Option<Refresh>,
}

#[derive(Deserialize)]
pub(crate) struct Summary {
    path: String,
    version: String,
    text: String,
}

fn excerpt(db: &Connection, file: i64) -> Result<String> {
    db.prepare_cached(
        "SELECT substr(coalesce(group_concat(part, char(10)), ''), 1, ?)
               FROM (SELECT trim(heading || char(10) || text, char(10)) AS part FROM passages
                     WHERE file=? AND seq>0 ORDER BY seq LIMIT 6)",
    )?
    .query_row(params![EXCERPT_CHARS as i64, file], |row| row.get(0))
}

pub(super) fn cached_input(db: &Connection, file: i64) -> Result<Option<String>> {
    let cached: bool = db
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM note_summaries WHERE file=?)")?
        .query_row([file], |row| row.get(0))?;
    cached.then(|| excerpt(db, file)).transpose()
}

fn normalized(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

// At least 20% of the longer excerpt, counting Unicode characters. Trim the
// common edges so a typical edit never needs a full edit-distance calculation.
fn major_edit(before: &str, after: &str) -> bool {
    let mut a: Vec<_> = before.chars().collect();
    let mut b: Vec<_> = after.chars().collect();
    let threshold = a.len().max(b.len()).div_ceil(5);
    if threshold == 0 {
        return false;
    }
    if a.len().abs_diff(b.len()) >= threshold {
        return true;
    }
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    if a.len().max(b.len()) - prefix - suffix < threshold {
        return false;
    }
    for chars in [&mut a, &mut b] {
        chars.truncate(chars.len() - suffix);
        chars.drain(..prefix);
    }
    strsim::generic_levenshtein::<Vec<char>, Vec<char>, _, _>(&a, &b) >= threshold
}

fn record_change(
    db: &Connection,
    file: i64,
    locale: &str,
    base: &str,
    after: &str,
) -> Result<(bool, bool)> {
    let base = base.chars().take(EXCERPT_CHARS).collect::<String>();
    let base = base.trim_end();
    let changed = base != after;
    let major = changed && major_edit(base, after);
    db.prepare_cached("UPDATE note_summaries SET baseline=?,major=? WHERE file=? AND locale=?")?
        .execute(params![changed.then_some(base), major, file, locale])?;
    Ok((changed, major))
}

pub(super) fn refresh(
    db: &Connection,
    file: i64,
    root: &str,
    previous: Option<String>,
) -> Result<()> {
    if let Some(before) = previous {
        let before = normalized(&before);
        let after = normalized(&excerpt(db, file)?);
        if after.is_empty() {
            db.prepare_cached("DELETE FROM note_summaries WHERE file=?")?
                .execute([file])?;
            return Ok(());
        }
        if before == after {
            return Ok(());
        }
        // Keep the original input only while edits are pending. Changes accumulate
        // against the last successful generation, independently for each locale.
        let mut cached =
            db.prepare_cached("SELECT locale,baseline FROM note_summaries WHERE file=?")?;
        let versions = cached
            .query_map([file], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<Result<Vec<_>>>()?;
        for (locale, original) in versions {
            record_change(
                db,
                file,
                &locale,
                original.as_deref().unwrap_or(&before),
                &after,
            )?;
        }
        return Ok(());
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
                "INSERT INTO note_summaries(file,locale,text,day,baseline,major)
                SELECT ?,locale,text,day,baseline,major FROM note_summaries WHERE file=?",
            )?
            .execute([file, other])?;
            break;
        }
    }
    Ok(())
}

fn cached_summary(
    db: &Connection,
    file: i64,
    locale: &str,
) -> Result<(Option<String>, Option<Refresh>)> {
    let cached = db
        .prepare_cached(
            "SELECT text, baseline, major,
            coalesce(day,'') <= date('now','localtime','-7 days')
         FROM note_summaries WHERE file=? AND locale=?",
        )?
        .query_row(params![file, locale], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, bool>(2)?,
                row.get::<_, bool>(3)?,
            ))
        })
        .optional()?;
    let Some((summary, baseline, mut major, week_old)) = cached else {
        return Ok((None, None));
    };
    let Some(base) = baseline else {
        return Ok((Some(summary), None));
    };
    // Older versions compared 3,200 characters. Recheck pending edits only,
    // so edits outside the shorter excerpt don't prompt another model call.
    if base.chars().nth(EXCERPT_CHARS).is_some() {
        let after = normalized(&excerpt(db, file)?);
        let (changed, significant) = record_change(db, file, locale, &base, &after)?;
        if !changed {
            return Ok((Some(summary), None));
        }
        major = significant;
    }
    let state = if major || week_old {
        Refresh::Due
    } else {
        Refresh::Deferred
    };
    Ok((Some(summary), Some(state)))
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
        let (mut summary, mut refresh) = cached_summary(&tx, file, locale)?;
        // Recheck the same policy on write so a late or duplicate turn cannot
        // replace a fresh summary or reset the date of an unchanged one.
        if summary.is_none() || refresh == Some(Refresh::Due) {
            if let Some(update) = updates
                .iter()
                .find(|s| s.path == *path && s.version == version && !s.text.trim().is_empty())
            {
                tx.prepare_cached(
                    "INSERT OR REPLACE INTO note_summaries(file,locale,text,day)
                     VALUES(?,?,?,date('now','localtime'))",
                )?
                .execute(params![file, locale, update.text])?;
                summary = Some(update.text.clone());
                refresh = None;
            }
        }
        let text = if summary.is_none() || refresh == Some(Refresh::Due) {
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
                refresh,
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
    fn compares_unicode_character_edits_against_twenty_percent() {
        assert!(!major_edit("甲乙丙丁戊己庚辛壬癸", "甲乙丙丁戊己庚辛壬九"));
        assert!(major_edit("甲乙丙丁戊己庚辛壬癸", "甲乙丙丁戊己庚辛八九"));
        assert!(major_edit("0123456789", "x12345678y"));
        assert!(!major_edit("0123456789", "x0123456789"));
        assert!(major_edit("0123456789", "01234567"));
    }

    #[test]
    fn updates_major_edits_on_the_same_day_and_waits_a_week_for_small_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let note = root.join("test.md");
        let roots = [root];
        let paths = [note.display().to_string()];
        let mut db = in_memory().unwrap();
        let read = |db: &mut Connection| previews(db, &roots, &paths, "en", &[]).unwrap().remove(0);
        fs::write(&note, "abcdefgh").unwrap();
        let save = |db: &mut Connection| {
            let row = read(db);
            previews(
                db,
                &roots,
                &paths,
                "en",
                &[Summary {
                    path: row.path,
                    version: row.version,
                    text: "Cached".into(),
                }],
            )
            .unwrap();
        };
        save(&mut db);
        fs::write(&note, "abcdefghi").unwrap();
        let small = read(&mut db);
        assert_eq!(small.summary.as_deref(), Some("Cached"));
        assert_eq!(small.refresh, Some(Refresh::Deferred));
        assert!(small.text.is_empty());
        fs::write(&note, "abcdefghij").unwrap();
        // Two small edits have now reached 20% of the new excerpt.
        assert_eq!(read(&mut db).refresh, Some(Refresh::Due));
        fs::write(&note, "abcdefgh").unwrap();
        assert_eq!(read(&mut db).refresh, None);
        db.execute(
            "UPDATE note_summaries SET day=date('now','localtime','-6 days')",
            [],
        )
        .unwrap();
        fs::write(&note, "abcdefghi").unwrap();
        assert_eq!(read(&mut db).refresh, Some(Refresh::Deferred));
        db.execute(
            "UPDATE note_summaries SET day=date('now','localtime','-7 days')",
            [],
        )
        .unwrap();
        let next = read(&mut db);
        assert_eq!(next.refresh, Some(Refresh::Due));
        assert_eq!(next.text.trim(), "abcdefghi");
        save(&mut db);
        assert_eq!(read(&mut db).refresh, None);
        fs::write(&note, "abcdefghij").unwrap();
        assert_eq!(read(&mut db).refresh, Some(Refresh::Deferred));
        fs::write(&note, "A new topic").unwrap();
        assert_eq!(read(&mut db).refresh, Some(Refresh::Due));
        save(&mut db);
        assert_eq!(read(&mut db).refresh, None);
    }

    #[test]
    fn limits_unicode_excerpts_and_skips_unchanged_notes_even_after_a_week() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let note = root.join("long.md");
        let paths = [note.display().to_string()];
        let roots = [root];
        let mut db = in_memory().unwrap();
        let mut read = |updates: &[Summary]| {
            previews(&mut db, &roots, &paths, "zh-CN", updates)
                .unwrap()
                .remove(0)
        };
        let prefix = "测试".repeat(1200);
        fs::write(&note, format!("{prefix}后文")).unwrap();
        let first = read(&[]);
        assert_eq!(first.text, prefix);
        read(&[Summary {
            path: first.path,
            version: first.version,
            text: "摘要".into(),
        }]);
        db.execute(
            "UPDATE note_summaries SET day=date('now','localtime','-30 days')",
            [],
        )
        .unwrap();
        fs::write(&note, format!("{prefix}更新了后文")).unwrap();
        let cached = previews(&mut db, &roots, &paths, "zh-CN", &[])
            .unwrap()
            .remove(0);
        assert_eq!(cached.summary.as_deref(), Some("摘要"));
        assert_eq!(cached.refresh, None);
        assert!(cached.text.is_empty());
        db.execute(
            "UPDATE note_summaries SET baseline=?,major=1",
            [format!("{prefix}旧版本后文")],
        )
        .unwrap();
        let migrated = previews(&mut db, &roots, &paths, "zh-CN", &[])
            .unwrap()
            .remove(0);
        assert_eq!(migrated.refresh, None);
        assert!(migrated.text.is_empty());
        assert!(db
            .query_row("SELECT baseline IS NULL FROM note_summaries", [], |row| row
                .get::<_, bool>(0))
            .unwrap());
    }

    #[test]
    fn migrates_existing_summaries_without_discarding_them() {
        let db = in_memory().unwrap();
        db.execute_batch("DROP TABLE note_summaries;
            CREATE TABLE note_summaries(file INTEGER,locale TEXT,text TEXT,PRIMARY KEY(file,locale));
            INSERT INTO note_summaries VALUES(1,'en','Cached')").unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        let text: String = db
            .query_row(
                "SELECT text FROM note_summaries WHERE day=date('now','localtime')
            AND baseline IS NULL AND major=0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(text, "Cached");
    }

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
        assert_eq!(after[0].summary.as_deref(), Some("Short"));
        assert_eq!(after[0].refresh, Some(Refresh::Due));
    }
}
