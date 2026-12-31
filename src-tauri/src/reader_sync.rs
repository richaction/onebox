//! Keeps several computers the same through a folder that a cloud drive copies, without a server. Every computer writes
//! files of its own and reads those of the others, so that no file is ever written from two sides:
//! - `reading-<computer>`: the subscriptions and what was read. Small, and written whenever something changed.
//! - `backup-<computer>`: everything a backup holds. Larger, and written a few times a day at most.
//!
//! Besides, every computer keeps a backup of its own for each of the last days, with a folder or without.
//!
//! Both are merged like a backup that is restored by hand. A missing or damaged file never counts as a deletion.
use crate::{facts::{self, Fact}, fs::content_version, news_backup, news_store::connect, reader, source_store};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{io::{Read, Write}, path::{Path, PathBuf}};
use tauri::Webview;

type Reply = std::result::Result<Value, String>;
const FORMAT: &str = "onebox-reading";
const VERSION: u32 = 1;
const FOLDER: &str = "Onebox Sync";
const LARGEST: u64 = 256 * 1024 * 1024;
/// Cloud drives count what is uploaded.
const BACKUP_EVERY: i64 = 8 * 3_600_000;
/// The backups on this computer: one of each day, and further back one of each week.
const LOCAL: &str = "Backups";
const LOCAL_EVERY: i64 = 20 * 3_600_000;
const DAYS: usize = 7;
const WEEKS: usize = 4;

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    // `reading` and `backup` name what was written last, `seen` the files of others that are merged already.
    db.execute_batch("CREATE TABLE IF NOT EXISTS sync_folder(id INTEGER PRIMARY KEY CHECK(id=1), folder TEXT NOT NULL, reading TEXT, backup TEXT, backup_at INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS sync_seen(file TEXT PRIMARY KEY, stamp TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS local_backup(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, version TEXT NOT NULL)")?;
    // Stopped by the reader, who may go on with the same folder.
    if !db.prepare("SELECT 1 FROM pragma_table_info('sync_folder') WHERE name='paused'")?.exists([])? {
        db.execute_batch("ALTER TABLE sync_folder ADD COLUMN paused INTEGER NOT NULL DEFAULT 0")?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Reading {
    format: String,
    version: u32,
    /// What the computer is called, and when it wrote this.
    name: String,
    saved: i64,
    facts: Vec<Fact>,
}

struct Machine {
    /// Belongs to the hardware. A computer that was set up as a copy of another one still writes files of its own.
    id: String,
    name: String,
}

fn machine() -> &'static Machine {
    static MACHINE: std::sync::OnceLock<Machine> = std::sync::OnceLock::new();
    MACHINE.get_or_init(|| {
        let ask = |program: &str, args: &[&str]| std::process::Command::new(program).args(args).output().ok()
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned()).filter(|text| !text.is_empty());
        let (hardware, name) = if cfg!(target_os = "macos") {
            let hardware = ask("/usr/sbin/ioreg", &["-rd1", "-c", "IOPlatformExpertDevice"])
                .and_then(|text| Some(text.lines().find(|line| line.contains("IOPlatformUUID"))?.split('"').nth(3)?.to_owned()));
            (hardware, ask("/usr/sbin/scutil", &["--get", "ComputerName"]))
        } else {
            (std::fs::read_to_string("/etc/machine-id").ok(), std::env::var("COMPUTERNAME").ok().or_else(|| ask("hostname", &[])))
        };
        let name: String = name.unwrap_or_else(|| "Onebox".into()).chars().take(60).collect();
        Machine { id: content_version(format!("onebox-sync {}", hardware.as_deref().unwrap_or(&name)).as_bytes())[..12].to_owned(), name }
    })
}

/// Changes whenever a file does.
fn stamp(path: &Path) -> Option<String> {
    let meta = path.symlink_metadata().ok().filter(|meta| meta.is_file() && meta.len() <= LARGEST)?;
    let at = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{at} {}", meta.len()))
}

fn open_reading(path: &Path) -> Option<Reading> {
    let mut text = String::new();
    GzDecoder::new(std::fs::File::open(path).ok()?).take(LARGEST).read_to_string(&mut text).ok()?;
    serde_json::from_str::<Reading>(&text).ok().filter(|reading| reading.format == FORMAT)
}

fn write_reading(folder: &Path, machine: &Machine, reading: &Reading) -> std::result::Result<(), String> {
    let text = |e: std::io::Error| e.to_string();
    let mut file = tempfile::Builder::new().prefix(".reading-").tempfile_in(folder).map_err(text)?;
    let mut gzip = GzEncoder::new(&mut file, Compression::default());
    gzip.write_all(&serde_json::to_vec(reading).map_err(|e| e.to_string())?).and_then(|()| gzip.finish().map(|_| ())).map_err(text)?;
    file.as_file().sync_all().map_err(text)?;
    file.persist(folder.join(format!("reading-{}.gz", machine.id))).map(|_| ()).map_err(|e| e.to_string())
}

