//! Search index over the Markdown notes of the workspace. The files are the only source of truth:
//! this database can be deleted at any time and is built again from them.
pub(crate) mod summary;
use crate::{attachments::document_name, markdown::relocation_parser, vault, workspace};
use pulldown_cmark::{Event, Tag, TagEnd};
use rusqlite::{params, params_from_iter, types::Value, Connection, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::UNIX_EPOCH,
};
use tauri::{AppHandle, Manager};

/// Raise this when the tables or the way notes are split change. The index is then rebuilt.
const VERSION: i64 = 2;
const PASSAGE_CHARS: usize = 1200;
const LARGEST_FILE: u64 = 5 * 1024 * 1024;
const RESULT_FILES: usize = 50;

// One scan at a time. Searches keep reading the last committed state meanwhile.
static SCAN: Mutex<()> = Mutex::new(());

fn text_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn prepare(path: &Path) -> Result<Connection> {
    build(Connection::open(path)?)
}

/// An index of the same kind for encrypted notes, which never reaches the disk.
pub(crate) fn in_memory() -> Result<Connection> {
    build(Connection::open_in_memory()?)
}

fn build(db: Connection) -> Result<Connection> {
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    let version = |db: &Connection| db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0));
    if version(&db)? != VERSION {
        let tx = rusqlite::Transaction::new_unchecked(&db, rusqlite::TransactionBehavior::Immediate)?;
        // Another connection may have done this while this one waited for the lock.
        if version(&tx)? != VERSION {
            tx.execute_batch(
                "DROP TABLE IF EXISTS passages_fts; DROP TABLE IF EXISTS passages; DROP TABLE IF EXISTS files;
                 CREATE TABLE files(
                     id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
                     -- The folders above the note, from the workspace folder down, in lower case.
                     folders TEXT NOT NULL, modified INTEGER NOT NULL, stamp INTEGER NOT NULL, size INTEGER NOT NULL);
                 -- AUTOINCREMENT: an id never comes back for other text, so later tables can refer to it.
                 CREATE TABLE passages(
                     id INTEGER PRIMARY KEY AUTOINCREMENT, file INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                     seq INTEGER NOT NULL, heading TEXT NOT NULL, nth INTEGER NOT NULL, trail TEXT NOT NULL,
                     text TEXT NOT NULL, hash BLOB NOT NULL);
                 CREATE INDEX passages_file ON passages(file);
                 CREATE VIRTUAL TABLE passages_fts USING fts5(
                     name, heading, body, content='', contentless_delete=1, tokenize='unicode61');",
            )?;
            tx.pragma_update(None, "user_version", VERSION)?;
        }
        tx.commit()?;
    }
    db.execute_batch("CREATE TABLE IF NOT EXISTS note_summaries(
        file INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        locale TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(file,locale));
        CREATE INDEX IF NOT EXISTS summary_first_passage ON passages(hash) WHERE seq=1;")?;
    Ok(db)
}

fn connect(dir: &Path) -> std::result::Result<Connection, String> {
    fs::create_dir_all(dir).map_err(text_error)?;
    let path = dir.join("knowledge.sqlite3");
    match prepare(&path) {
        Err(error) if matches!(error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt)) => {
            for suffix in ["", "-wal", "-shm"] {
                let _ = fs::remove_file(dir.join(format!("knowledge.sqlite3{suffix}")));
            }
            prepare(&path).map_err(text_error)
        }
        db => db.map_err(text_error),
    }
}

fn cjk(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}'
        | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{3ffff}')
}

/// Chinese is written without spaces, so every character becomes a token of its own.
/// A word is then found as a phrase, whatever its length.
fn spaced(text: &str) -> String {
    let mut result = String::with_capacity(text.len() * 2);
    for c in text.chars() {
        if cjk(c) {
            result.extend([' ', c, ' ']);
        } else {
            result.push(c);
        }
    }
    result
}

#[derive(Debug, PartialEq)]
struct Passage {
    heading: String,
    /// Which of the headings with this same title it is, counted from zero.
    nth: usize,
    trail: String,
    text: String,
}

