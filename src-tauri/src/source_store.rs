//! Local cache for Search Sources. Never put this file in a document or the app bundle.
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use tauri::{Manager, Webview};

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Media {
    Image {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        animated: Option<bool>,
    },
    // Deliberately omit signed playback URLs.
    Video {
        index: u8,
        poster: Option<String>,
        page: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        animated: Option<bool>,
    },
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub struct Item {
    #[serde(rename = "matchedQuery", skip_serializing)]
    matched_query: Option<String>,
    site: String,
    // Only public numeric counters from the provider adapter, never raw result payloads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    metrics: Option<std::collections::BTreeMap<String, serde_json::Number>>,
    title: String,
    href: String,
    excerpt: String,
    #[serde(default)]
    truncated: bool,
    #[serde(rename = "publishedAt")]
    published_at: Option<String>,
    translation: Option<String>,
    #[serde(rename = "translationEngine")]
    translation_engine: Option<String>,
    media: Option<Vec<Media>>,
}

#[derive(Deserialize, Clone)]
pub struct Record {
    id: String,
    created: i64,
    searches: Vec<String>,
    item: Item,
}

#[derive(Deserialize)]
pub struct Search {
    query: String,
    sites: Vec<String>,
    link: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum Request {
    Save {
        rows: Vec<Record>,
    },
    Load {
        search: Search,
        offset: u32,
        limit: u32,
    },
    Missing {
        search: Search,
    },
    Published {
        permalink: String,
        timestamp: String,
    },
    Clear {
        search: Option<Search>,
    },
    Dismiss {
        term: String,
        rows: Vec<Key>,
        hidden: bool,
    },
    Sort {
        term: String,
        rows: Vec<Key>,
    },
}

#[derive(Deserialize)]
pub struct Key {
    permalink: String,
    site: String,
    // What the hit is about, for Sort. Empty means irrelevant to the keyword.
    #[serde(default)]
    label: String,
}

#[derive(Serialize)]
pub struct Batch {
    items: Vec<Item>,
    dismissed: Vec<String>,
    senses: std::collections::BTreeMap<String, String>,
    remembered: u32,
    scanned: usize,
    more: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Reply {
    Results(Batch),
    Missing(Vec<String>),
}

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("PRAGMA foreign_keys = ON;")?;
    let version = |db: &Connection| db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0));
    if version(db)? >= 7 {
        return Ok(());
    }
    // Another connection may upgrade the database while this one waits for the lock,
    // so read the version again and apply every step in the same transaction.
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let version = version(&tx)?;
    if version == 0 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY, permalink TEXT NOT NULL UNIQUE, site TEXT NOT NULL,
                title TEXT NOT NULL, href TEXT NOT NULL, excerpt TEXT NOT NULL,
                truncated INTEGER NOT NULL, translation TEXT, media TEXT,
                created INTEGER NOT NULL, updated INTEGER NOT NULL, published_at TEXT
             );
             CREATE TABLE IF NOT EXISTS searches (
                term TEXT NOT NULL, post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                PRIMARY KEY(term, post)
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS by_post ON searches(post);
             CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
                title, excerpt, translation, content='posts', content_rowid='id', tokenize='trigram'
             );
             CREATE TRIGGER IF NOT EXISTS posts_insert AFTER INSERT ON posts BEGIN
                INSERT INTO posts_fts(rowid,title,excerpt,translation)
                VALUES(new.id,new.title,new.excerpt,new.translation);
             END;
             CREATE TRIGGER IF NOT EXISTS posts_delete AFTER DELETE ON posts BEGIN
                INSERT INTO posts_fts(posts_fts,rowid,title,excerpt,translation)
                VALUES('delete',old.id,old.title,old.excerpt,old.translation);
             END;
             CREATE TRIGGER IF NOT EXISTS posts_update AFTER UPDATE ON posts
             WHEN old.title != new.title OR old.excerpt != new.excerpt OR old.translation IS NOT new.translation BEGIN
                INSERT INTO posts_fts(posts_fts,rowid,title,excerpt,translation)
                VALUES('delete',old.id,old.title,old.excerpt,old.translation);
                INSERT INTO posts_fts(rowid,title,excerpt,translation)
                VALUES(new.id,new.title,new.excerpt,new.translation);
             END;
             PRAGMA user_version = 2;"
        )?;
    } else if version == 1 {
        tx.execute_batch(
            "ALTER TABLE posts ADD COLUMN published_at TEXT;
             PRAGMA user_version = 2;",
        )?;
    }
    if version < 3 {
        tx.execute_batch(
            "ALTER TABLE posts ADD COLUMN translation_engine TEXT;
             PRAGMA user_version = 3;",
        )?;
    }
    if version < 4 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS dismissed (
                term TEXT NOT NULL, permalink TEXT NOT NULL, site TEXT NOT NULL,
                PRIMARY KEY(term, permalink)
             ) WITHOUT ROWID;
             PRAGMA user_version = 4;",
        )?;
    }
    if version < 5 {
        tx.execute_batch(
            "ALTER TABLE searches ADD COLUMN matched_query TEXT;
             PRAGMA user_version = 5;",
        )?;
    }
    if version < 6 {
        tx.execute_batch("ALTER TABLE posts ADD COLUMN metrics TEXT; PRAGMA user_version = 6;")?;
    }
    if version < 7 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS senses (
                term TEXT NOT NULL, permalink TEXT NOT NULL, site TEXT NOT NULL, label TEXT NOT NULL,
                PRIMARY KEY(term, permalink)
             ) WITHOUT ROWID;
             PRAGMA user_version = 7;",
        )?;
    }
    tx.commit()
}