/// The backups in a folder, the latest first.
fn kept(folder: &Path) -> Vec<(String, PathBuf)> {
    let mut found: Vec<_> = std::fs::read_dir(folder).into_iter().flatten().flatten().filter_map(|entry| {
        let day = entry.file_name().to_str()?.strip_prefix("Onebox-")?.strip_suffix(".onebox-backup")?.to_owned();
        let dated = day.len() == 10 && day.bytes().enumerate().all(|(i, byte)| if i == 4 || i == 7 { byte == b'-' } else { byte.is_ascii_digit() });
        (dated && entry.path().is_file()).then(|| (day, entry.path()))
    }).collect();
    found.sort_by(|a, b| b.cmp(a));
    found
}

/// Writes the backup of the day when it is time and something changed, and lets go of old ones.
fn keep(db: &mut Connection, sources: &mut Connection, window: &Value, folder: &Path, now: i64) -> std::result::Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let last = db.query_row("SELECT at,version FROM local_backup", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional().map_err(sql)?;
    let there = !kept(folder).is_empty();
    if there && last.as_ref().is_some_and(|(at, _)| (0..LOCAL_EVERY).contains(&(now - at))) { return Ok(()) }
    let content = news_backup::content(db, sources, window.clone())?;
    let version = content_version(content.to_string().as_bytes());
    if !there || last.is_none_or(|(_, before)| before != version) {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        let day: String = db.query_row("SELECT date(?/1000,'unixepoch','localtime')", [now], |r| r.get(0)).map_err(sql)?;
        news_backup::save(&content, &folder.join(format!("Onebox-{day}.onebox-backup")))?;
        let mut weeks = Vec::new();
        for (day, path) in kept(folder).into_iter().skip(DAYS) {
            let week = db.query_row("SELECT CAST(julianday(?) AS INTEGER)/7", [&day], |r| r.get::<_, Option<i64>>(0)).map_err(sql)?;
            if weeks.contains(&week) || weeks.len() == WEEKS { let _ = std::fs::remove_file(path); } else { weeks.push(week) }
        }
    }
    db.execute("INSERT OR REPLACE INTO local_backup VALUES(1,?,?)", params![now, version]).map_err(sql)?;
    Ok(())
}

fn run(db: &mut Connection, sources: &mut Connection, machine: &Machine, window: Value, now: i64) -> Reply {
    let sql = |e: rusqlite::Error| e.to_string();
    let setup = db.query_row("SELECT folder,reading,backup,backup_at,paused FROM sync_folder", [], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, i64>(3)?, r.get::<_, bool>(4)?))
    }).optional().map_err(sql)?;
    let Some((folder, reading, backup, backup_at, paused)) = setup else { return Ok(Value::Null) };
    if paused { return Ok(json!({"folder": folder, "paused": true, "changed": false, "others": []})) }
    let folder = PathBuf::from(folder);
    let mut files: Vec<_> = std::fs::read_dir(&folder).map_err(|_| "找不到同步文件夹".to_string())?.flatten()
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.path()))).collect();
    files.sort();
    let mut changed = false;
    // Settings and reports of the others. The window takes them in when the folder is new here.
    let mut windows = Vec::new();
    for (name, path) in files {
        let small = name.starts_with("reading-") && name.ends_with(".gz");
        if !(small || name.starts_with("backup-") && name.ends_with(".onebox-backup")) || name.contains(&machine.id) { continue }
        let Some(stamp) = stamp(&path) else { continue };
        if db.query_row("SELECT 1 FROM sync_seen WHERE file=? AND stamp=?", [&name, &stamp], |_| Ok(())).optional().map_err(sql)?.is_some() { continue }
        // One that is still being copied, or that is damaged, is looked at again the next time.
        let (computer, at) = if small {
            let Some(other) = open_reading(&path) else { continue };
            if other.version > VERSION { return Err("另一台电脑上的 Onebox 版本更新，请先升级这台".into()) }
            if !facts::valid(&other.facts) { continue }
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(sql)?;
            let sidebar = |db: &Connection| Ok((facts::values(db, "folder", "order")?, facts::values(db, "folder", "open")?));
            let before = sidebar(&tx).map_err(sql)?;
            facts::merge(&tx, &other.facts).map_err(sql)?;
            changed |= sidebar(&tx).map_err(sql)? != before;
            changed |= reader::follow_facts(&tx).map_err(sql)?;
            tx.commit().map_err(sql)?;
            (other.name, other.saved)
        } else {
            let Ok(other) = news_backup::read(&path) else { continue };
            let Ok(count) = news_backup::merge(db, sources, &other) else { continue };
            changed |= count.as_object().into_iter().flatten().any(|(_, count)| count.as_u64().unwrap_or(0) > 0);
            windows.extend(other.get("window").filter(|window| window.is_object()).cloned());
            (String::new(), 0)
        };
        db.execute("INSERT OR REPLACE INTO sync_seen VALUES(?,?,?,?)", params![name, stamp, computer, at]).map_err(sql)?;
    }
    let mine = facts::all(db).map_err(sql)?;
    let version = content_version(&serde_json::to_vec(&mine).map_err(|e| e.to_string())?);
    if reading.as_ref() != Some(&version) || !folder.join(format!("reading-{}.gz", machine.id)).exists() {
        write_reading(&folder, machine, &Reading { format: FORMAT.into(), version: VERSION, name: machine.name.clone(), saved: now, facts: mine })?;
        db.execute("UPDATE sync_folder SET reading=?", [version]).map_err(sql)?;
    }
    if now - backup_at >= BACKUP_EVERY {
        let content = news_backup::content(db, sources, window)?;
        let version = content_version(content.to_string().as_bytes());
        let path = folder.join(format!("backup-{}.onebox-backup", machine.id));
        if backup.as_ref() != Some(&version) || !path.exists() { news_backup::save(&content, &path)? }
        db.execute("UPDATE sync_folder SET backup=?,backup_at=?", params![version, now]).map_err(sql)?;
    }
    let others = db.prepare("SELECT name,at FROM sync_seen WHERE name!='' ORDER BY at DESC,name").and_then(|mut stmt| {
        stmt.query_map([], |r| Ok(json!({"name": r.get::<_, String>(0)?, "at": r.get::<_, i64>(1)?})))?.collect::<Result<Vec<_>>>()
    }).map_err(sql)?;
    Ok(json!({"folder": folder, "changed": changed, "others": others, "windows": windows}))
}