/// Splits a note at its headings, and long sections at paragraph ends.
fn split(source: &str) -> Vec<Passage> {
    let mut passages: Vec<Passage> = Vec::new();
    let mut titles: Vec<(u8, String)> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let (mut heading, mut nth, mut text) = (String::new(), 0, String::new());
    let mut in_heading: Option<String> = None;
    let mut fresh = false; // The heading has no passage yet, so it needs one even without text.
    let mut chars = 0;

    let mut flush = |titles: &[(u8, String)], heading: &str, nth: usize, text: &mut String, fresh: &mut bool| {
        let body = text.trim();
        if !body.is_empty() || *fresh {
            let trail = titles.iter().map(|(_, title)| title.as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>();
            passages.push(Passage { heading: heading.into(), nth, trail: trail.join(" › "), text: body.into() });
        }
        text.clear();
        *fresh = false;
    };

    for event in relocation_parser(source) {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                flush(&titles, &heading, nth, &mut text, &mut fresh);
                chars = 0;
                titles.retain(|(above, _)| *above < level as u8);
                in_heading = Some(String::new());
            }
            Event::End(TagEnd::Heading(level)) => {
                let title = in_heading.take().unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ");
                let count = seen.entry(title.clone()).or_default();
                nth = *count;
                *count += 1;
                titles.push((level as u8, title.clone()));
                fresh = !title.is_empty();
                heading = title;
            }
            Event::Text(part) | Event::Code(part) | Event::InlineMath(part) | Event::DisplayMath(part) => {
                match &mut in_heading {
                    Some(title) => title.push_str(&part),
                    None => {
                        chars += part.chars().count();
                        text.push_str(&part);
                    }
                }
            }
            // Block HTML arrives whole. Keep its words and drop the tags.
            Event::Html(html) => {
                let mut tag = false;
                for c in html.chars() {
                    match c {
                        '<' => tag = true,
                        '>' if tag => tag = false,
                        c if !tag => {
                            text.push(c);
                            chars += 1;
                        }
                        _ => {}
                    }
                }
            }
            Event::SoftBreak | Event::HardBreak => match &mut in_heading {
                Some(title) => title.push(' '),
                None => text.push('\n'),
            },
            Event::Start(Tag::List(_)) | Event::End(
                TagEnd::Paragraph | TagEnd::Item | TagEnd::CodeBlock | TagEnd::TableRow | TagEnd::TableHead
                | TagEnd::HtmlBlock | TagEnd::FootnoteDefinition | TagEnd::MetadataBlock(_)) => {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                if chars >= PASSAGE_CHARS {
                    flush(&titles, &heading, nth, &mut text, &mut fresh);
                    chars = 0;
                }
            }
            // Not a space: a reader has to tell cells apart to find the text again.
            Event::End(TagEnd::TableCell) => text.push('\t'),
            _ => {}
        }
    }
    flush(&titles, &heading, nth, &mut text, &mut fresh);
    passages
}

struct Found {
    path: String,
    name: String,
    modified: i64,
    stamp: i64,
    size: u64,
}