fn item(row: &rusqlite::Row<'_>) -> Result<Item> {
    let media: Option<String> = row.get("media")?;
    Ok(Item {
        matched_query: None,
        site: row.get("site")?,
        metrics: row.get::<_, Option<String>>("metrics")?
            .map(|text| serde_json::from_str(&text)).transpose()
            .map_err(|_| rusqlite::Error::InvalidQuery)?,
        title: row.get("title")?,
        href: row.get("href")?,
        excerpt: row.get("excerpt")?,
        truncated: row.get("truncated")?,
        published_at: row.get("published_at")?,
        translation: row.get("translation")?,
        translation_engine: row.get("translation_engine")?,
        media: media
            .map(|json| serde_json::from_str(&json))
            .transpose()
            .map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    row.as_ref().column_index("media").unwrap_or(0),
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?,
    })
}

// Limit growth of the rebuildable cache, including the FTS index. SQLite
// reuses free pages after a manual clear and never shrinks an existing DB
// by discarding rows. Set the limit only on save, so clear stays available.
fn limit_cache(db: &Connection, bytes: i64) -> Result<()> {
    let page_size: i64 = db.pragma_query_value(None, "page_size", |row| row.get(0))?;
    let _: i64 = db.query_row(
        &format!("PRAGMA max_page_count={}", (bytes / page_size).max(1)), [], |row| row.get(0)
    )?;
    Ok(())
}

fn save(db: &mut Connection, rows: Vec<Record>) -> Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for Record {
        id,
        created,
        searches,
        item: mut incoming,
    } in rows
    {
        // A platform phrase belongs to a (question, post) pair, not the shared post.
        let matched_query = incoming.matched_query.take();
        let old = tx
            .prepare_cached("SELECT * FROM posts WHERE permalink=?")?
            .query_row([&id], |row| Ok((row.get::<_, i64>("id")?, item(row)?)))
            .optional()?;
        let mut post = None;
        if let Some((pk, previous)) = old {
            // A snippet may start with the author or a mid-article match.
            // Only another complete body may replace cached full text.
            if incoming.truncated && !previous.truncated && !previous.excerpt.is_empty() {
                incoming.excerpt.clone_from(&previous.excerpt);
                incoming.truncated = false;
                incoming.translation.clone_from(&previous.translation);
                incoming.translation_engine.clone_from(&previous.translation_engine);
            }
            if incoming.excerpt == previous.excerpt && incoming.translation.is_none() {
                incoming.translation.clone_from(&previous.translation);
                incoming.translation_engine.clone_from(&previous.translation_engine);
            }
            if incoming.published_at.is_none() {
                incoming.published_at.clone_from(&previous.published_at);
            }
            if let Some(mut counters) = previous.metrics.clone() {
                if let Some(changes) = incoming.metrics.take() {
                    counters.extend(changes);
                }
                incoming.metrics = Some(counters);
            }
            if incoming.media.is_none() {
                incoming.media.clone_from(&previous.media);
            }
            if previous == incoming {
                post = Some(pk);
            }
        }
        let pk = match post {
            Some(pk) => pk,
            None => {
                let metrics = incoming.metrics.map(|m| serde_json::to_string(&m).expect("numeric counters"));
                let media = incoming
                    .media
                    .map(|list| serde_json::to_string(&list).expect("serializable media"));
                tx.prepare_cached(
                    "INSERT INTO posts(permalink,site,title,href,excerpt,truncated,translation,media,created,updated,published_at,translation_engine,metrics)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,?10,?11,?12)
                     ON CONFLICT(permalink) DO UPDATE SET title=excluded.title,href=excluded.href,
                     excerpt=excluded.excerpt,truncated=excluded.truncated,translation=excluded.translation,translation_engine=excluded.translation_engine,
                     media=excluded.media,metrics=excluded.metrics,updated=excluded.updated,published_at=excluded.published_at RETURNING id"
                )?.query_row(params![id, incoming.site, incoming.title, incoming.href, incoming.excerpt,
                                    incoming.truncated, incoming.translation, media, created, incoming.published_at, incoming.translation_engine, metrics], |r| r.get(0))?
            }
        };
        for term in searches {
            tx.prepare_cached(
                "INSERT INTO searches(term,post,matched_query) VALUES(?,?,?)
                 ON CONFLICT(term,post) DO UPDATE SET matched_query=excluded.matched_query
                 WHERE excluded.matched_query IS NOT NULL AND searches.matched_query IS NULL",
            )?.execute(params![term, pk, matched_query])?;
        }
    }
    tx.commit()
}