/// Begins with a folder inside of the cloud drive, or stops. Stopping leaves all data and files as they are, and
/// remembers the folder.
fn choose(db: &Connection, folder: Option<&Path>) -> std::result::Result<(), String> {
    let missing = || "找不到同步文件夹".to_string();
    let Some(folder) = folder else {
        return db.execute("UPDATE sync_folder SET paused=1", []).map(|_| ()).map_err(|e| e.to_string());
    };
    if !folder.is_dir() { return Err(missing()) }
    let target = if folder.file_name().is_some_and(|name| name == FOLDER) { folder.to_path_buf() } else {
        let target = folder.join(FOLDER);
        if let Err(e) = std::fs::create_dir(&target) {
            if e.kind() != std::io::ErrorKind::AlreadyExists { return Err(e.to_string()) }
        }
        if !target.symlink_metadata().is_ok_and(|meta| meta.is_dir()) { return Err(missing()) }
        target
    };
    db.execute_batch("DELETE FROM sync_folder; DELETE FROM sync_seen").map_err(|e| e.to_string())?;
    db.execute("INSERT INTO sync_folder(id,folder) VALUES(1,?)", [target.to_string_lossy()]).map(|_| ()).map_err(|e| e.to_string())
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

async fn with_stores(webview: Webview, job: impl FnOnce(&mut Connection, &mut Connection) -> Reply + Send + 'static) -> Reply {
    use tauri::Manager;
    if webview.label() != "main" { return Err("Unknown window".into()) }
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || job(&mut connect(&dir)?, &mut source_store::connect(&dir)?)).await.map_err(|e| e.to_string())?
}

type Orders = std::collections::BTreeMap<String, Vec<String>>;

/// The order the reader gave the files of folders. `known` comes from a window that kept it by itself before: it is
/// taken in where nothing was decided yet, without a time, so that any later decision counts more.
fn orders(db: &Connection, known: &Orders) -> Result<Orders> {
    let kept = facts::values(db, "folder", "order")?;
    for (folder, names) in known.iter().filter(|(folder, _)| !kept.contains_key(*folder)) {
        facts::set(db, "folder", folder, "order", 0, &json!(names).to_string())?;
    }
    Ok(facts::values(db, "folder", "order")?.into_iter().filter_map(|(folder, names)| Some((folder, serde_json::from_str(&names).ok()?))).collect())
}

fn set_order(db: &mut Connection, folder: &str, names: &[String]) -> Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    facts::set(&tx, "folder", folder, "order", facts::now(&tx)?, &json!(names).to_string())?;
    tx.commit()
}

type Opened = std::collections::BTreeMap<String, bool>;

/// Which folders are open in the sidebar. `known` is taken in like the orders of a window.
fn opened(db: &Connection, known: &Opened) -> Result<Opened> {
    let kept = facts::values(db, "folder", "open")?;
    for (folder, open) in known.iter().filter(|(folder, _)| !kept.contains_key(*folder)) {
        facts::set(db, "folder", folder, "open", 0, if *open { "1" } else { "0" })?;
    }
    Ok(facts::values(db, "folder", "open")?.into_iter().map(|(folder, open)| (folder, open == "1")).collect())
}