/// Lists the notes below a folder. Folders that cannot be read go to `unread`, so that
/// their notes are not mistaken for deleted ones.
fn walk(folder: &Path, wanted: fn(&Path) -> bool, notes: &mut Vec<Found>, unread: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(folder) else {
        unread.push(folder.into());
        return;
    };
    for entry in entries {
        let Ok(entry) = entry else {
            unread.push(folder.into());
            continue;
        };
        let (path, Ok(name), Ok(kind)) = (entry.path(), entry.file_name().into_string(), entry.file_type()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if kind.is_dir() {
            if name != "node_modules" {
                walk(&path, wanted, notes, unread);
            }
        } else if kind.is_file() && wanted(&path) {
            let Some(text) = path.to_str() else { continue };
            let Ok(meta) = entry.metadata() else {
                unread.push(path);
                continue;
            };
            let age = meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
            notes.push(Found {
                path: text.into(), name, size: meta.len(),
                modified: age.as_millis() as i64, stamp: age.as_nanos() as i64,
            });
        }
    }
}

fn index_note(db: &Connection, root: &str, note: &Found) -> Result<()> {
    let source = if note.size > LARGEST_FILE { None } else {
        match vault::read(Path::new(&note.path)) {
            Ok(bytes) => String::from_utf8(bytes).ok(),
            // Found by its name until it is unlocked. The index is made anew then.
            Err(error) if vault::needs_password(&error) => None,
            // Gone or locked since the walk. The next scan looks again.
            Err(_) => return Ok(()),
        }
    };
    let above = Path::new(root).parent().unwrap_or(Path::new(""));
    let folders = Path::new(&note.path).parent().and_then(|folder| folder.strip_prefix(above).ok())
        .map(|folder| folder.to_string_lossy().to_lowercase()).unwrap_or_default();
    let file: i64 = db.prepare_cached(
        "INSERT INTO files(root,path,name,folders,modified,stamp,size) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(path) DO UPDATE SET root=excluded.root, name=excluded.name, folders=excluded.folders, modified=excluded.modified,
             stamp=excluded.stamp, size=excluded.size
         RETURNING id",
    )?.query_row(params![root, note.path, note.name, folders, note.modified, note.stamp, note.size as i64], |row| row.get(0))?;

    let previous_summary_input = summary::cached_input(db, file)?;
    // Unchanged passages keep their id and their index entry.
    let mut before: HashMap<Vec<u8>, Vec<i64>> = HashMap::new();
    let mut known = db.prepare_cached("SELECT hash, id FROM passages WHERE file=? ORDER BY seq DESC")?;
    for row in known.query_map([file], |row| Ok((row.get(0)?, row.get(1)?)))? {
        let (hash, id) = row?;
        before.entry(hash).or_default().push(id);
    }
    let title = vault::split_name(Path::new(&note.name)).0;
    let title = title.as_str();
    let passages = source.as_deref().map(split).unwrap_or_default();
    let mut previous = None;
    let title_row = Passage { heading: String::new(), nth: 0, trail: String::new(), text: String::new() };
    for (seq, passage) in std::iter::once(&title_row).chain(&passages).enumerate() {
        let name = if seq == 0 { title } else { "" };
        // Search the heading once per section, not again with each further part of a long one.
        let section = Some((&passage.heading, passage.nth));
        let heading = if previous == section { "" } else { passage.heading.as_str() };
        previous = section;
        let hash = Sha256::digest(serde_json::json!([name, heading, passage.trail, passage.text]).to_string()).to_vec();
        if let Some(id) = before.get_mut(&hash).and_then(Vec::pop) {
            db.prepare_cached("UPDATE passages SET seq=?, nth=? WHERE id=?")?.execute(params![seq as i64, passage.nth as i64, id])?;
            continue;
        }
        db.prepare_cached("INSERT INTO passages(file,seq,heading,nth,trail,text,hash) VALUES(?,?,?,?,?,?,?)")?
            .execute(params![file, seq as i64, passage.heading, passage.nth as i64, passage.trail, passage.text, hash])?;
        db.prepare_cached("INSERT INTO passages_fts(rowid,name,heading,body) VALUES(?,?,?,?)")?
            .execute(params![db.last_insert_rowid(), spaced(name), spaced(heading), spaced(&passage.text)])?;
    }
    for id in before.into_values().flatten() {
        db.prepare_cached("DELETE FROM passages_fts WHERE rowid=?")?.execute([id])?;
        db.prepare_cached("DELETE FROM passages WHERE id=?")?.execute([id])?;
    }
    summary::refresh(db, file, root, previous_summary_input)
}

/// Brings the index up to date with the files. Returns whether anything changed.
fn scan(db: &mut Connection, roots: &[PathBuf]) -> Result<bool> {
    scan_for(db, roots, document_name)
}

fn scan_for(db: &mut Connection, roots: &[PathBuf], wanted: fn(&Path) -> bool) -> Result<bool> {
    let mut known: HashMap<String, (i64, String, i64, u64)> = db
        .prepare("SELECT path, id, root, stamp, size FROM files")?
        .query_map([], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?, row.get(3)?, row.get::<_, i64>(4)? as u64))))?
        .collect::<Result<_>>()?;
    let mut changed = Vec::new();
    let mut unread = Vec::new();
    for root in roots {
        let Some(name) = root.to_str() else { continue };
        let mut notes = Vec::new();
        walk(root, wanted, &mut notes, &mut unread);
        for note in notes {
            let current = known.remove(&note.path);
            if !current.is_some_and(|(_, root, stamp, size)| root == name && stamp == note.stamp && size == note.size) {
                changed.push((name, note));
            }
        }
    }
    known.retain(|path, (_, root, ..)| {
        !roots.iter().any(|current| current.to_str() == Some(root))
            || !unread.iter().any(|folder| Path::new(path).starts_with(folder))
    });
    let any = !changed.is_empty() || !known.is_empty();
    // Index new paths before pruning vanished ones, so a rename or move
    // can reuse its summary without keeping an orphaned cache on disk.
    // Commit in parts, so that a first scan of many notes can already be searched.
    for part in changed.chunks(200) {
        let tx = db.transaction()?;
        for (root, note) in part {
            index_note(&tx, root, note)?;
        }
        tx.commit()?;
    }
    if !known.is_empty() {
        let tx = db.transaction()?;
        for (id, ..) in known.into_values() {
            tx.prepare_cached("DELETE FROM passages_fts WHERE rowid IN (SELECT id FROM passages WHERE file=?)")?.execute([id])?;
            tx.prepare_cached("DELETE FROM files WHERE id=?")?.execute([id])?;
        }
        tx.commit()?;
    }
    Ok(any)
}