fn load(db: &Connection, search: Search, offset: u32, limit: u32) -> Result<Vec<Item>> {
    // Quote every term for MATCH. Trigram indexes cannot match one or two characters.
    let (long, short): (Vec<_>, Vec<_>) = search
        .query
        .split_whitespace()
        .take(10)
        .partition(|term| term.chars().count() >= 3);
    let terms = long
        .iter()
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ");
    let hits = if search.link.is_some() {
        "SELECT id, 0 FROM posts WHERE permalink=?6"
    } else if terms.is_empty() {
        "SELECT id, 0 FROM posts"
    } else {
        "SELECT rowid, rank FROM posts_fts WHERE posts_fts MATCH ?3"
    };
    // Only fixed SQL fragments above are interpolated. Direct links look up a single post.
    let sql = format!(
        "WITH hits(id,score) AS ({hits}),
         matches AS (
             SELECT id, score, 0 AS remembered FROM hits JOIN posts USING(id)
             WHERE NOT EXISTS (SELECT 1 FROM json_each(?4)
                 WHERE instr(lower(title),value)=0 AND instr(lower(excerpt),value)=0
                   AND instr(lower(coalesce(translation,'')),value)=0)
             UNION ALL SELECT post,1,1 FROM searches WHERE term=?1
         ), ranked AS (
             SELECT id, max(remembered) AS previous, min(score) AS relevance
             FROM matches GROUP BY id
         )
         SELECT posts.*, s.matched_query FROM ranked JOIN posts USING(id)
         LEFT JOIN searches s ON s.term=?1 AND s.post=posts.id
         WHERE site IN (SELECT value FROM json_each(?2))
         ORDER BY previous DESC,relevance,created DESC,id DESC LIMIT ?5 OFFSET ?7"
    );
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(
        params![
            search.query,
            serde_json::json!(search.sites).to_string(),
            terms,
            serde_json::json!(short).to_string(),
            limit.min(101),
            search.link,
            offset
        ],
        |row| {
            let mut post = item(row)?;
            post.matched_query = row.get("matched_query")?;
            Ok(post)
        },
    )?;
    rows.collect()
}

// The UI applies these keys to both cached and incoming results. Keep cache offsets
// stable across deletes and undo, including matches found via the full-text index.
fn batch(db: &Connection, search: Search, offset: u32, limit: u32) -> Result<Batch> {
    let (dismissed, senses, remembered) = if offset == 0 {
        // load() returns this keyword's own results before cross-query FTS hits.
        // Restore the former in full without preloading the whole text index.
        let count = db.query_row(
            "SELECT COUNT(*) FROM searches s JOIN posts p ON p.id=s.post
             WHERE s.term=?1 AND p.site IN (SELECT value FROM json_each(?2))",
            params![search.query, serde_json::json!(search.sites).to_string()],
            |r| r.get(0),
        )?;
        let mut stmt = db.prepare("SELECT permalink FROM dismissed WHERE term=?")?;
        let keys = stmt.query_map([&search.query], |r| r.get(0))?;
        let mut stmt = db.prepare("SELECT permalink,label FROM senses WHERE term=?")?;
        let senses = stmt.query_map([&search.query], |r| Ok((r.get(0)?, r.get(1)?)))?;
        (keys.collect::<Result<_>>()?, senses.collect::<Result<_>>()?, count)
    } else {
        (vec![], Default::default(), 0)
    };
    let filter = search.link.is_none();
    let original = search.query.clone();
    let limit = limit.clamp(1, 100);
    let mut items = load(db, search, offset, limit + 1)?;
    let more = items.len() > limit as usize;
    items.truncate(limit as usize);
    // Advance by the raw page size, even when every old card was unrelated.
    let scanned = items.len();
    if filter {
        // Apply the same filter as the live card, even for a translated query.
        let mut topics = std::collections::HashMap::new();
        items.retain(|row| {
            let term = row.matched_query.as_ref().unwrap_or(&original);
            if !topics.contains_key(term) {
                topics.insert(term.clone(), crate::source_relevance::Topic::new(term));
            }
            let Some(topic) = &topics[term] else { return true };
            topic.matches(
                &row.site, &row.title, &row.excerpt,
                row.translation.as_deref().unwrap_or_default(), row.truncated,
            )
        });
    }
    Ok(Batch {
        items,
        dismissed,
        senses,
        remembered,
        scanned,
        more,
    })
}

