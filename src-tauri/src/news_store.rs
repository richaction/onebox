//! Durable daily briefs. This database is deliberately outside the size-limited Research cache.
use rusqlite::{params, Connection, OptionalExtension, Result, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Manager, Webview};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Request {
    Open {
        legacy: Vec<Value>,
        since: i64,
    },
    Save {
        edition: Value,
    },
    Annotate {
        slot: i64,
        fetched: i64,
        changes: Vec<Change>,
    },
    RemoveQuote {
        url: String,
    },
    Load {
        slot: i64,
    },
    Search {
        query: String,
    },
    // The briefs of X posts. They share no stories, so each is one document.
    XOpen,
    XLoad {
        slot: i64,
    },
    XSave {
        brief: Value,
    },
    XAccounts {
        accounts: Vec<Account>,
    },
    XSearch {
        query: String,
    },
    /// What each account gave to one brief.
    XRecord {
        record: Value,
    },
    /// A weekly review of the accounts.
    XReview {
        review: Value,
    },
    /// Whom the reader follows on X, with the last scores. One document, replaced as a whole.
    XFollowing {
        following: Value,
    },
}

/// An account the reader added, removed or rated. Unset fields are left to the built-in list.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    handle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    following: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weight: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    followers: Option<i64>,
    /// `ai` for a change the app made by itself, `manual` for the reader's.
    #[serde(skip_serializing_if = "Option::is_none")]
    by: Option<String>,
    /// The app's own share of the weight.
    #[serde(skip_serializing_if = "Option::is_none")]
    auto: Option<f64>,
    /// When the trial of a new account ends.
    #[serde(skip_serializing_if = "Option::is_none")]
    trial: Option<i64>,
    updated: i64,
}