#[derive(Deserialize)]
pub(crate) struct Term {
    text: String,
    /// Written in quotes: Latin words must match whole instead of by their beginning.
    exact: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Query {
    terms: Vec<Term>,
    /// Absolute path of the folder to search below.
    folder: Option<String>,
    /// Words the names of the folders above the note must contain, from the workspace folder down.
    #[serde(default)]
    path: Vec<String>,
    /// Modification time in milliseconds: from, inclusive, and until, exclusive.
    after: Option<i64>,
    before: Option<i64>,
}

#[derive(Serialize, Debug)]
pub(crate) struct Hit {
    id: i64,
    heading: String,
    nth: i64,
    trail: String,
    text: String,
}

#[derive(Serialize, Debug)]
pub(crate) struct Note {
    path: String,
    root: String,
    name: String,
    modified: i64,
    /// How many passages match; `hits` holds the best of them.
    matches: i64,
    hits: Vec<Hit>,
}

fn phrase(term: &Term) -> Option<String> {
    let last = term.text.trim_end().chars().last()?;
    if !term.text.chars().any(char::is_alphanumeric) {
        return None;
    }
    let prefix = !term.exact && last.is_alphanumeric() && !cjk(last);
    Some(format!("\"{}\"{}", spaced(&term.text.replace('"', " ")).trim(), if prefix { "*" } else { "" }))
}

/// How well a file name fits when the typed letters only appear in it in order. Higher is better.
fn fuzzy(name: &str, typed: &[char]) -> Option<i32> {
    let name: Vec<char> = name.to_lowercase().chars().collect();
    if typed.len() < 2 {
        return None;
    }
    if let Some(at) = name.windows(typed.len()).position(|part| part == typed) {
        return Some(1000 - at.min(500) as i32);
    }
    let start = |at: usize| at == 0 || !name[at - 1].is_alphanumeric() || cjk(name[at]);
    let (mut at, mut score, mut last) = (0, 0, None);
    for typed in typed {
        let found = at + name[at..].iter().position(|c| c == typed)?;
        // Letters that follow each other or begin a word are what people type on purpose.
        score += if last == Some(found.wrapping_sub(1)) || start(found) { 3 } else { -1 };
        last = Some(found);
        at = found + 1;
    }
    (score >= typed.len() as i32).then_some(score)
}

/// The conditions of a query on `files f`, and the values they refer to.
fn conditions(query: &Query, roots: &[PathBuf]) -> (String, Vec<Value>) {
    let mut values: Vec<Value> = Vec::new();
    let mut filter = String::from("1");
    let mut bind = |value: Value| {
        values.push(value);
        format!("?{}", values.len())
    };
    let roots = serde_json::json!(roots.iter().filter_map(|root| root.to_str()).collect::<Vec<_>>()).to_string();
    filter += &format!(" AND f.root IN (SELECT value FROM json_each({}))", bind(roots.into()));
    if let Some(folder) = &query.folder {
        let below = bind(format!("{}{}", folder.trim_end_matches(std::path::MAIN_SEPARATOR), std::path::MAIN_SEPARATOR).into());
        filter += &format!(" AND substr(f.path,1,length({below}))={below}");
    }
    for part in &query.path {
        filter += &format!(" AND instr(f.folders,{})>0", bind(part.to_lowercase().into()));
    }
    if let Some(after) = query.after {
        filter += &format!(" AND f.modified>={}", bind(after.into()));
    }
    if let Some(before) = query.before {
        filter += &format!(" AND f.modified<{}", bind(before.into()));
    }
    (filter, values)
}

fn search(db: &Connection, query: &Query, roots: &[PathBuf]) -> Result<Vec<Note>> {
    let (mut filter, mut values) = conditions(query, roots);
    let phrases: Vec<String> = query.terms.iter().filter_map(phrase).take(8).collect();
    let note = |row: &rusqlite::Row| {
        Ok(Note { path: row.get(0)?, root: row.get(1)?, name: row.get(2)?, modified: row.get(3)?, matches: 0, hits: vec![] })
    };
    if phrases.is_empty() {
        if !query.terms.is_empty() {
            return Ok(vec![]);
        }
        let sql = format!("SELECT path,root,name,modified FROM files f WHERE {filter} ORDER BY modified DESC, path LIMIT {RESULT_FILES}");
        return db.prepare(&sql)?.query_map(params_from_iter(values), note)?.collect();
    }

    let names = format!("SELECT path,root,name,modified FROM files f WHERE {filter}");
    let name_values = values.clone();
    let mut bind = |value: Value| {
        values.push(value);
        format!("?{}", values.len())
    };
    // Every term has to be somewhere in the note, not necessarily in the same passage.
    if phrases.len() > 1 {
        for phrase in &phrases {
            filter += &format!(
                " AND f.id IN (SELECT p.file FROM passages_fts JOIN passages p ON p.id=passages_fts.rowid
                     WHERE passages_fts MATCH {})", bind(phrase.clone().into()));
        }
    }
    let any = bind(phrases.join(" OR ").into());
    let now = bind(std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis().min(i64::MAX as u128)
        .try_into().map(Value::Integer).unwrap_or(Value::Null));
    // bm25 is negative, and lower is better. A note changed today gains a fifth, a month ago a tenth.
    let sql = format!(
        "WITH hits AS MATERIALIZED (
             SELECT rowid AS id, bm25(passages_fts,8,3,1) AS score FROM passages_fts WHERE passages_fts MATCH {any}
         ), ranked AS (
             SELECT p.id, p.file, p.seq,
                    row_number() OVER (PARTITION BY p.file ORDER BY p.seq=0, h.score, p.seq) AS place,
                    sum(p.seq>0) OVER (PARTITION BY p.file) AS matches,
                    min(h.score) OVER (PARTITION BY p.file) * (1 + 0.2/(1 + max(0,{now}-f.modified)/2592000000.0)) AS best
             FROM hits h JOIN passages p ON p.id=h.id JOIN files f ON f.id=p.file WHERE {filter}
         )
         SELECT f.path, f.root, f.name, f.modified, r.matches, r.seq, p.id, p.heading, p.nth, p.trail, p.text
         FROM ranked r JOIN passages p ON p.id=r.id JOIN files f ON f.id=r.file
         WHERE r.place<=3 ORDER BY r.best, f.path, r.place LIMIT {}", RESULT_FILES * 3
    );
    let mut notes: Vec<Note> = Vec::new();
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(values))?;
    while let Some(row) = rows.next()? {
        let path: String = row.get(0)?;
        if notes.last().is_none_or(|last| last.path != path) {
            if notes.len() == RESULT_FILES {
                break;
            }
            notes.push(Note { matches: row.get(4)?, ..note(row)? });
        }
        if row.get::<_, i64>(5)? > 0 {
            notes.last_mut().unwrap().hits.push(Hit {
                id: row.get(6)?, heading: row.get(7)?, nth: row.get(8)?, trail: row.get(9)?, text: row.get(10)?,
            });
        }
    }

    // File names typed roughly: a part of the name goes first, scattered letters after the text matches.
    let typed: Vec<char> = query.terms.iter().flat_map(|term| term.text.to_lowercase().chars().collect::<Vec<_>>())
        .filter(|c| !c.is_whitespace()).collect();
    let mut named: Vec<(i32, Note)> = Vec::new();
    for row in db.prepare(&names)?.query_map(params_from_iter(name_values), note)? {
        let row = row?;
        let stem = vault::split_name(Path::new(&row.name)).0;
        if let Some(score) = fuzzy(&stem, &typed) {
            if !notes.iter().any(|note| note.path == row.path) {
                named.push((score, row));
            }
        }
    }
    named.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.modified.cmp(&a.1.modified)));
    named.truncate(8);
    let parts = named.iter().filter(|(score, _)| *score >= 500).count();
    let rest = named.split_off(parts);
    notes.splice(0..0, named.into_iter().map(|(_, note)| note));
    notes.extend(rest.into_iter().map(|(_, note)| note));
    notes.truncate(RESULT_FILES);
    Ok(notes)
}