fn set_opened(db: &mut Connection, folders: &Opened) -> Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let at = facts::now(&tx)?;
    for (folder, open) in folders { facts::set(&tx, "folder", folder, "open", at, if *open { "1" } else { "0" })? }
    tx.commit()
}

fn fits(folder: &str, names: &[String]) -> bool {
    !folder.is_empty() && folder.len() <= 4000 && names.len() <= 5000 && names.iter().map(String::len).sum::<usize>() <= 900_000
}

#[tauri::command]
pub async fn note_orders(webview: Webview, known: Orders) -> Reply {
    with_stores(webview, move |db, _| {
        let known = known.into_iter().filter(|(folder, names)| fits(folder, names)).collect();
        orders(db, &known).map(|orders| json!(orders)).map_err(|e| e.to_string())
    }).await
}

#[tauri::command]
pub async fn note_order_set(webview: Webview, folder: String, names: Vec<String>) -> Reply {
    with_stores(webview, move |db, _| {
        if !fits(&folder, &names) { return Err("Invalid order".into()) }
        set_order(db, &folder, &names).map(|()| Value::Null).map_err(|e| e.to_string())
    }).await
}

#[tauri::command]
pub async fn note_folders(webview: Webview, known: Opened) -> Reply {
    with_stores(webview, move |db, _| {
        let known = known.into_iter().filter(|(folder, _)| fits(folder, &[])).collect();
        opened(db, &known).map(|opened| json!(opened)).map_err(|e| e.to_string())
    }).await
}

#[tauri::command]
pub async fn note_folders_set(webview: Webview, folders: Opened) -> Reply {
    with_stores(webview, move |db, _| {
        if !folders.keys().all(|folder| fits(folder, &[])) { return Err("Invalid folder".into()) }
        set_opened(db, &folders).map(|()| Value::Null).map_err(|e| e.to_string())
    }).await
}

fn local(webview: &Webview) -> std::result::Result<PathBuf, String> {
    use tauri::Manager;
    Ok(webview.path().app_data_dir().map_err(|e| e.to_string())?.join(LOCAL))
}

/// Backs up here, and brings this computer and the folder up to date when there is one. `window` is what the window
/// keeps by itself: settings and reports.
#[tauri::command]
pub async fn reader_sync(webview: Webview, window: Value) -> Reply {
    let folder = local(&webview)?;
    with_stores(webview, move |db, sources| {
        // Neither of the two keeps the other from being done.
        let backup = keep(db, sources, &window, &folder, now());
        let synced = run(db, sources, machine(), window, now())?;
        backup.map(|()| synced)
    }).await
}

#[tauri::command]
pub async fn reader_sync_folder(webview: Webview, folder: Option<PathBuf>, window: Value) -> Reply {
    with_stores(webview, move |db, sources| {
        choose(db, folder.as_deref())?;
        run(db, sources, machine(), window, now())
    }).await
}