#[derive(Deserialize)]
pub struct Change {
    position: i64,
    metadata: Value,
}

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS editions(
            slot INTEGER PRIMARY KEY, fetched INTEGER NOT NULL, metadata TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS articles(
            id INTEGER PRIMARY KEY, feed TEXT NOT NULL, external_id TEXT NOT NULL,
            UNIQUE(feed,external_id)
        );
        CREATE TABLE IF NOT EXISTS versions(
            id INTEGER PRIMARY KEY, article INTEGER NOT NULL REFERENCES articles,
            url TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS by_article ON versions(article);
        CREATE TABLE IF NOT EXISTS stories(
            slot INTEGER NOT NULL REFERENCES editions ON DELETE CASCADE,
            position INTEGER NOT NULL, extra INTEGER NOT NULL, metadata TEXT NOT NULL,
            PRIMARY KEY(slot,position)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS appearances(
            slot INTEGER NOT NULL, position INTEGER NOT NULL, seq INTEGER NOT NULL,
            version INTEGER NOT NULL REFERENCES versions, rank INTEGER NOT NULL, metrics TEXT NOT NULL,
            PRIMARY KEY(slot,position,seq),
            FOREIGN KEY(slot,position) REFERENCES stories ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS by_version ON appearances(version,slot);
        CREATE INDEX IF NOT EXISTS by_quote ON stories(json_extract(metadata,'$.quote.url'))
            WHERE json_extract(metadata,'$.quote.url') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS x_briefs(slot INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS x_accounts(
            handle TEXT PRIMARY KEY COLLATE NOCASE, following INTEGER, weight REAL,
            name TEXT, followers INTEGER, updated INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS x_records(slot INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS x_reviews(at INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS x_following(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);")?;
    let known = db.prepare("SELECT name FROM pragma_table_info('x_accounts')")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
    for (name, kind) in [("by", "TEXT"), ("auto", "REAL"), ("trial", "INTEGER")] {
        if !known.iter().any(|column| column == name) {
            db.execute_batch(&format!("ALTER TABLE x_accounts ADD COLUMN \"{name}\" {kind}"))?;
        }
    }
    Ok(())
}

/// The newest documents of one table, each under its time.
pub(crate) fn documents(db: &Connection, table: &str, since: i64) -> Result<Vec<Value>> {
    let key = if table == "x_records" { "slot" } else { "at" };
    db.prepare(&format!("SELECT data FROM {table} WHERE {key}>=? ORDER BY {key} DESC"))?
        .query_map([since], |r| r.get::<_, String>(0))?
        .map(|row| row.and_then(decode))
        .collect()
}

pub(crate) fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}
pub(crate) fn decode(text: String) -> Result<Value> {
    serde_json::from_str(&text).map_err(|_| invalid())
}

fn version(tx: &Transaction, row: &mut Value) -> Result<i64> {
    let data = row.as_object_mut().ok_or_else(invalid)?;
    let mut take = |key| data.remove(key).ok_or_else(invalid);
    let (feed, url, title, summary) = (
        take("feed")?,
        take("url")?,
        take("title")?,
        take("summary")?,
    );
    let feed = feed.as_str().ok_or_else(invalid)?;
    let url = url.as_str().ok_or_else(invalid)?;
    let title = title.as_str().ok_or_else(invalid)?;
    let summary = summary.as_str().ok_or_else(invalid)?;
    // Identity belongs to the adapter. A changed handle or slug only changes the URL.
    let external_id = take("externalId")?;
    let id = external_id.as_str().ok_or_else(invalid)?;
    if feed.is_empty()
        || feed.len() > 48
        || !feed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
        || id.trim().is_empty()
        || id.len() > 1024
        || id.chars().any(char::is_control)
        || !url.starts_with("https://")
    {
        return Err(invalid());
    }
    tx.prepare_cached("INSERT OR IGNORE INTO articles(feed,external_id) VALUES(?,?)")?
        .execute([feed, id])?;
    let article: i64 = tx
        .prepare_cached("SELECT id FROM articles WHERE feed=? AND external_id=?")?
        .query_row([feed, id], |r| r.get(0))?;
    // Keep corrected headlines without changing earlier editions.
    let previous = tx
        .prepare_cached(
            "SELECT id FROM versions WHERE article=? AND url=? AND title=? AND summary=?",
        )?
        .query_row(params![article, url, title, summary], |r| r.get(0))
        .optional()?;
    if let Some(id) = previous {
        return Ok(id);
    }
    tx.prepare_cached("INSERT INTO versions(article,url,title,summary) VALUES(?,?,?,?)")?
        .execute(params![article, url, title, summary])?;
    Ok(tx.last_insert_rowid())
}

pub(crate) fn store(tx: &Transaction, mut edition: Value, migration: bool) -> Result<()> {
    let slot = edition["slot"].as_i64().ok_or_else(invalid)?;
    let fetched = edition["fetched"].as_i64().ok_or_else(invalid)?;
    let old: Option<i64> = tx
        .query_row("SELECT fetched FROM editions WHERE slot=?", [slot], |r| {
            r.get(0)
        })
        .optional()?;
    if old.is_some_and(|previous| migration || previous > fetched) {
        return Ok(());
    }
    let data = edition.as_object_mut().ok_or_else(invalid)?;
    let combined = data.remove("stories").ok_or_else(invalid)?;
    let extras = data.remove("extra").unwrap_or_else(|| json!([]));
    let combined = combined.as_array().ok_or_else(invalid)?;
    let extras = extras.as_array().ok_or_else(invalid)?;
    tx.execute("DELETE FROM editions WHERE slot=?", [slot])?;
    tx.execute(
        "INSERT INTO editions VALUES(?,?,?)",
        params![slot, fetched, edition.to_string()],
    )?;
    let mut save_story = tx.prepare_cached("INSERT INTO stories VALUES(?,?,?,?)")?;
    let mut save_row = tx.prepare_cached("INSERT INTO appearances VALUES(?,?,?,?,?,?)")?;
    for (position, story) in combined.iter().chain(extras).enumerate() {
        let mut meta = story.as_object().ok_or_else(invalid)?.clone();
        let mut rows = meta.remove("listings").ok_or_else(invalid)?;
        let rows = rows
            .as_array_mut()
            .filter(|r| !r.is_empty())
            .ok_or_else(invalid)?;
        save_story.execute(params![
            slot,
            position as i64,
            position >= combined.len(),
            Value::Object(meta).to_string()
        ])?;
        for (seq, row) in rows.iter_mut().enumerate() {
            let version = version(tx, row)?;
            let rank = row["rank"].as_i64().ok_or_else(invalid)?;
            row.as_object_mut().unwrap().remove("rank");
            save_row.execute(params![
                slot,
                position as i64,
                seq as i64,
                version,
                rank,
                row.to_string()
            ])?;
        }
    }
    Ok(())
}

pub(crate) fn load(db: &Connection, slot: i64) -> Result<Value> {
    let mut edition = decode(db.query_row(
        "SELECT metadata FROM editions WHERE slot=?",
        [slot],
        |r| r.get(0),
    )?)?;
    let mut combined = vec![];
    let mut extras = vec![];
    let mut query = db.prepare_cached(
        "SELECT s.position,s.extra,s.metadata,a.feed,v.url,v.title,v.summary,p.rank,p.metrics,a.external_id
        FROM stories s JOIN appearances p USING(slot,position)
        JOIN versions v ON v.id=p.version JOIN articles a ON a.id=v.article
        WHERE s.slot=? ORDER BY s.position,p.seq",
    )?;
    let mut rows = query.query([slot])?;
    let mut last = None;
    while let Some(r) = rows.next()? {
        let pos = r.get::<_, i64>(0)?;
        let stories = if r.get::<_, bool>(1)? {
            &mut extras
        } else {
            &mut combined
        };
        if last != Some(pos) {
            let mut story = decode(r.get(2)?)?;
            story["listings"] = json!([]);
            stories.push(story);
            last = Some(pos);
        }
        let mut listing = decode(r.get(8)?)?;
        for (idx, name) in ["feed", "url", "title", "summary"].iter().enumerate() {
            listing[*name] = Value::String(r.get(3 + idx)?);
        }
        listing["externalId"] = Value::String(r.get(9)?);
        listing["rank"] = json!(r.get::<_, i64>(7)?);
        stories.last_mut().ok_or_else(invalid)?["listings"]
            .as_array_mut()
            .ok_or_else(invalid)?
            .push(listing);
    }
    edition["stories"] = Value::Array(combined);
    edition["extra"] = Value::Array(extras);
    Ok(edition)
}

pub(crate) fn accounts(db: &Connection) -> Result<Vec<Account>> {
    db.prepare("SELECT handle,following,weight,name,followers,updated,\"by\",auto,trial FROM x_accounts ORDER BY updated,rowid")?
        .query_map([], |r| {
            Ok(Account {
                handle: r.get(0)?,
                following: r.get(1)?,
                weight: r.get(2)?,
                name: r.get(3)?,
                followers: r.get(4)?,
                updated: r.get(5)?,
                by: r.get(6)?,
                auto: r.get(7)?,
                trial: r.get(8)?,
            })
        })?
        .collect()
}

pub(crate) fn save_accounts(tx: &Transaction, accounts: Vec<Account>) -> Result<usize> {
    let mut changed = 0;
    for row in accounts {
        if row.handle.is_empty()
            || row.handle.len() > 15
            || !row.handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(invalid());
        }
        // An older copy never overwrites a newer change.
        changed += tx
            .prepare_cached(
                "INSERT INTO x_accounts(handle,following,weight,name,followers,updated,\"by\",auto,trial) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(handle) DO UPDATE SET
                handle=excluded.handle,following=excluded.following,weight=excluded.weight,
                name=excluded.name,followers=excluded.followers,updated=excluded.updated,
                \"by\"=excluded.\"by\",auto=excluded.auto,trial=excluded.trial
                WHERE excluded.updated>=x_accounts.updated",
            )?
            .execute(params![row.handle, row.following, row.weight, row.name, row.followers, row.updated, row.by, row.auto, row.trial])?;
    }
    Ok(changed)
}

pub(crate) fn connect(dir: &std::path::Path) -> std::result::Result<Connection, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("news.sqlite3")).map_err(|e| e.to_string())?;
    initialize(&db).map_err(|e| e.to_string())?;
    Ok(db)
}

pub(crate) fn load_x(db: &Connection, slot: i64) -> Result<Value> {
    decode(db.query_row("SELECT data FROM x_briefs WHERE slot=?", [slot], |r| {
        r.get(0)
    })?)
}

pub(crate) fn following(db: &Connection) -> Result<Value> {
    db.query_row("SELECT data FROM x_following", [], |r| r.get::<_, String>(0)).optional()?.map_or(Ok(Value::Null), decode)
}

pub(crate) fn save_following(db: &Connection, following: &Value) -> Result<()> {
    if !following["at"].is_i64() || !following["accounts"].is_array() {
        return Err(invalid());
    }
    db.execute("INSERT OR REPLACE INTO x_following VALUES(1,?)", [following.to_string()])?;
    Ok(())
}

pub(crate) fn execute(db: &mut Connection, request: Request) -> Result<Value> {
    match request {
        Request::Open { legacy, since } => {
            let tx = db.transaction()?;
            for edition in legacy {
                store(&tx, edition, true)?;
            }
            let slots = tx
                .prepare("SELECT slot FROM editions ORDER BY slot DESC")?
                .query_map([], |row| row.get::<_, i64>(0))?
                .collect::<Result<Vec<_>>>()?;
            let recent = slots
                .iter()
                .take(21)
                .enumerate()
                .take_while(|(i, slot)| *i == 0 || **slot > since)
                .map(|(_, slot)| load(&tx, *slot))
                .collect::<Result<Vec<_>>>()?;
            tx.commit()?;
            return Ok(json!({"slots":slots,"recent":recent}));
        }
        Request::Save { edition } => {
            let tx = db.transaction()?;
            store(&tx, edition, false)?;
            tx.commit()?;
        }
        Request::Annotate {
            slot,
            fetched,
            changes,
        } => {
            // GPT finishes a few rows at a time. Do not rewrite the whole board,
            // or attach a late answer to a replacement at the same rank.
            let tx = db.transaction()?;
            for change in changes {
                tx.prepare_cached(
                    "UPDATE stories SET metadata=? WHERE slot=? AND position=?
                    AND EXISTS(SELECT 1 FROM editions WHERE slot=? AND fetched=?)",
                )?
                .execute(params![
                    change.metadata.to_string(),
                    slot,
                    change.position,
                    slot,
                    fetched
                ])?;
            }
            tx.commit()?;
        }
        Request::RemoveQuote { url } => {
            db.execute(
                "UPDATE stories SET metadata=json_remove(metadata,'$.quote')
                WHERE json_extract(metadata,'$.quote.url')=?",
                [url],
            )?;
        }
        Request::Load { slot } => {
            let tx = db.transaction()?;
            let result = load(&tx, slot)?;
            tx.commit()?;
            return Ok(result);
        }
        Request::Search { query } => {
            let mut statement = db.prepare(
                "SELECT DISTINCT s.slot FROM stories s
                JOIN appearances p USING(slot,position) JOIN versions v ON v.id=p.version
                WHERE instr(lower(v.title),lower(?1)) OR instr(lower(v.summary),lower(?1))
                  OR instr(lower(json_extract(s.metadata,'$.digest.title')),lower(?1))
                  OR instr(lower(json_extract(s.metadata,'$.digest.summary')),lower(?1))
                  OR instr(lower(json_extract(s.metadata,'$.analysis')),lower(?1))
                  OR instr(lower(json_extract(s.metadata,'$.translation')),lower(?1))
                  OR instr(lower(json_extract(s.metadata,'$.quote.text')),lower(?1))
                ORDER BY s.slot DESC",
            )?;
            let slots = statement
                .query_map([query], |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>>>()?;
            return Ok(json!(slots));
        }
        Request::XOpen => {
            let slots = db
                .prepare("SELECT slot FROM x_briefs ORDER BY slot DESC")?
                .query_map([], |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>>>()?;
            // Two days of briefs tell which posts and topics were already shown.
            let recent = slots
                .iter()
                .take(6)
                .map(|slot| load_x(db, *slot))
                .collect::<Result<Vec<_>>>()?;
            let accounts = accounts(db)?;
            // Five weeks of records cover a review and the one before it.
            let newest = db.query_row("SELECT max(slot) FROM x_records", [], |r| r.get::<_, Option<i64>>(0))?.unwrap_or(0);
            let records = documents(db, "x_records", newest - 35 * 86_400_000)?;
            let mut reviews = documents(db, "x_reviews", 0)?;
            reviews.truncate(20);
            return Ok(json!({"slots":slots,"recent":recent,"accounts":accounts,"records":records,"reviews":reviews,"following":following(db)?}));
        }
        Request::XAccounts { accounts } => {
            let tx = db.transaction()?;
            save_accounts(&tx, accounts)?;
            tx.commit()?;
        }
        Request::XRecord { record } => {
            let slot = record["slot"].as_i64().filter(|_| record["accounts"].is_object()).ok_or_else(invalid)?;
            db.execute("INSERT OR REPLACE INTO x_records VALUES(?,?)", params![slot, record.to_string()])?;
        }
        Request::XReview { review } => {
            let at = review["at"].as_i64().filter(|_| review["scores"].is_array()).ok_or_else(invalid)?;
            db.execute("INSERT OR REPLACE INTO x_reviews VALUES(?,?)", params![at, review.to_string()])?;
        }
        Request::XFollowing { following } => save_following(db, &following)?,
        Request::XSearch { query } => {
            // Search what is shown, not the field names, links and counts around it.
            let mut statement = db.prepare(
                "SELECT slot, value, part FROM (
                SELECT b.slot, i.value, 0 part, i.key FROM x_briefs b, json_each(b.data,'$.items') i
                WHERE instr(lower(concat_ws(char(10), i.value->>'title', i.value->>'overview', i.value->>'points',
                    i.value->>'reason', i.value->>'action')), lower(?1))
                  OR EXISTS(SELECT 1 FROM json_each(i.value,'$.posts') p WHERE instr(lower(concat_ws(char(10),
                    p.value->>'name', '@' || (p.value->>'handle'), p.value->>'text')), lower(?1)))
                UNION ALL
                SELECT b.slot, i.value, 1, i.key FROM x_briefs b, json_each(b.data,'$.mine.items') i
                WHERE instr(lower(concat_ws(char(10), i.value->>'summary', i.value->>'points', i.value->>'$.post.name',
                    '@' || (i.value->>'$.post.handle'), i.value->>'$.post.text')), lower(?1)))
                ORDER BY slot DESC, part, key LIMIT 200",
            )?;
            let mut found: Vec<Value> = Vec::new();
            let mut rows = statement.query([query])?;
            while let Some(row) = rows.next()? {
                let slot: i64 = row.get(0)?;
                if found.last().is_none_or(|group| group["slot"] != slot) {
                    found.push(json!({"slot":slot,"items":[],"mine":[]}));
                }
                let item = decode(row.get(1)?)?;
                let part = if row.get::<_, i64>(2)? == 1 { "mine" } else { "items" };
                found.last_mut().and_then(|group| group[part].as_array_mut()).ok_or_else(invalid)?.push(item);
            }
            return Ok(json!(found));
        }
        Request::XLoad { slot } => return load_x(db, slot),
        Request::XSave { brief } => {
            let slot = brief["slot"].as_i64().ok_or_else(invalid)?;
            if !brief["items"].is_array() {
                return Err(invalid());
            }
            db.execute(
                "INSERT OR REPLACE INTO x_briefs VALUES(?,?)",
                params![slot, brief.to_string()],
            )?;
        }
    }
    Ok(Value::Null)
}

#[tauri::command]
pub async fn news_store(webview: Webview, request: Request) -> std::result::Result<Value, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        execute(&mut connect(&dir)?, request).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edition(slot: i64) -> Value {
        json!({"slot":slot,"fetched":slot+10,"missing":[],"candidates":{"x":1,"zhihu":2},
        "stories":[{"heat":3,"update":false,"digest":null,"listings":[
            {"feed":"x","externalId":"2134985990234075494","url":"https://x.com/test/status/2134985990234075494","title":"AI 新品","summary":"发布","published":101,"likes":slot,"rank":2},
            {"feed":"zhihu","externalId":"33","url":"https://www.zhihu.com/question/33","title":"新发布","summary":"","answers":90,"rank":3}
        ]}],"extra":[{"heat":1,"update":true,"listings":[
            {"feed":"zhihu","externalId":"88","url":"https://www.zhihu.com/question/88","title":"热度","summary":"另一个事件","rank":88}
        ]}]})
    }

    #[test]
    fn upgrades_older_accounts_and_keeps_records_and_reviews() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE x_accounts(handle TEXT PRIMARY KEY COLLATE NOCASE, following INTEGER, weight REAL,
            name TEXT, followers INTEGER, updated INTEGER NOT NULL);
            INSERT INTO x_accounts VALUES('old',1,2.0,NULL,NULL,1);").unwrap();
        initialize(&db).unwrap();
        initialize(&db).unwrap();
        let mut send = |request: Value| execute(&mut db, serde_json::from_value(request).unwrap());
        send(json!({"action":"xAccounts","accounts":[{"handle":"fresh","following":true,"by":"ai","auto":1.0,"trial":9,"updated":2}]})).unwrap();
        let day = 86_400_000_i64;
        for slot in [1, 40 * day, 41 * day] {
            send(json!({"action":"xRecord","record":{"slot":slot,"accounts":{}}})).unwrap();
        }
        send(json!({"action":"xReview","review":{"at":5,"scores":[]}})).unwrap();
        assert!(send(json!({"action":"xRecord","record":{"slot":1}})).is_err());
        let open = send(json!({"action":"xOpen"})).unwrap();
        assert_eq!(open["accounts"], json!([{"handle":"old","following":true,"weight":2.0,"updated":1},
            {"handle":"fresh","following":true,"by":"ai","auto":1.0,"trial":9,"updated":2}]));
        assert_eq!(open["records"].as_array().unwrap().len(), 2);
        assert_eq!(open["reviews"][0]["at"], 5);
    }

    #[test]
    fn keeps_x_briefs_apart_from_the_boards() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        for (slot, title) in [(1, "a"), (2, "b"), (3, "c"), (4, "d"), (5, "f"), (6, "g"), (7, "d"), (7, "e")] {
            let brief = json!({"slot":slot,"items":[{"title":title}]});
            execute(&mut db, Request::XSave { brief }).unwrap();
        }
        assert!(execute(&mut db, Request::XSave { brief: json!({"slot":8}) }).is_err());
        let open = execute(&mut db, Request::XOpen).unwrap();
        assert_eq!(open["slots"], json!([7, 6, 5, 4, 3, 2, 1]));
        assert_eq!(open["recent"].as_array().unwrap().len(), 6);
        assert_eq!(open["recent"][0]["items"][0]["title"], "e");
        let first = execute(&mut db, Request::XLoad { slot: 1 }).unwrap();
        assert_eq!(first["items"][0]["title"], "a");
    }

    #[test]
    fn searches_the_shown_text_of_x_briefs() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let item = |title: &str, handle: &str| json!({"title":title,"overview":"概述","points":["要点一"],"reason":"","action":"",
            "posts":[{"name":"某人","handle":handle,"text":"Original TEXT","likes":7,"url":"https://x.com/a/status/9"}]});
        for (slot, items) in [(1, json!([item("开源编辑器", "dotey"), item("模型发布", "OpenAI")])), (2, json!([item("编辑器更新", "theo")]))] {
            execute(&mut db, Request::XSave { brief: json!({"slot":slot,"items":items}) }).unwrap();
        }
        let mut find = |query: &str| {
            let found = execute(&mut db, Request::XSearch { query: query.into() }).unwrap();
            found.as_array().unwrap().iter().map(|group| (group["slot"].as_i64().unwrap(), group["items"].as_array().unwrap().len())).collect::<Vec<_>>()
        };
        assert_eq!(find("编辑器"), [(2, 1), (1, 1)]);
        assert_eq!(find("@openai"), [(1, 1)]);
        assert_eq!(find("original text"), [(2, 1), (1, 2)]);
        assert_eq!(find("要点一"), [(2, 1), (1, 2)]);
        assert_eq!(find("likes"), []);
        assert_eq!(find("%"), []);
    }

    #[test]
    fn keeps_the_following_list_and_finds_its_posts() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut send = |request: Value| execute(&mut db, serde_json::from_value(request).unwrap());
        assert_eq!(send(json!({"action":"xOpen"})).unwrap()["following"], Value::Null);
        assert!(send(json!({"action":"xFollowing","following":{"accounts":[]}})).is_err());
        for at in 1..=2 {
            send(json!({"action":"xFollowing","following":{"at":at,"me":"me","accounts":[{"handle":"dotey"}]}})).unwrap();
        }
        assert_eq!(send(json!({"action":"xOpen"})).unwrap()["following"]["at"], 2);
        send(json!({"action":"xSave","brief":{"slot":5,"items":[{"title":"编译器","posts":[]}],
            "mine":{"items":[{"summary":"讲编译器的长文","post":{"name":"宝玉","handle":"dotey","text":"original words"}}]}}})).unwrap();
        let found = send(json!({"action":"xSearch","query":"编译器"})).unwrap();
        assert_eq!((found[0]["items"].as_array().unwrap().len(), found[0]["mine"].as_array().unwrap().len()), (1, 1));
        for query in ["ORIGINAL", "@dotey", "宝玉"] {
            let found = send(json!({"action":"xSearch","query":query})).unwrap();
            assert_eq!(found[0]["items"], json!([]));
            assert_eq!(found[0]["mine"][0]["summary"], "讲编译器的长文");
        }
    }

    #[test]
    fn keeps_x_accounts_with_removals_and_the_newest_change() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut save = |rows: Value| {
            let request = json!({"action":"xAccounts","accounts":rows});
            execute(&mut db, serde_json::from_value(request).unwrap()).map(|_| ())
        };
        save(json!([{"handle":"Dotey","following":true,"name":"宝玉","followers":278687,"updated":5},
            {"handle":"theo","following":false,"updated":6}])).unwrap();
        save(json!([{"handle":"dotey","following":true,"weight":-1,"name":"宝玉","followers":278687,"updated":9}])).unwrap();
        save(json!([{"handle":"dotey","following":false,"updated":2}])).unwrap();
        assert!(save(json!([{"handle":"a/b","updated":9}])).is_err());
        let open = execute(&mut db, Request::XOpen).unwrap();
        assert_eq!(open["accounts"], json!([{"handle":"theo","following":false,"updated":6},
            {"handle":"dotey","following":true,"weight":-1.0,"name":"宝玉","followers":278687,"updated":9}]));
    }

    #[test]
    fn archive_survives_reopen_and_preserves_old_ranks_and_text() {
        let dir = std::env::temp_dir().join(format!("onebox-news-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("news.sqlite3");
        {
            let mut db = Connection::open(&path).unwrap();
            initialize(&db).unwrap();
            execute(
                &mut db,
                Request::Open {
                    legacy: (1..=30).map(edition).collect(),
                    since: 0,
                },
            )
            .unwrap();
            let mut changed = edition(30);
            changed["stories"][0]["listings"][0]["title"] = json!("更新");
            execute(&mut db, Request::Save { edition: changed }).unwrap();
        }
        let mut db = Connection::open(&path).unwrap();
        initialize(&db).unwrap();
        let open = execute(
            &mut db,
            Request::Open {
                legacy: vec![edition(30)],
                since: 9,
            },
        )
        .unwrap();
        assert_eq!(open["slots"].as_array().unwrap().len(), 30);
        assert_eq!(open["recent"].as_array().unwrap().len(), 21);
        assert_eq!(load(&db, 1).unwrap(), edition(1));
        assert_eq!(
            load(&db, 30).unwrap()["stories"][0]["listings"][0]["title"],
            "更新"
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM articles", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM versions", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            4
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn opaque_ids_are_scoped_by_feed_and_metrics_can_vary() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        for slot in 1..=2 {
            let mut snapshot = edition(slot);
            for (i, feed) in ["forum", "photo-2"].iter().enumerate() {
                let row = &mut snapshot["stories"][0]["listings"][i];
                row["feed"] = json!(feed);
                row["externalId"] = json!("t3:Ab_c90");
                row["url"] = json!(format!("https://{feed}.example/topics/slug-{slot}"));
                row["votes"] = json!({"up":slot,"down":0});
            }
            execute(
                &mut db,
                Request::Save {
                    edition: snapshot.clone(),
                },
            )
            .unwrap();
            assert_eq!(load(&db, slot).unwrap(), snapshot);
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM articles WHERE external_id='t3:Ab_c90'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
    }

    #[test]
    fn atomic_refresh_and_incremental_annotations() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        execute(
            &mut db,
            Request::Save {
                edition: edition(1),
            },
        )
        .unwrap();
        let mut bad = edition(1);
        bad["extra"][0]["listings"] = json!([]);
        assert!(execute(&mut db, Request::Save { edition: bad }).is_err());
        assert_eq!(load(&db, 1).unwrap(), edition(1));
        let update = |fetched| Request::Annotate {
            slot: 1,
            fetched,
            changes: vec![Change {
                position: 1,
                metadata: json!({
            "heat":1,"update":true,"digest":{"title":"分析","summary":"天气详情","source":""},
            "quote":{"url":"https://x.com/a/status/5","text":"摘录"}}),
            }],
        };
        execute(&mut db, update(10)).unwrap();
        assert_eq!(load(&db, 1).unwrap(), edition(1));
        execute(&mut db, update(11)).unwrap();
        for query in ["ai", "天气", "摘录", "另一个"] {
            assert_eq!(
                execute(
                    &mut db,
                    Request::Search {
                        query: query.into()
                    }
                )
                .unwrap(),
                json!([1])
            );
        }
        execute(
            &mut db,
            Request::RemoveQuote {
                url: "https://x.com/a/status/5".into(),
            },
        )
        .unwrap();
        let loaded = load(&db, 1).unwrap();
        assert!(loaded["extra"][0].get("quote").is_none());
        assert_eq!(loaded["extra"][0]["digest"]["title"], "分析");
    }
}