#[derive(Serialize, Debug)]
pub(crate) struct Passages {
    path: String,
    root: String,
    name: String,
    modified: i64,
    hit: Hit,
}

/// The passages closest to any of the terms, best first, for a question instead of a lookup.
/// A note named after a term also offers its beginning, which rarely repeats the name.
fn passages(db: &Connection, query: &Query, roots: &[PathBuf], limit: usize) -> Result<Vec<Passages>> {
    let phrases: Vec<String> = query.terms.iter().filter_map(phrase).take(40).collect();
    if phrases.is_empty() {
        return Ok(vec![]);
    }
    let (filter, mut values) = conditions(query, roots);
    values.push(phrases.join(" OR ").into());
    let sql = format!(
        "WITH hits AS MATERIALIZED (
             SELECT rowid AS id, bm25(passages_fts,8,3,1) AS score FROM passages_fts WHERE passages_fts MATCH ?{}
         ), named AS MATERIALIZED (
             SELECT p.file, h.score FROM hits h JOIN passages p ON p.id=h.id WHERE p.seq=0
         ), found AS (
             SELECT id FROM hits UNION SELECT p.id FROM named n JOIN passages p ON p.file=n.file WHERE p.seq<=3
         )
         SELECT f.path, f.root, f.name, f.modified, p.id, p.heading, p.nth, p.trail, p.text
         FROM found JOIN passages p USING(id) JOIN files f ON f.id=p.file
         LEFT JOIN hits h ON h.id=p.id LEFT JOIN named n ON n.file=p.file
         WHERE p.seq>0 AND p.text<>'' AND {filter}
         ORDER BY coalesce(h.score,0) + 0.5*coalesce(n.score,0), f.modified DESC, p.seq LIMIT {limit}", values.len()
    );
    db.prepare(&sql)?.query_map(params_from_iter(values), |row| Ok(Passages {
        path: row.get(0)?, root: row.get(1)?, name: row.get(2)?, modified: row.get(3)?,
        hit: Hit { id: row.get(4)?, heading: row.get(5)?, nth: row.get(6)?, trail: row.get(7)?, text: row.get(8)? },
    }))?.collect()
}

/// Removes a note that was encrypted, also from the free space of the file.
pub(crate) fn forget(app: &AppHandle, path: &Path) -> std::result::Result<(), String> {
    let _one = SCAN.lock().map_err(text_error)?;
    let db = connect(&app.path().app_data_dir().map_err(text_error)?)?;
    erase(&db, path).map_err(text_error)
}