/// The backups on this computer, the latest first.
#[tauri::command]
pub async fn local_backups(webview: Webview) -> Reply {
    let folder = local(&webview)?;
    with_stores(webview, move |_, _| Ok(json!(kept(&folder).into_iter().map(|(day, path)| {
        let at = path.metadata().and_then(|meta| meta.modified()).ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |at| at.as_millis() as i64);
        json!({"day": day, "path": path, "at": at})
    }).collect::<Vec<_>>()))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::facts::TEST_CLOCK;

    struct Computer { db: Connection, shelf: Connection, machine: Machine }
    impl Computer {
        fn new(name: &str) -> Self {
            let (db, shelf) = (Connection::open_in_memory().unwrap(), Connection::open_in_memory().unwrap());
            crate::news_store::initialize(&db).unwrap();
            source_store::initialize(&shelf).unwrap();
            Computer { db, shelf, machine: Machine { id: format!("id-{name}"), name: name.into() } }
        }
        fn does(&mut self, at: i64, request: Value) -> Value {
            TEST_CLOCK.set(Some(at));
            reader::execute(&mut self.db, serde_json::from_value(request).unwrap()).unwrap()
        }
        fn follows(&mut self, at: i64, url: &str) { self.does(at, json!({"action":"subscribe","url":url,"title":"Title","at":at})); }
        fn fetches(&mut self, url: &str, keys: &[&str]) {
            let posts: Vec<_> = keys.iter().map(|key| json!({"key":key,"url":"https://a.example/1","title":key,"text":format!("text {key}"),"at":5})).collect();
            self.does(1, json!({"action":"put","source":url,"at":1,"posts":posts}));
        }
        fn id(&self, key: &str) -> i64 { self.db.query_row("SELECT id FROM reader_posts WHERE key=?", [key], |r| r.get(0)).unwrap() }
        fn reads(&mut self, at: i64, key: &str) { let id = self.id(key); self.does(at, json!({"action":"read","ids":[id]})); }
        fn deletes(&mut self, at: i64, key: &str, gone: bool) { let id = self.id(key); self.does(at, json!({"action":"discard","ids":[id],"gone":gone})); }
        fn renames(&mut self, at: i64, url: &str, name: &str) { self.does(at, json!({"action":"rename","source":url,"name":name})); }
        fn joins(&self, folder: &Path) { choose(&self.db, Some(folder)).unwrap() }
        fn sync(&mut self, now: i64) -> Reply { TEST_CLOCK.set(Some(now)); run(&mut self.db, &mut self.shelf, &self.machine, json!({"onebox.theme": self.machine.id}), now) }
        fn syncs(&mut self, now: i64) -> bool { self.sync(now).unwrap()["changed"].as_bool().unwrap() }
        fn backup(&mut self) -> Value { serde_json::from_str(&news_backup::content(&mut self.db, &mut self.shelf, Value::Null).unwrap().to_string()).unwrap() }
        fn restores(&mut self, backup: &Value) { news_backup::merge(&mut self.db, &mut self.shelf, backup).unwrap(); }
        fn list(&self) -> Vec<String> {
            self.db.prepare("SELECT id||coalesce(' = '||alias,'')||iif(keep,' kept','') FROM reader_sources ORDER BY position IS NULL,position,id").unwrap()
                .query_map([], |r| r.get(0)).unwrap().collect::<Result<_>>().unwrap()
        }
        fn posts(&self) -> Vec<String> {
            self.db.prepare("SELECT source||' '||key||' '||text||iif(read,' read','')||iif(gone,' gone','') FROM reader_posts ORDER BY source,key").unwrap()
                .query_map([], |r| r.get(0)).unwrap().collect::<Result<_>>().unwrap()
        }
    }
    const A: &str = "https://a.example/feed";
    const B: &str = "https://b.example/feed";
    const C: &str = "https://c.example/feed";

    /// What the reader does by hand: back up here, restore there, and once the other way.
    fn exchange(one: &mut Computer, two: &mut Computer) {
        let file = one.backup();
        two.restores(&file);
        let file = two.backup();
        one.restores(&file);
        assert_eq!((one.list(), one.posts()), (two.list(), two.posts()));
        assert_eq!(facts::all(&one.db).unwrap(), facts::all(&two.db).unwrap());
    }

    #[test]
    fn a_backup_there_and_back_makes_two_computers_the_same() {
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        for (computer, at) in [(&mut home, 1), (&mut work, 2)] {
            computer.follows(at, A);
            computer.follows(at, if at == 1 { B } else { C });
        }
        home.fetches(A, &["1", "2"]);
        work.fetches(A, &["2", "3"]);
        home.reads(10, "1");
        work.reads(11, "3");
        // The first time everything comes together, and nothing is lost.
        exchange(&mut home, &mut work);
        assert_eq!(home.list(), [A, B, C]);
        assert_eq!(home.posts(), ["https://a.example/feed 1 text 1 read", "https://a.example/feed 2 text 2", "https://a.example/feed 3 text 3 read"]);

        // Ended on one, renamed later on the other: the later wish counts. Untouched on the other: it is ended.
        home.does(20, json!({"action":"remove","sources":[B, C]}));
        work.renames(21, C, "晚一点");
        // Both renamed the same one, and one also kept it.
        home.renames(22, A, "早");
        work.renames(23, A, "晚");
        home.does(24, json!({"action":"keep","source":A,"keep":true}));
        // Thrown away on one while read on the other.
        home.deletes(25, "2", true);
        work.reads(26, "2");
        exchange(&mut work, &mut home);
        assert_eq!(home.list(), ["https://a.example/feed = 晚 kept", "https://c.example/feed = 晚一点"]);
        assert_eq!(home.posts()[1], "https://a.example/feed 2 text 2 read gone");
        // Brought back later. The order set last counts.
        work.deletes(30, "2", false);
        home.does(31, json!({"action":"order","sources":[A, C]}));
        work.does(32, json!({"action":"order","sources":[C, A]}));
        exchange(&mut home, &mut work);
        assert_eq!(home.list(), ["https://c.example/feed = 晚一点", "https://a.example/feed = 晚 kept"]);
        assert_eq!(home.posts()[1], "https://a.example/feed 2 text 2 read");
        // Going by the latest update again is a decision like any other, and an order made later counts again.
        let places = |computer: &Computer| computer.db.query_row("SELECT count(position) FROM reader_sources", [], |r| r.get::<_, i64>(0)).unwrap();
        work.does(33, json!({"action":"order","sources":[]}));
        exchange(&mut work, &mut home);
        assert_eq!((places(&home), places(&work)), (0, 0));
        home.does(34, json!({"action":"order","sources":[C, A]}));
        exchange(&mut home, &mut work);
        assert_eq!((places(&home), places(&work)), (2, 2));
        // The same file once more changes nothing.
        let (file, before) = (work.backup(), home.backup());
        home.restores(&file);
        home.restores(&file);
        assert_eq!(home.backup(), before);
        // An old backup does not bring back what was ended since.
        home.does(40, json!({"action":"remove","sources":[A]}));
        home.restores(&file);
        assert_eq!(home.list(), ["https://c.example/feed = 晚一点"]);
    }

    #[test]
    fn everything_read_means_what_this_computer_had() {
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        for computer in [&mut home, &mut work] { computer.follows(1, A) }
        home.fetches(A, &["1"]);
        work.fetches(A, &["2"]);
        home.does(10, json!({"action":"readAll","source":A,"until":99}));
        exchange(&mut home, &mut work);
        assert_eq!(work.posts(), ["https://a.example/feed 1 text 1 read", "https://a.example/feed 2 text 2"]);
        // Subscribed to again, it does not all count as new.
        home.does(20, json!({"action":"remove","sources":[A]}));
        assert!(home.posts().is_empty());
        home.follows(21, A);
        home.fetches(A, &["1", "4"]);
        assert_eq!(home.posts(), ["https://a.example/feed 1 text 1 read", "https://a.example/feed 4 text 4"]);
    }

    #[test]
    fn a_clock_that_is_behind_does_not_undo_the_latest_wish() {
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        home.follows(1000, A);
        home.renames(1001, A, "一");
        exchange(&mut home, &mut work);
        work.renames(5, A, "二");
        exchange(&mut home, &mut work);
        assert_eq!(home.list(), ["https://a.example/feed = 二"]);
    }

    #[test]
    fn what_was_there_before_comes_together() {
        // Two computers from before anything had a time, as in an old version.
        let old = |name: &str, sql: &str| {
            let computer = Computer::new(name);
            computer.db.execute_batch(&format!("{sql} DROP TABLE facts;")).unwrap();
            crate::news_store::initialize(&computer.db).unwrap();
            computer
        };
        let source = |url: &str, alias: &str| format!("INSERT INTO reader_sources(id,url,title,added,alias) VALUES('{url}','{url}','T',1,{alias});");
        let post = |key: &str, read: i32| format!("INSERT INTO reader_posts(source,key,url,title,text,at,data,read) VALUES('{A}','{key}','https://a.example/1','','',1,'{{}}',{read});");
        let mut home = old("home", &(source(A, "NULL") + &source(B, "NULL") + &post("1", 1) + &post("2", 0)));
        let mut work = old("work", &(source(A, "'名字'") + &source(C, "NULL") + &post("1", 0) + &post("2", 1)));
        exchange(&mut home, &mut work);
        assert_eq!(home.list(), ["https://a.example/feed = 名字", B, C]);
        assert!(home.posts().iter().all(|post| post.ends_with("read")));
        // A file made by the old version holds only the list. It ends nothing, and brings back nothing.
        let mut file = work.backup();
        for key in ["facts", "posts"] { file.as_object_mut().unwrap().remove(key); }
        home.does(10, json!({"action":"remove","sources":[C]}));
        home.restores(&file);
        assert_eq!(home.list(), ["https://a.example/feed = 名字", B]);
    }

    #[test]
    fn three_computers_agree_whatever_they_do_and_in_whatever_order_they_meet() {
        let mut seed = 7_u64;
        let mut next = |most: usize| { seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407); ((seed >> 33) as usize) % most };
        for _ in 0..12 {
            let mut all = [Computer::new("one"), Computer::new("two"), Computer::new("three")];
            for step in 0..120 {
                let at = 100 + step;
                let feed = [A, B, C][next(3)];
                let key = ["1", "2", "3", "4"][next(4)];
                let who = next(3);
                let other = (who + 1 + next(2)) % 3;
                let computer = &mut all[who];
                let has = computer.db.query_row("SELECT count(*) FROM reader_posts WHERE source=? AND key=?", [feed, key], |r| r.get::<_, i64>(0)).unwrap() > 0;
                let post = |computer: &Computer| computer.db.query_row("SELECT id FROM reader_posts WHERE source=? AND key=?", [feed, key], |r| r.get::<_, i64>(0)).unwrap();
                match next(10) {
                    0 | 1 => computer.follows(at, feed),
                    2 => { computer.does(at, json!({"action":"remove","sources":[feed]})); }
                    3 => computer.renames(at, feed, ["", "甲", "乙"][next(3)]),
                    4 => { computer.does(at, json!({"action":"keep","source":feed,"keep":next(2) == 0})); }
                    5 => computer.fetches(feed, &[key]),
                    6 if has => { let id = post(computer); computer.does(at, json!({"action":"read","ids":[id]})); }
                    7 if has => { let id = post(computer); computer.does(at, json!({"action":"discard","ids":[id],"gone":next(2) == 0})); }
                    8 => { computer.does(at, json!({"action":"order","sources":[feed, A]})); }
                    _ => { let file = computer.backup(); all[other].restores(&file); }
                }
            }
            TEST_CLOCK.set(Some(1000));
            // Everybody hears from everybody, by way of others and more than once.
            for (from, to) in [(2, 0), (0, 1), (1, 2), (2, 0), (0, 1), (1, 2)] { let file = all[from].backup(); all[to].restores(&file); }
            let [one, two, three] = &mut all;
            assert_eq!((one.list(), one.posts()), (two.list(), two.posts()));
            assert_eq!(one.backup(), three.backup());
            assert_eq!(one.backup(), two.backup());
        }
    }

    #[test]
    fn the_order_of_notes_is_the_one_set_last_on_any_computer() {
        let dir = tempfile::tempdir().unwrap();
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        for computer in [&home, &work] { computer.joins(dir.path()) }
        let order = |names: &[&str]| Orders::from([("Reader/X".to_owned(), names.iter().map(|name| (*name).to_owned()).collect::<Vec<_>>())]);
        let put = |computer: &mut Computer, at: i64, names: &[&str]| { TEST_CLOCK.set(Some(at)); set_order(&mut computer.db, "Reader/X", &order(names)["Reader/X"]).unwrap() };
        // Each window had an order of its own before. One of them is the same for both from then on.
        assert_eq!(orders(&home.db, &order(&["a", "b"])).unwrap(), order(&["a", "b"]));
        orders(&work.db, &order(&["b", "a"])).unwrap();
        home.syncs(1);
        work.syncs(2);
        home.syncs(3);
        let both = |home: &Computer, work: &Computer| { let mine = orders(&home.db, &Orders::new()).unwrap(); assert_eq!(mine, orders(&work.db, &Orders::new()).unwrap()); mine };
        both(&home, &work);
        put(&mut work, 10, &["c", "a", "b"]);
        work.syncs(11);
        // The other window hears that there is something to show.
        assert!(home.syncs(12) && !home.syncs(13));
        assert_eq!(both(&home, &work), order(&["c", "a", "b"]));
        // What a window still remembers does not undo it, and a backup carries it as well.
        orders(&home.db, &order(&["a", "b"])).unwrap();
        put(&mut home, 20, &["b", "c", "a"]);
        let file = home.backup();
        work.restores(&file);
        assert_eq!(both(&home, &work), order(&["b", "c", "a"]));
    }

    #[test]
    fn folders_open_and_close_on_every_computer() {
        let dir = tempfile::tempdir().unwrap();
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        for computer in [&home, &work] { computer.joins(dir.path()) }
        let folders = |list: &[(&str, bool)]| list.iter().map(|(name, open)| ((*name).to_owned(), *open)).collect::<Opened>();
        let turn = |computer: &mut Computer, at: i64, name: &str, open: bool| { TEST_CLOCK.set(Some(at)); set_opened(&mut computer.db, &folders(&[(name, open)])).unwrap() };
        let now = |computer: &Computer| opened(&computer.db, &Opened::new()).unwrap();
        // What was open on either before is open on both.
        opened(&home.db, &folders(&[("Reader", true), ("Reader/X", true)])).unwrap();
        opened(&work.db, &folders(&[("Reader", false), ("Reader/Y", true)])).unwrap();
        home.syncs(1);
        work.syncs(2);
        home.syncs(3);
        assert_eq!(now(&home), folders(&[("Reader", true), ("Reader/X", true), ("Reader/Y", true)]));
        assert_eq!(now(&home), now(&work));
        // Different folders do not get in each other's way, and the same one goes by the last time.
        turn(&mut home, 10, "Reader/X", false);
        turn(&mut home, 11, "Reader/Y", false);
        turn(&mut work, 12, "Reader/Y", true);
        turn(&mut work, 13, "Reader", false);
        home.syncs(14);
        assert!(work.syncs(15) && home.syncs(16) && !work.syncs(17));
        assert_eq!(now(&home), folders(&[("Reader", false), ("Reader/X", false), ("Reader/Y", true)]));
        assert_eq!(now(&home), now(&work));
        // A window that starts later does not undo it.
        assert_eq!(opened(&home.db, &folders(&[("Reader/X", true)])).unwrap(), now(&work));
    }

    #[test]
    fn a_folder_does_the_same_by_itself() {
        let dir = tempfile::tempdir().unwrap();
        let (mut home, mut work) = (Computer::new("home"), Computer::new("work"));
        home.follows(1, A);
        home.fetches(A, &["1", "2"]);
        assert_eq!(home.sync(5).unwrap(), Value::Null);
        home.joins(dir.path());
        work.joins(&dir.path().join(FOLDER));
        assert!(!home.syncs(BACKUP_EVERY));
        // The posts come along with the first backup.
        assert!(work.syncs(BACKUP_EVERY + 1));
        assert_eq!((work.list(), work.posts()), (home.list(), home.posts()));
        assert_eq!(work.sync(BACKUP_EVERY + 1).unwrap()["others"], json!([{"name":"home","at":BACKUP_EVERY}]));
        home.reads(BACKUP_EVERY + 2, "2");
        home.syncs(BACKUP_EVERY + 3);
        assert!(work.syncs(BACKUP_EVERY + 4));
        assert!(work.posts()[1].ends_with("read"));
        // Nothing to do: no file is written again.
        let folder = dir.path().join(FOLDER);
        home.syncs(BACKUP_EVERY + 5);
        let stamps = || { let mut all: Vec<_> = std::fs::read_dir(&folder).unwrap().flatten().map(|file| (file.file_name(), stamp(&file.path()))).collect(); all.sort(); all };
        let before = stamps();
        assert_eq!(before.len(), 4);
        assert!(!home.syncs(BACKUP_EVERY + 6) && !work.syncs(BACKUP_EVERY + 7));
        assert_eq!(stamps(), before);

        // Damaged, missing, or gone altogether: nothing is lost here.
        for (name, _) in before { std::fs::write(folder.join(name), "half a fi").unwrap() }
        assert!(!work.syncs(BACKUP_EVERY + 8));
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(work.sync(BACKUP_EVERY + 9).is_err());
        assert_eq!(work.list(), [A]);
        // Stopped, it does not look for the folder, but knows it to go on with. Meanwhile only that is not there.
        choose(&work.db, None).unwrap();
        let stopped = work.sync(BACKUP_EVERY + 10).unwrap();
        assert_eq!((&stopped["paused"], &stopped["folder"], work.list().len()), (&json!(true), &json!(folder), 1));
        assert!(choose(&work.db, Some(&folder)).is_err());
        assert_eq!(work.sync(BACKUP_EVERY + 11).unwrap()["paused"], true);
        std::fs::create_dir(&folder).unwrap();
        home.renames(BACKUP_EVERY + 12, A, "Later");
        home.syncs(BACKUP_EVERY + 13);
        work.joins(&folder);
        assert!(work.syncs(BACKUP_EVERY + 14) && work.sync(BACKUP_EVERY + 15).unwrap()["paused"].is_null());
        assert_eq!(work.list(), home.list());
    }

    #[test]
    fn takes_only_what_could_have_been_done_by_hand() {
        let mut home = Computer::new("home");
        let mut file = home.backup();
        let fact = |id: &str, url: &str| json!([["feed", id, "info", 5, json!([url, "", null, 1]).to_string()], ["feed", id, "on", 5, "1"]]);
        file["facts"] = json!([fact("file:///etc/passwd", "file:///etc/passwd"), fact(A, B), fact(C, C)].iter().flat_map(|facts| facts.as_array().unwrap().clone()).collect::<Vec<_>>());
        home.restores(&file);
        assert_eq!(home.list(), [C]);
        for (key, bad) in [("facts", json!([["feed", A, "on", i64::MAX, "1"]])), ("facts", json!([1])),
            ("posts", json!([{"source":C,"key":"1","url":"javascript:x()","title":"","text":"","at":1,"data":{},"full":null,"summary":null,"comments":null}]))] {
            let mut file = home.backup();
            file[key] = bad;
            assert!(news_backup::merge(&mut home.db, &mut home.shelf, &file).is_err());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keeps_a_backup_of_each_day_and_fewer_of_the_weeks_before() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join(LOCAL);
        let mut db = Connection::open_in_memory().unwrap();
        crate::news_store::initialize(&db).unwrap();
        let mut shelf = source_store::connect(dir.path()).unwrap();
        let day = 86_400_000;
        let start = 20_000 * day + day / 2;
        let mut back_up = |n: i64, theme: &str| keep(&mut db, &mut shelf, &json!({"onebox.theme": theme}), &folder, start + n).unwrap();
        back_up(0, "a");
        assert_eq!(kept(&folder).len(), 1);
        assert_eq!(news_backup::read(&kept(&folder)[0].1).unwrap()["window"]["onebox.theme"], "a");
        // Not again on the same day, and not when nothing changed.
        back_up(3_600_000, "b");
        back_up(day, "a");
        assert_eq!(kept(&folder).len(), 1);
        std::fs::write(folder.join("mine.onebox-backup"), "x").unwrap();
        for n in 2..=60 { back_up(n * day, &n.to_string()) }
        let days: Vec<_> = kept(&folder).into_iter().map(|(day, _)| day).collect();
        assert_eq!(days.len(), DAYS + WEEKS, "{days:?}");
        assert!(folder.join("mine.onebox-backup").exists());
        assert_eq!(news_backup::read(&kept(&folder)[0].1).unwrap()["window"]["onebox.theme"], "60");
        // One that was removed by hand is made again.
        std::fs::remove_dir_all(&folder).unwrap();
        back_up(60 * day + 1, "60");
        assert_eq!(kept(&folder).len(), 1);
    }

    #[test]
    fn knows_the_computer_it_runs_on() {
        assert!(machine().id.len() == 12 && machine().id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(!machine().name.is_empty());
    }
}