// Only return keys. Reading bodies, translations and media again can dwarf
// the entire incremental search when a keyword has a long history.
fn missing(db: &Connection, search: Search) -> Result<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT p.permalink FROM searches s JOIN posts p ON s.post=p.id
         WHERE s.term=?1 AND p.site IN (SELECT value FROM json_each(?2))
           AND (p.truncated OR (p.published_at IS NULL AND p.href NOT LIKE '%/zvideo/%'))
           AND NOT EXISTS (SELECT 1 FROM dismissed d WHERE d.term=s.term AND d.permalink=p.permalink)"
    )?;
    let rows = stmt.query_map(params![search.query, serde_json::json!(search.sites).to_string()], |r| r.get(0))?;
    rows.collect()
}

fn published(db: &Connection, permalink: &str, timestamp: &str) -> Result<()> {
    db.execute(
        "UPDATE posts SET published_at=?2 WHERE permalink=?1 AND published_at IS NULL",
        params![permalink, timestamp],
    )?;
    Ok(())
}

fn dismiss(db: &mut Connection, term: &str, rows: &[Key], hidden: bool) -> Result<()> {
    if hidden {
        limit_cache(db, CACHE_LIMIT)?;
    }
    let tx = db.transaction()?;
    for row in rows {
        if hidden {
            tx.prepare_cached("INSERT OR IGNORE INTO dismissed(term,permalink,site) VALUES(?,?,?)")?
                .execute([term, &row.permalink, &row.site])?;
        } else {
            tx.prepare_cached("DELETE FROM dismissed WHERE term=? AND permalink=?")?
                .execute([term, &row.permalink])?;
        }
    }
    tx.commit()
}

fn sort(db: &mut Connection, term: &str, rows: &[Key]) -> Result<()> {
    limit_cache(db, CACHE_LIMIT)?;
    let tx = db.transaction()?;
    for row in rows {
        tx.prepare_cached("INSERT OR REPLACE INTO senses(term,permalink,site,label) VALUES(?,?,?,?)")?
            .execute([term, &row.permalink, &row.site, &row.label])?;
    }
    tx.commit()
}

fn clear(db: &mut Connection, search: Option<Search>) -> Result<()> {
    let tx = db.transaction()?;
    if let Some(search) = search {
        for site in search.sites {
            tx.execute(
                "DELETE FROM dismissed WHERE term=? AND site=?",
                params![search.query, site],
            )?;
            tx.execute("DELETE FROM senses WHERE term=? AND site=?", params![search.query, site])?;
            tx.execute(
                "DELETE FROM searches WHERE term=? AND post IN (SELECT id FROM posts WHERE site=?)",
                params![search.query, site],
            )?;
        }
        tx.execute(
            "DELETE FROM posts WHERE NOT EXISTS (SELECT 1 FROM searches WHERE post=posts.id)",
            [],
        )?;
    } else {
        tx.execute("DELETE FROM dismissed", [])?;
        tx.execute("DELETE FROM senses", [])?;
        tx.execute("DELETE FROM posts", [])?;
    }
    tx.commit()
}

const CACHE_LIMIT: i64 = 256 * 1024 * 1024;

pub(crate) fn connect(dir: &std::path::Path) -> std::result::Result<Connection, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("sources.sqlite3")).map_err(|e| e.to_string())?;
    initialize(&db).map_err(|e| e.to_string())?;
    Ok(db)
}

/// A post as it is stored, for a backup.
#[derive(Serialize, Deserialize)]
struct Post {
    permalink: String,
    created: i64,
    updated: i64,
    // Every keyword that found it, with the phrase the platform matched.
    searches: Vec<(String, Option<String>)>,
    site: String,
    metrics: Option<std::collections::BTreeMap<String, serde_json::Number>>,
    title: String,
    href: String,
    excerpt: String,
    truncated: bool,
    published_at: Option<String>,
    translation: Option<String>,
    translation_engine: Option<String>,
    media: Option<Vec<Media>>,
}

/// Everything that searches found and the reader sorted or hid.
#[derive(Serialize, Deserialize, Default)]
pub(crate) struct Library {
    posts: Vec<Post>,
    // Keyword, post and platform.
    dismissed: Vec<(String, String, String)>,
    // The same and what the post is about.
    senses: Vec<(String, String, String, String)>,
}

impl Library {
    pub(crate) fn len(&self) -> usize {
        self.posts.len()
    }

    // The app opens these links, so a damaged or edited file must not bring in others.
    pub(crate) fn valid(&self) -> bool {
        let web = |url: &str| url.starts_with("https://") || url.starts_with("http://");
        self.posts.iter().all(|post| {
            web(&post.permalink)
                && web(&post.href)
                && post.media.iter().flatten().all(|media| match media {
                    Media::Image { url, .. } => web(url),
                    Media::Video { poster, page, .. } => [poster, page].into_iter().flatten().all(|url| web(url)),
                })
        })
    }
}