fn erase(db: &Connection, path: &Path) -> Result<()> {
    let path = path.to_string_lossy();
    db.execute("DELETE FROM passages_fts WHERE rowid IN (SELECT p.id FROM passages p JOIN files f ON f.id=p.file WHERE f.path=?)", [&path])?;
    db.execute("DELETE FROM files WHERE path=?", [&path])?;
    db.execute_batch("INSERT INTO passages_fts(passages_fts) VALUES('optimize'); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
}

/// Reads what changed in the workspace since the last time. Returns whether the index changed.
#[tauri::command]
pub(crate) async fn knowledge_scan(app: AppHandle) -> std::result::Result<bool, String> {
    let dir = app.path().app_data_dir().map_err(text_error)?;
    tokio::task::spawn_blocking(move || {
        let _one = SCAN.lock().map_err(text_error)?;
        let roots = workspace::roots(&app)?;
        scan(&mut connect(&dir)?, &roots).map_err(text_error)
    })
    .await
    .map_err(text_error)?
}

#[tauri::command]
pub(crate) async fn knowledge_search(app: AppHandle, query: Query) -> std::result::Result<Vec<Note>, String> {
    let dir = app.path().app_data_dir().map_err(text_error)?;
    tokio::task::spawn_blocking(move || {
        // Notes on a disk that is not connected stay in the index but cannot be opened.
        let roots: Vec<_> = workspace::roots(&app)?.into_iter().filter(|root| root.is_dir()).collect();
        let mut found = search(&connect(&dir)?, &query, &roots).map_err(text_error)?;
        // There are few of them, and who looks for one wants to see it. Questions to the AI go through `passages`.
        let sealed = vault::with_index(|db| {
            scan_for(db, &roots, vault::sealed_note)?;
            search(db, &query, &roots)
        }).map_err(text_error)?;
        if query.terms.is_empty() {
            found.extend(sealed);
            found.sort_by_key(|note| std::cmp::Reverse(note.modified));
        } else {
            found.splice(0..0, sealed);
        }
        found.truncate(RESULT_FILES);
        Ok(found)
    })
    .await
    .map_err(text_error)?
}

#[tauri::command]
pub(crate) async fn knowledge_passages(app: AppHandle, query: Query) -> std::result::Result<Vec<Passages>, String> {
    let dir = app.path().app_data_dir().map_err(text_error)?;
    tokio::task::spawn_blocking(move || {
        let roots: Vec<_> = workspace::roots(&app)?.into_iter().filter(|root| root.is_dir()).collect();
        // More than one question uses, because the caller still leaves out private notes.
        passages(&connect(&dir)?, &query, &roots, 200).map_err(text_error)
    })
    .await
    .map_err(text_error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Vault {
        dir: tempfile::TempDir,
        db: Connection,
    }

    #[test]
    fn encrypted_notes_are_found_only_here_and_only_while_they_are_open() {
        let _one = vault::tests::unlocked();
        let mut notes = Vault::new(&[("a.md", "公开的银行信息"), ("账号.md", "银行卡 secret-word")]);
        let root = notes.root();
        let every = |words: &str| Query { terms: vec![Term { text: words.into(), exact: false }], ..ask("") };
        // It was an ordinary note before, and is taken out of the index with nothing left behind.
        assert_eq!(search(&notes.db, &every("secret"), std::slice::from_ref(&root)).unwrap().len(), 1);
        erase(&notes.db, &root.join("账号.md")).unwrap();
        vault::write_text(&root.join("账号.md.age"), "银行卡 secret-word").unwrap();
        fs::remove_file(root.join("账号.md")).unwrap();
        notes.scan();
        for file in fs::read_dir(notes.dir.path().join("data")).unwrap().flatten() {
            assert!(!fs::read(file.path()).unwrap().windows(6).any(|part| part == b"secret"), "{file:?}");
        }
        let find = |words: &str| vault::with_index(|db| {
            scan_for(db, std::slice::from_ref(&root), vault::sealed_note)?;
            search(db, &every(words), std::slice::from_ref(&root))
        }).unwrap().len();
        assert_eq!((find("secret"), find("账号")), (1, 1));
        assert!(search(&notes.db, &every("secret"), std::slice::from_ref(&root)).unwrap().is_empty());
        assert!(passages(&notes.db, &every("账号"), std::slice::from_ref(&root), 9).unwrap().is_empty());
        vault::lock();
        assert_eq!((find("secret"), find("账号")), (0, 1));
    }

    impl Vault {
        fn new(files: &[(&str, &str)]) -> Self {
            let dir = tempfile::tempdir().unwrap();
            fs::create_dir(dir.path().join("notes")).unwrap();
            let db = connect(&dir.path().join("data")).unwrap();
            let mut vault = Self { dir, db };
            for (name, text) in files {
                vault.write(name, text);
            }
            vault.scan();
            vault
        }
        fn root(&self) -> PathBuf {
            self.dir.path().join("notes")
        }
        fn write(&self, name: &str, text: &str) {
            let path = self.root().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        fn scan(&mut self) -> bool {
            let root = self.root();
            scan(&mut self.db, &[root]).unwrap()
        }
        fn run(&self, query: Query) -> Vec<Note> {
            search(&self.db, &query, &[self.root()]).unwrap()
        }
        fn names(&self, text: &str) -> Vec<String> {
            self.run(ask(text)).into_iter().map(|note| note.name).collect()
        }
        fn ids(&self) -> Vec<(String, i64)> {
            self.db.prepare("SELECT text, id FROM passages WHERE seq>0 ORDER BY seq").unwrap()
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().map(|row| row.unwrap()).collect()
        }
    }

    fn ask(text: &str) -> Query {
        Query {
            terms: text.split_whitespace().map(|text| Term { text: text.into(), exact: false }).collect(),
            folder: None, path: vec![], after: None, before: None,
        }
    }

    #[test]
    fn splits_at_headings_and_counts_equal_titles() {
        let passages = split("---\ntitle: x\n---\nintro\n\n# A\none\n\n## Same\n- two\n- **bo**ld\n\n## Same\n\n# `B` c\n<div>raw</div>\n");
        let rows: Vec<_> = passages.iter().map(|p| (p.heading.as_str(), p.nth, p.trail.as_str(), p.text.as_str())).collect();
        assert_eq!(rows, [
            ("", 0, "", "title: x\nintro"), ("A", 0, "A", "one"), ("Same", 0, "A › Same", "two\nbold"),
            ("Same", 1, "A › Same", ""), ("B c", 0, "B c", "raw"),
        ]);
        let long = format!("# T\n{}", "字".repeat(700) + "\n\n" + &"字".repeat(700) + "\n\nend");
        assert_eq!(split(&long).iter().map(|p| (p.heading.as_str(), p.text.chars().count())).collect::<Vec<_>>(), [("T", 1401), ("T", 3)]);
    }

    #[test]
    fn finds_chinese_words_of_any_length_and_latin_words_by_their_start() {
        let vault = Vault::new(&[("a.md", "我们讨论了产品定价的策略。"), ("b.md", "价格与决定"), ("c.md", "Using Markdown with GPT模型")]);
        assert_eq!(vault.names("定价"), ["a.md"]);
        assert_eq!(vault.names("策"), ["a.md"]);
        assert_eq!(vault.names("mark"), ["c.md"]);
        assert_eq!(vault.names("gpt模型"), ["c.md"]);
        assert!(vault.names("down").is_empty());
        let mut exact = ask("mark");
        exact.terms[0].exact = true;
        assert!(vault.run(exact).is_empty());
        // Query syntax is only text here.
        for odd in ["\"", "OR", "NEAR(", "a\"b*", "-", "name:x", "%"] {
            vault.names(odd);
        }
    }

    #[test]
    fn joins_terms_across_passages_and_ranks_names_then_headings() {
        let vault = Vault::new(&[
            ("body.md", "# 其他\n这里提到预算一次，还有很多别的内容。"), ("heading.md", "# 预算\n内容"), ("预算.md", "内容"),
            ("both.md", "# 一\n苹果\n# 二\n香蕉"), ("one.md", "苹果"),
        ]);
        assert_eq!(vault.names("预算"), ["预算.md", "heading.md", "body.md"]);
        let both = vault.run(ask("苹果 香蕉"));
        assert_eq!(both.len(), 1);
        assert_eq!((both[0].name.as_str(), both[0].matches, both[0].hits.len()), ("both.md", 2, 2));
        assert!(vault.run(ask("预算"))[0].hits.is_empty());
    }

    #[test]
    fn finds_file_names_from_a_part_or_scattered_letters() {
        let vault = Vault::new(&[("onebox-design.md", "x"), ("weekly meeting.md", "y"), ("other.md", "obdes"), ("abandoned.md", "z")]);
        assert_eq!(vault.names("box"), ["onebox-design.md"]);
        assert_eq!(vault.names("wkme"), ["weekly meeting.md"]);
        assert_eq!(vault.names("onde"), ["onebox-design.md"]);
        assert!(vault.names("zzq").is_empty());
    }

    #[test]
    fn narrows_by_folder_path_and_date() {
        let vault = Vault::new(&[("work/a.md", "topic"), ("work2/b.md", "topic"), ("c.md", "topic")]);
        let names = |query| { let mut n: Vec<_> = vault.run(query).into_iter().map(|n| n.name).collect(); n.sort(); n };
        let folder = Some(vault.root().join("work").to_str().unwrap().to_owned());
        assert_eq!(names(Query { folder, ..ask("topic") }), ["a.md"]);
        assert_eq!(names(Query { path: vec!["WORK".into()], ..ask("topic") }), ["a.md", "b.md"]);
        assert_eq!(names(Query { path: vec!["notes".into()], ..ask("topic") }), ["a.md", "b.md", "c.md"]);
        // Neither the file's own name nor folders above the workspace count.
        assert!(names(Query { path: vec!["c.md".into()], ..ask("topic") }).is_empty());
        let above = vault.dir.path().file_name().unwrap().to_str().unwrap().to_owned();
        assert!(names(Query { path: vec![above], ..ask("topic") }).is_empty());
        assert!(names(Query { before: Some(1), ..ask("topic") }).is_empty());
        assert_eq!(names(Query { after: Some(1), ..ask("") }).len(), 3);
        assert!(search(&vault.db, &ask("topic"), &[]).unwrap().is_empty());
    }

    #[test]
    fn collects_passages_for_any_term_and_the_beginning_of_notes_named_after_one() {
        let vault = Vault::new(&[
            ("NSH.md", "# 介绍\n一个界面框架\n# 安装\n下载即可"), ("a.md", "# 收费\n一次性买断\n# 其他\n天气"), ("work/b.md", "讨论定价和收费"),
        ]);
        let texts = |query| passages(&vault.db, &query, &[vault.root()], 10).unwrap().into_iter().map(|p| p.hit.text).collect::<Vec<_>>();
        let mut money = texts(ask("定价 收费"));
        assert_eq!(money[0], "讨论定价和收费");
        money.sort();
        assert_eq!(money, ["一次性买断", "讨论定价和收费"]);
        assert_eq!(texts(ask("nsh")), ["一个界面框架", "下载即可"]);
        assert_eq!(texts(Query { path: vec!["work".into()], ..ask("定价 收费") }), ["讨论定价和收费"]);
        assert!(texts(ask("?")).is_empty());
    }

    #[test]
    fn follows_edits_and_removals_and_keeps_ids_of_unchanged_passages() {
        let mut vault = Vault::new(&[("a.md", "# One\nfirst\n# Two\nsecond"), ("b.md", "gone"), (".hidden/c.md", "secret"), ("node_modules/d.md", "secret")]);
        assert!(!vault.scan());
        assert!(vault.names("secret").is_empty());
        let before = vault.ids().into_iter().find(|(text, _)| text == "second").unwrap();
        vault.write("a.md", "# One\nchanged text\n# Two\nsecond");
        fs::remove_file(vault.root().join("b.md")).unwrap();
        assert!(vault.scan());
        assert!(vault.names("first").is_empty() && vault.names("gone").is_empty());
        assert_eq!(vault.names("changed"), ["a.md"]);
        assert!(vault.ids().contains(&before));
        fs::rename(vault.root().join("a.md"), vault.root().join("renamed.md")).unwrap();
        vault.scan();
        assert_eq!(vault.names("second"), ["renamed.md"]);
    }

    #[test]
    fn keeps_notes_of_a_missing_disk_and_drops_those_of_a_removed_folder() {
        let mut vault = Vault::new(&[("a.md", "topic")]);
        let (root, away) = (vault.root(), vault.dir.path().join("away"));
        fs::rename(&root, &away).unwrap();
        assert!(!vault.scan());
        assert_eq!(vault.names("topic"), ["a.md"]);
        assert!(scan(&mut vault.db, &[]).unwrap());
        assert!(vault.names("topic").is_empty());
    }

    #[test]
    fn rebuilds_a_damaged_index() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("knowledge.sqlite3"), "not a database, but long enough to look at".repeat(40)).unwrap();
        assert!(search(&connect(dir.path()).unwrap(), &ask("x"), &[]).unwrap().is_empty());
    }

    /// `cargo test --release -- --ignored --nocapture many_notes`
    #[test]
    #[ignore]
    fn times_many_notes() {
        let words: Vec<char> = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经".chars().collect();
        let mut seed = 7u64;
        let mut next = |n: usize| { seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (seed >> 33) as usize % n };
        let mut vault = Vault::new(&[]);
        for file in 0..10_000 {
            let mut text = String::new();
            for section in 0..6 {
                text += &format!("## 标题 {section} topic{}\n\n", next(500));
                for _ in 0..400 { text.push(words[next(words.len())]); }
                text += &format!(" word{} \n\n", next(5000));
            }
            vault.write(&format!("{}/note-{file}.md", file % 100), &text);
        }
        let time = |label: &str, run: &mut dyn FnMut() -> usize| {
            let start = std::time::Instant::now();
            let count = run();
            println!("{label}: {:?} ({count})", start.elapsed());
        };
        time("first scan", &mut || vault.scan() as usize);
        time("scan without changes", &mut || vault.scan() as usize);
        for text in ["", "word42", "topic7", "的", "经济", "学法 word42", "w", "nt99"] {
            time(text, &mut || vault.names(text).len());
        }
        println!("index: {} MB", fs::metadata(vault.dir.path().join("data/knowledge.sqlite3")).unwrap().len() / 1_000_000);
    }
}