pub(crate) fn export(db: &mut Connection) -> Result<Library> {
    let tx = db.transaction()?;
    let mut found = std::collections::HashMap::<i64, Vec<_>>::new();
    let mut stmt = tx.prepare("SELECT post,term,matched_query FROM searches ORDER BY term")?;
    for row in stmt.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))? {
        let (post, search) = row?;
        found.entry(post).or_default().push(search);
    }
    let posts = tx
        .prepare("SELECT * FROM posts ORDER BY permalink")?
        .query_map([], |r| {
            let Item { site, metrics, title, href, excerpt, truncated, published_at, translation, translation_engine, media, .. } = item(r)?;
            Ok(Post {
                permalink: r.get("permalink")?, created: r.get("created")?, updated: r.get("updated")?,
                searches: found.remove(&r.get("id")?).unwrap_or_default(),
                site, metrics, title, href, excerpt, truncated, published_at, translation, translation_engine, media,
            })
        })?
        .collect::<Result<_>>()?;
    let dismissed = tx
        .prepare("SELECT term,permalink,site FROM dismissed ORDER BY term,permalink")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_>>()?;
    let senses = tx
        .prepare("SELECT term,permalink,site,label FROM senses ORDER BY term,permalink")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_>>()?;
    Ok(Library { posts, dismissed, senses })
}

/// Adds what is missing. A post that is here already only gives way to its full text.
pub(crate) fn import(tx: &rusqlite::Transaction<'_>, library: Library) -> Result<usize> {
    limit_cache(tx, CACHE_LIMIT)?;
    let mut added = 0;
    for post in library.posts {
        let json = |value: std::result::Result<String, serde_json::Error>| value.expect("serializable columns");
        let metrics = post.metrics.map(|value| json(serde_json::to_string(&value)));
        let media = post.media.map(|value| json(serde_json::to_string(&value)));
        added += tx.prepare_cached(
            "INSERT INTO posts(permalink,site,title,href,excerpt,truncated,translation,media,created,updated,published_at,translation_engine,metrics)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
             ON CONFLICT(permalink) DO UPDATE SET excerpt=excluded.excerpt,truncated=0,
             translation=excluded.translation,translation_engine=excluded.translation_engine
             WHERE posts.truncated AND NOT excluded.truncated",
        )?.execute(params![post.permalink, post.site, post.title, post.href, post.excerpt, post.truncated, post.translation,
            media, post.created, post.updated, post.published_at, post.translation_engine, metrics])?;
        for (term, matched) in post.searches {
            tx.prepare_cached("INSERT OR IGNORE INTO searches(term,post,matched_query) SELECT ?1,id,?3 FROM posts WHERE permalink=?2")?
                .execute(params![term, post.permalink, matched])?;
        }
    }
    for (term, permalink, site) in library.dismissed {
        tx.prepare_cached("INSERT OR IGNORE INTO dismissed(term,permalink,site) VALUES(?,?,?)")?.execute([term, permalink, site])?;
    }
    for (term, permalink, site, label) in library.senses {
        tx.prepare_cached("INSERT OR IGNORE INTO senses(term,permalink,site,label) VALUES(?,?,?,?)")?
            .execute([term, permalink, site, label])?;
    }
    Ok(added)
}

#[tauri::command]
pub async fn source_store(
    webview: Webview,
    request: Request,
) -> std::result::Result<Option<Reply>, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let mut db = connect(&dir)?;
        match request {
            Request::Save { rows } => limit_cache(&db, CACHE_LIMIT)
                .and_then(|_| save(&mut db, rows)).map(|_| None),
            Request::Load {
                search,
                offset,
                limit,
            } => batch(&db, search, offset, limit).map(|batch| Some(Reply::Results(batch))),
            Request::Missing { search } => missing(&db, search).map(|keys| Some(Reply::Missing(keys))),
            Request::Published { permalink, timestamp } => published(&db, &permalink, &timestamp).map(|_| None),
            Request::Clear { search } => clear(&mut db, search).map(|_| None),
            Request::Dismiss { term, rows, hidden } => dismiss(&mut db, &term, &rows, hidden).map(|_| None),
            Request::Sort { term, rows } => sort(&mut db, &term, &rows).map(|_| None),
        }
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DiskFull) => "search cache full".to_string(),
            _ => e.to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: u32, term: &str, text: &str) -> Record {
        let href = format!("https://x.com/author/status/{id}");
        Record {
            id: format!("https://x.com/i/status/{id}"),
            searches: vec![term.into()],
            created: id.into(),
            item: Item {
                matched_query: None,
                site: "x".into(),
                metrics: None,
                href,
                title: "Sample @Author".into(),
                excerpt: text.into(),
                truncated: false,
                published_at: Some("2026-01-18T18:33:47.000Z".into()),
                translation: Some("今天写知识库笔记".into()),
                translation_engine: Some("hymt".into()),
                media: Some(vec![Media::Video {
                    index: 1,
                    poster: None,
                    page: None,
                    animated: None,
                }]),
            },
        }
    }

    fn hit(permalink: &str, site: &str) -> Key {
        Key { permalink: permalink.into(), site: site.into(), label: String::new() }
    }

    #[test]
    fn remembers_what_hits_are_about_and_removes_many_at_once() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        save(&mut db, (1..=3).map(|id| row(id, "nsh", "about nsh")).collect()).unwrap();
        let key = |id: u32, label: &str| Key { label: label.into(), ..hit(&format!("https://x.com/i/status/{id}"), "x") };
        sort(&mut db, "nsh", &[key(1, "原生 UI 框架"), key(2, "股票"), key(3, "")]).unwrap();
        sort(&mut db, "nsh", &[key(2, "美股代码")]).unwrap();
        let first = batch(&db, query("nsh"), 0, 10).unwrap();
        assert_eq!(first.senses.values().collect::<Vec<_>>(), ["原生 UI 框架", "美股代码", ""]);
        dismiss(&mut db, "nsh", &[key(2, ""), key(3, "")], true).unwrap();
        assert_eq!(batch(&db, query("nsh"), 0, 10).unwrap().dismissed.len(), 2);
        dismiss(&mut db, "nsh", &[key(2, ""), key(3, "")], false).unwrap();
        assert!(batch(&db, query("nsh"), 0, 10).unwrap().dismissed.is_empty());
        clear(&mut db, Some(query("nsh"))).unwrap();
        assert!(batch(&db, query("nsh"), 0, 10).unwrap().senses.is_empty());
    }

    fn query(text: &str) -> Search {
        Search {
            query: text.to_lowercase(),
            sites: vec!["x".into()],
            link: None,
        }
    }

    #[test]
    fn provider_permalinks_scope_opaque_ids_and_dismissals() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let term = "camera";
        let mut search = query(term);
        search.sites = vec!["forum".into(), "photos".into()];
        for site in &search.sites {
            let mut hit = row(1, term, "camera");
            hit.item.site = site.clone();
            hit.id = format!("https://{site}.example/posts/Ab_c90");
            hit.item.href = hit.id.clone();
            hit.item.metrics = Some([("score".into(), 51.into()), ("replies".into(), 9.into())].into());
            save(&mut db, vec![hit.clone()]).unwrap();
            hit.item.metrics = Some([("score".into(), 62.into())].into());
            save(&mut db, vec![hit]).unwrap();
        }
        dismiss(&mut db, term, &[hit("https://forum.example/posts/Ab_c90", "forum")], true).unwrap();
        let restored = batch(&db, search, 0, 10).unwrap();
        // As for existing sources, page offsets include dismissed hits.
        assert_eq!(restored.items.len(), 2);
        let visible: Vec<_> = restored.items.iter().filter(|hit| !restored.dismissed.contains(&hit.href)).collect();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].site, "photos");
        let counters = visible[0].metrics.as_ref().unwrap();
        assert_eq!(counters["score"].as_i64(), Some(62));
        assert_eq!(counters["replies"].as_i64(), Some(9));
        assert_eq!(restored.dismissed, ["https://forum.example/posts/Ab_c90"]);
    }

    #[test]
    fn restores_the_platform_phrase_for_each_question_after_detail_updates() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let term = "请帮我分析自动驾驶的未来";
        let mut hit = row(1, term, "Robotaxi");
        hit.item.matched_query = Some("Robotaxi".into());
        save(&mut db, vec![hit]).unwrap();
        save(&mut db, vec![row(1, term, "Robotaxi news"), row(1, "上海网约车", "Robotaxi news")]).unwrap();
        let restored = batch(&db, query(term), 0, 10).unwrap();
        assert_eq!(restored.items[0].excerpt, "Robotaxi news");
        assert!(batch(&db, query("上海网约车"), 0, 10).unwrap().items.is_empty());
    }

    #[test]
    fn skips_irrelevant_history_and_only_schedules_missing_visible_fields() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let term = "上海清退网约车";
        let mut dated = row(1, term, "上海网约车新政");
        dated.item.published_at = None;
        let key = dated.id.clone();
        let mut incomplete = row(2, term, "上海打车难");
        incomplete.item.truncated = true;
        let hidden = incomplete.id.clone();
        save(&mut db, vec![dated, incomplete, row(3, term, "Solana 资产清退")]).unwrap();
        let first = batch(&db, query(term), 0, 1).unwrap();
        assert!(first.items.is_empty() && first.more);
        let next = batch(&db, query(term), first.scanned as u32, 2).unwrap();
        assert_eq!(next.items.len(), 2);
        assert!(!next.more);
        assert_eq!(missing(&db, query(term)).unwrap().len(), 2);
        dismiss(&mut db, term, &[hit(&hidden, "x")], true).unwrap();
        assert_eq!(missing(&db, query(term)).unwrap(), [key.as_str()]);
        published(&db, &key, "2026-12-20T00:00:00.000Z").unwrap();
        published(&db, &key, "2026-12-21T00:00:00.000Z").unwrap();
        assert!(missing(&db, query(term)).unwrap().is_empty());
        let last = load(&db, query(term), 2, 1).unwrap().pop().unwrap();
        assert_eq!(last.published_at.as_deref(), Some("2026-12-20T00:00:00.000Z"));
        assert_eq!(last.excerpt, "上海网约车新政");
    }

    #[test]
    fn counts_all_saved_hits_for_the_requested_sites_before_paging() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut rows: Vec<_> = (1..=88).map(|id| row(id, "topic", "X")).collect();
        for id in 89..=143 {
            let mut answer = row(id, "topic", "answer on this topic");
            answer.item.site = "zhihu".into();
            rows.push(answer);
        }
        let mut official = row(144, "topic", "announcement");
        official.item.site = "official".into();
        rows.push(official);
        rows.push(row(145, "other", "topic"));
        save(&mut db, rows).unwrap();
        let mut search = query("topic");
        assert_eq!(batch(&db, query("topic"), 0, 41).unwrap().remembered, 88);
        search.sites.push("zhihu".into());
        let first = batch(&db, search, 0, 41).unwrap();
        assert_eq!(first.items.len(), 41);
        assert_eq!(first.remembered, 143);
    }

    #[test]
    fn dismissals_survive_refresh_and_follow_search_history() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let key = row(1, "rattle", "Rattle example").id;
        let keys = |db: &Connection, term| batch(db, query(term), 0, 40).unwrap().dismissed;
        dismiss(&mut db, "rattle", &[hit(&key, "x")], true).unwrap();
        save(&mut db, vec![row(1, "rattle", "Rattle example")]).unwrap();
        assert_eq!(keys(&db, "rattle"), vec![key.clone()]);
        assert!(keys(&db, "example").is_empty());
        assert_eq!(load(&db, query("example"), 0, 40).unwrap().len(), 1);
        dismiss(&mut db, "rattle", &[hit(&key, "x")], false).unwrap();
        assert!(keys(&db, "rattle").is_empty());
        dismiss(&mut db, "rattle", &[hit(&key, "x")], true).unwrap();
        dismiss(&mut db, "example", &[hit(&key, "x")], true).unwrap();
        clear(&mut db, Some(query("rattle"))).unwrap();
        assert!(keys(&db, "rattle").is_empty());
        assert_eq!(keys(&db, "example"), vec![key]);
        clear(&mut db, None).unwrap();
        assert!(keys(&db, "example").is_empty());
    }

    #[test]
    fn animation_flags_round_trip_but_signed_streams_do_not() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut record = row(1, "key", "Demo");
        record.item.media = Some(serde_json::from_str(r#"[
            {"kind":"image","url":"https://example.org/still.webp"},
            {"kind":"image","url":"https://example.org/motion.webp","animated":true},
            {"kind":"video","index":1,"animated":true,"stream":"https://example.org/private"}
        ]"#).unwrap());
        save(&mut db, vec![record]).unwrap();
        let results = load(&db, query("key"), 0, 10).unwrap();
        let media = serde_json::to_value(&results[0].media).unwrap();
        assert!(media[0].get("animated").is_none());
        assert_eq!(media[1]["animated"], true);
        assert_eq!(media[2]["animated"], true);
        assert!(media[2].get("stream").is_none());
    }

    #[test]
    fn a_full_cache_keeps_existing_sources_readable() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        save(&mut db, vec![row(1, "key", "Saved article")]).unwrap();
        limit_cache(&db, 1).unwrap();
        let err = save(&mut db, vec![row(2, "key", &"data ".repeat(20_000))]).unwrap_err();
        assert_eq!(err.sqlite_error_code(), Some(rusqlite::ErrorCode::DiskFull));
        assert_eq!(load(&db, query("key"), 0, 10).unwrap().len(), 1);
    }

    #[test]
    fn upgrades_existing_search_results_without_losing_text_or_publication_time() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        save(&mut db, vec![row(1, "key", "Saved article")]).unwrap();
        db.execute_batch("ALTER TABLE posts DROP COLUMN metrics; ALTER TABLE posts DROP COLUMN published_at; ALTER TABLE posts DROP COLUMN translation_engine; ALTER TABLE searches DROP COLUMN matched_query; PRAGMA user_version = 1;")
            .unwrap();
        initialize(&db).unwrap();
        let existing = load(&db, query("article"), 0, 10).unwrap();
        assert_eq!(existing[0].published_at, None);
        assert_eq!(existing[0].translation_engine, None);
        let fresh = row(1, "key", "Saved article");
        let date = fresh.item.published_at.clone();
        save(&mut db, vec![fresh]).unwrap();
        let mut card = row(1, "key", "Saved article");
        card.item.published_at = None;
        save(&mut db, vec![card]).unwrap();
        assert_eq!(
            load(&db, query("article"), 0, 10).unwrap()[0].published_at,
            date
        );
    }

    #[test]
    fn initializes_a_new_cache_from_concurrent_connections() {
        let dir = tempfile::tempdir().unwrap();
        for round in 0..20 {
            let path = dir.path().join(format!("{round}.sqlite3"));
            let start = std::sync::Barrier::new(4);
            std::thread::scope(|scope| {
                for _ in 0..4 {
                    scope.spawn(|| {
                        let db = Connection::open(&path).unwrap();
                        start.wait();
                        initialize(&db).unwrap();
                    });
                }
            });
            let db = Connection::open(&path).unwrap();
            initialize(&db).unwrap();
            let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0)).unwrap();
            assert_eq!(version, 7);
        }
    }

    #[test]
    fn persists_and_finds_cross_query_text_including_short_terms_and_translations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sources.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        initialize(&db).unwrap();
        save(
            &mut db,
            vec![row(1, "solana", "The Rattle Index AI \"quoted\" 90%")],
        )
        .unwrap();
        drop(db);
        let db = Connection::open(path).unwrap();
        initialize(&db).unwrap();
        for term in [
            "Solana",
            "RATTLE",
            "attle",
            "@author",
            "知识库",
            "笔记",
            "知",
            "AI",
            "rattle 笔记",
            "90%",
            "\"quoted\"",
        ] {
            let hits = load(&db, query(term), 0, 10).unwrap();
            assert_eq!(hits.len(), 1, "{term}");
            assert_eq!(hits[0].media, row(1, "", "").item.media);
        }
        for term in ["a OR b", "notpresent", "%' OR 1=1 --", "_", "rattle 错"] {
            assert!(load(&db, query(term), 0, 10).unwrap().is_empty(), "{term}");
        }
        let mut search = query("Rattle");
        search.sites = vec!["zhihu".into()];
        assert!(load(&db, search, 0, 10).unwrap().is_empty());
        let mut link = query("https://x.com/i/status/1");
        link.link = Some(link.query.clone());
        assert_eq!(load(&db, link, 0, 10).unwrap().len(), 1);
    }

    #[test]
    fn reopened_cache_keeps_full_text_after_a_different_search_snippet() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sources.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        initialize(&db).unwrap();
        let mut teaser = row(1, "topic", "Author: excerpt…阅读全文");
        teaser.item.truncated = true;
        save(&mut db, vec![teaser]).unwrap();
        save(&mut db, vec![row(1, "topic", "Full article with excerpt")]).unwrap();
        drop(db);

        let mut db = Connection::open(&path).unwrap();
        initialize(&db).unwrap();
        let mut another = row(1, "other", "article with…");
        another.item.truncated = true;
        save(&mut db, vec![another]).unwrap();
        for term in ["topic", "other"] {
            let items = load(&db, query(term), 0, 10).unwrap();
            assert_eq!(items[0].excerpt, "Full article with excerpt");
            assert!(!items[0].truncated);
        }
    }

    #[test]
    fn merges_searches_and_keeps_index_in_sync_on_change_and_removal() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut shorter = row(1, "other", "Hello…");
        shorter.item.truncated = true;
        shorter.item.translation = None;
        shorter.item.media = None;
        save(
            &mut db,
            vec![
                row(1, "key", "Hello original"),
                shorter,
                row(2, "key", "Hello another"),
            ],
        )
        .unwrap();
        assert_eq!(load(&db, query("hello"), 0, 1).unwrap().len(), 1);
        assert_eq!(load(&db, query("hello"), 1, 1).unwrap().len(), 1);
        assert_eq!(
            load(&db, query("other"), 0, 10).unwrap()[0].excerpt,
            "Hello original"
        );
        clear(&mut db, Some(query("key"))).unwrap();
        assert_eq!(load(&db, query("笔记"), 0, 10).unwrap().len(), 1);
        assert!(load(&db, query("another"), 0, 10).unwrap().is_empty());
        let mut changed = row(1, "other", "replacement");
        changed.item.translation = None;
        save(&mut db, vec![changed]).unwrap();
        for term in ["hello", "original", "知识库"] {
            assert!(load(&db, query(term), 0, 10).unwrap().is_empty());
        }
        assert_eq!(load(&db, query("replacement"), 0, 10).unwrap().len(), 1);
        clear(&mut db, None).unwrap();
        assert!(load(&db, query("replacement"), 0, 10).unwrap().is_empty());
        assert_eq!(
            db.query_row("SELECT count(*) FROM searches", [], |r| r.get::<_, i32>(0))
                .unwrap(),
            0
        );
    }
}
