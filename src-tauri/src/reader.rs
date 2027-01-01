//! Subscriptions, read account by account: RSS and Atom feeds, and X accounts the reader chose.
//! X accounts are sources named `x:<handle>`, feeds are named by their address. Following someone on X
//! is no subscription: a source exists only once the reader has subscribed to it.
use crate::{facts::{self, Fact}, news_store::{connect, decode, following, invalid}};
use dom_query::Document;
use rusqlite::{params, params_from_iter, types::Value as Sql, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Manager, Url, Webview};

/// Posts kept of one source. Older ones have been read, or will not be any more.
const KEPT: i64 = 500;

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS reader_sources(
            id TEXT PRIMARY KEY, url TEXT, title TEXT, site TEXT, added INTEGER NOT NULL,
            checked INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
            opened INTEGER, visits INTEGER NOT NULL DEFAULT 0, keep INTEGER NOT NULL DEFAULT 0, score TEXT
        );
        CREATE TABLE IF NOT EXISTS reader_posts(
            id INTEGER PRIMARY KEY, source TEXT NOT NULL REFERENCES reader_sources ON DELETE CASCADE,
            key TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
            data TEXT NOT NULL, summary TEXT, read INTEGER NOT NULL DEFAULT 0, UNIQUE(source,key)
        );
        CREATE INDEX IF NOT EXISTS reader_by_time ON reader_posts(source,at);
        CREATE INDEX IF NOT EXISTS reader_unread ON reader_posts(at) WHERE read=0;
        -- For a day, everyone followed on X was taken in without being asked for.
        DELETE FROM reader_sources WHERE url IS NULL;",
    )?;
    // The article itself, for feeds that only give its beginning.
    // `note` is where the reader saved it.
    // `html` is the text with its structure.
    for column in ["full", "note", "html"] {
        if !db.prepare("SELECT 1 FROM pragma_table_info('reader_posts') WHERE name=?")?.exists([column])? {
            db.execute_batch(&format!("ALTER TABLE reader_posts ADD COLUMN {column} TEXT"))?;
            if column == "html" {
                // Feeds are due at once, so that the posts already here get their structure.
                db.execute("UPDATE reader_sources SET checked=1 WHERE checked>1 AND id NOT LIKE 'x:%'", [])?;
            }
        }
    }
    if !db.prepare("SELECT 1 FROM pragma_table_info('reader_sources') WHERE name='icon'")?.exists([])? {
        // Due at once, so that the subscriptions already here get their icon.
        db.execute_batch("ALTER TABLE reader_sources ADD COLUMN icon TEXT; UPDATE reader_sources SET checked=1 WHERE checked>1")?;
    }
    // What others answered, for posts of a forum.
    if !db.prepare("SELECT 1 FROM pragma_table_info('reader_posts') WHERE name='comments'")?.exists([])? {
        db.execute_batch("ALTER TABLE reader_posts ADD COLUMN comments TEXT")?;
    }
    // Thrown away by the reader. The row stays, or the next look at the feed would bring the post back.
    if !db.prepare("SELECT 1 FROM pragma_table_info('reader_posts') WHERE name='gone'")?.exists([])? {
        db.execute_batch("ALTER TABLE reader_posts ADD COLUMN gone INTEGER NOT NULL DEFAULT 0")?;
    }
    // Where the reader put it. Without one a source stands where its newest post puts it.
    if !db.prepare("SELECT 1 FROM pragma_table_info('reader_sources') WHERE name='position'")?.exists([])? {
        db.execute_batch("ALTER TABLE reader_sources ADD COLUMN position INTEGER")?;
    }
    // What the reader calls it.
    if !db.prepare("SELECT 1 FROM pragma_table_info('reader_sources') WHERE name='alias'")?.exists([])? {
        db.execute_batch("ALTER TABLE reader_sources ADD COLUMN alias TEXT")?;
    }
    if facts::initialize(db)? {
        // What was decided before anybody took note of the time.
        for source in db.prepare("SELECT id FROM reader_sources")?.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>>>()? {
            note_source(db, &source, 0)?;
        }
        let order = ordered(db)?;
        if !order.is_empty() { facts::set(db, "reader", "order", "", 0, &json!(order).to_string())? }
        db.execute_batch("INSERT INTO facts SELECT 'post',source,'r:'||key,0,'1' FROM reader_posts WHERE read=1;
            INSERT INTO facts SELECT 'post',source,'g:'||key,0,'1' FROM reader_posts WHERE gone=1;")?;
    }
    // The hot list of Zhihu was part of the daily news, which is switched off. Whoever had that gets it as a subscription,
    // once for all computers.
    if facts::get(db, "reader", "moved", "zhihu")?.is_none() && db.prepare("SELECT 1 FROM editions")?.exists([])? {
        let at = facts::now(db)?;
        subscribe(db, "rsshub://zhihu/hot", "知乎热榜", Some("https://www.zhihu.com/hot"), at)?;
        facts::set(db, "reader", "moved", "zhihu", at, "1")?;
    }
    Ok(())
}

/// The facts of a source: `on`, `alias` and `keep`, and `info` with what is needed to subscribe to it.
fn note_source(db: &Connection, id: &str, at: i64) -> Result<()> {
    let (info, alias, keep) = db.query_row("SELECT url,coalesce(title,''),site,added,coalesce(alias,''),keep FROM reader_sources WHERE id=?", [id], |r| {
        Ok((json!([r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, i64>(3)?]).to_string(), r.get::<_, String>(4)?, r.get::<_, bool>(5)?))
    })?;
    facts::set(db, "feed", id, "on", at, "1")?;
    facts::set(db, "feed", id, "info", at, &info)?;
    if !alias.is_empty() { facts::set(db, "feed", id, "alias", at, &alias)? }
    if keep { facts::set(db, "feed", id, "keep", at, "1")? }
    Ok(())
}

fn ordered(db: &Connection) -> Result<Vec<String>> {
    db.prepare("SELECT id FROM reader_sources WHERE position IS NOT NULL ORDER BY position,id")?.query_map([], |r| r.get(0))?.collect()
}

/// Makes the subscriptions and posts here what the facts say. Says whether anything changed.
pub(crate) fn follow_facts(db: &Connection) -> Result<bool> {
    let mut changed = 0;
    let feeds = db.prepare("SELECT id,value FROM facts WHERE kind='feed' AND field='on'")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>>>()?;
    for (id, on) in feeds {
        if on != "1" {
            changed += db.execute("DELETE FROM reader_sources WHERE id=?", [&id])?;
            continue;
        }
        let info = facts::get(db, "feed", &id, "info")?.and_then(|text| serde_json::from_str::<(String, String, Option<String>, i64)>(&text).ok());
        let Some((url, title, site, added)) = info.filter(|info| address_id(&info.0) == id) else { continue };
        // Checks the address, as for a subscription made by hand. A file of someone else's making gets no further.
        if !insert(db, &url, &title, site.as_deref(), added).is_ok_and(|fresh| { changed += usize::from(fresh); true }) { continue }
        let alias = facts::get(db, "feed", &id, "alias")?.map(|name| name.chars().take(100).collect::<String>()).filter(|name| !name.is_empty());
        let keep = facts::get(db, "feed", &id, "keep")?.is_some_and(|value| value == "1");
        changed += db.execute("UPDATE reader_sources SET title=?1,site=?2,added=?3,alias=?4,keep=?5 WHERE id=?6 AND (title IS NOT ?1 OR site IS NOT ?2 OR added IS NOT ?3 OR alias IS NOT ?4 OR keep IS NOT ?5)",
            params![title, site, added, alias, keep, id])?;
    }
    if let Some(order) = facts::get(db, "reader", "order", "")?.and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok()) {
        changed += place(db, &order)?;
    }
    for (letter, column) in [("r", "read"), ("g", "gone")] {
        changed += db.execute(&format!("UPDATE reader_posts SET {column}=(f.value='1') FROM facts f WHERE f.kind='post' AND f.id=reader_posts.source AND f.field='{letter}:'||reader_posts.key AND reader_posts.{column}!=(f.value='1')"), [])?;
    }
    Ok(changed > 0)
}

/// Puts the sources in this order. Those that are not in it have none.
fn place(db: &Connection, order: &[String]) -> Result<usize> {
    let known = db.prepare("SELECT id FROM reader_sources")?.query_map([], |r| r.get(0))?.collect::<Result<std::collections::HashSet<String>>>()?;
    let wanted: Vec<_> = order.iter().filter(|id| known.contains(*id)).cloned().collect();
    if ordered(db)? == wanted { return Ok(0) }
    db.execute("UPDATE reader_sources SET position=NULL", [])?;
    for (position, id) in wanted.iter().enumerate() {
        db.prepare_cached("UPDATE reader_sources SET position=? WHERE id=?")?.execute(params![position as i64, id])?;
    }
    Ok(1)
}

/// Notes something about posts, and does it.
fn mark(db: &Connection, ids: &[i64], letter: &str, value: bool) -> Result<()> {
    let at = facts::now(db)?;
    let column = if letter == "r" { "read" } else { "gone" };
    for id in ids {
        let known = db.prepare_cached("SELECT source,key,read,gone FROM reader_posts WHERE id=?")?
            .query_row([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(column)?))).optional()?;
        let Some((source, key, _)) = known.filter(|(.., now)| *now != value) else { continue };
        facts::set(db, "post", &source, &format!("{letter}:{key}"), at, if value { "1" } else { "0" })?;
        db.prepare_cached(&format!("UPDATE reader_posts SET {column}=? WHERE id=?"))?.execute(params![value, id])?;
    }
    Ok(())
}

/// Changes a setting of a source. Whoever does that wants the subscription, even if it was ended elsewhere before.
fn change(db: &Connection, source: &str, field: &str, value: &str) -> Result<()> {
    if !db.prepare("SELECT 1 FROM reader_sources WHERE id=?")?.exists([source])? { return Ok(()) }
    let at = facts::now(db)?;
    facts::set(db, "feed", source, field, at, value)?;
    facts::set(db, "feed", source, "on", at, "1")
}

/// A stored post, for a backup. Pictures are fetched from the web when they are needed.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Stored {
    source: String,
    #[serde(flatten)]
    post: Post,
    full: Option<String>,
    summary: Option<Value>,
    comments: Option<Value>,
}

pub(crate) fn stored(db: &Connection) -> Result<Vec<Stored>> {
    db.prepare("SELECT source,key,url,title,text,coalesce(html,''),at,data,\"full\",summary,comments FROM reader_posts ORDER BY source,key")?.query_map([], |r| {
        Ok(Stored { source: r.get(0)?, post: Post { key: r.get(1)?, url: r.get(2)?, title: r.get(3)?, text: r.get(4)?, html: r.get(5)?, at: r.get(6)?, data: decode(r.get(7)?)? },
            full: r.get(8)?, summary: r.get::<_, Option<String>>(9)?.map(decode).transpose()?, comments: r.get::<_, Option<String>>(10)?.map(decode).transpose()? })
    })?.collect()
}

pub(crate) fn valid_stored(posts: &[Stored]) -> bool {
    let web = |url: &str| url.len() <= 4000 && (url.starts_with("https://") || url.starts_with("http://"));
    posts.iter().all(|Stored { post, summary, comments, .. }| !post.key.is_empty() && post.key.len() <= 4000 && web(&post.url)
        && (post.data.is_object() || post.data.is_null()) && post.data["media"].as_array().into_iter().flatten().all(|media| media["image"].as_str().is_some_and(web))
        && summary.as_ref().is_none_or(|summary| summary["text"].is_string()) && comments.as_ref().is_none_or(|comments| comments["rows"].is_array()))
}

/// Adds the posts of another computer. Of two versions both computers take the longer one, which a feed or a page gave
/// more of. Says how many posts are new.
pub(crate) fn take_stored(db: &Connection, posts: &[Stored]) -> Result<usize> {
    let mut added = 0;
    for Stored { source, post, full, summary, comments } in posts {
        if !db.prepare_cached("SELECT 1 FROM reader_sources WHERE id=?")?.exists([source])? { continue }
        let text = |value: &Option<Value>| value.as_ref().map(Value::to_string);
        let (summary, comments, data) = (text(summary), text(comments), post.data.to_string());
        if db.prepare_cached("INSERT INTO reader_posts(source,key,url,title,text,at,data,html,\"full\",summary,comments) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,key) DO NOTHING")?
            .execute(params![source, post.key, post.url, post.title, post.text, post.at, data, post.html, full, summary, comments])? > 0 {
            added += 1;
            continue;
        }
        for (column, value) in [("url", Some(&post.url)), ("title", Some(&post.title)), ("text", Some(&post.text)), ("data", Some(&data)), ("html", Some(&post.html)),
            ("\"full\"", full.as_ref()), ("summary", summary.as_ref()), ("comments", comments.as_ref())] {
            let Some(value) = value else { continue };
            db.prepare_cached(&format!("UPDATE reader_posts SET {column}=?1 WHERE source=?2 AND key=?3 AND (length(?1),?1)>(length(coalesce({column},'')),coalesce({column},''))"))?
                .execute(params![value, source, post.key])?;
        }
        db.prepare_cached("UPDATE reader_posts SET at=?1 WHERE source=?2 AND key=?3 AND at>?1")?.execute(params![post.at, source, post.key])?;
    }
    for source in posts.iter().map(|post| &post.source).collect::<std::collections::BTreeSet<_>>() { trim(db, source)? }
    Ok(added)
}

/// The facts of a backup from before there were any: a list of subscriptions.
pub(crate) fn facts_of_feeds(feeds: &Value) -> Result<Vec<Fact>> {
    let mut found = Vec::new();
    for feed in feeds.as_array().into_iter().flatten() {
        let url = feed["url"].as_str().ok_or_else(invalid)?;
        let fact = |field: &str, value: String| Fact("feed".into(), address_id(url), field.into(), 0, value);
        found.push(fact("on", "1".into()));
        found.push(fact("info", json!([url, feed["title"].as_str().unwrap_or_default(), feed["site"].as_str(), feed["added"].as_i64().unwrap_or(0)]).to_string()));
        if feed["keep"] == true { found.push(fact("keep", "1".into())) }
    }
    Ok(found)
}

fn trim(db: &Connection, source: &str) -> Result<()> {
    db.execute(
        "DELETE FROM reader_posts WHERE source=?1 AND id NOT IN (SELECT id FROM reader_posts WHERE source=?1 ORDER BY at DESC, key DESC LIMIT ?2)",
        params![source, KEPT],
    )?;
    Ok(())
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub struct Post {
    /// What names the post at its source, whatever its address or title become.
    key: String,
    url: String,
    #[serde(default)]
    title: String,
    text: String,
    /// The text with its structure, when there is one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    html: String,
    at: i64,
    /// Pictures, the quoted post and counts, as the interface shows them.
    #[serde(default)]
    data: Value,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Request {
    Open,
    /// The newest posts of one source or of all, before a time.
    Posts { source: Option<String>, unread: bool, before: Option<i64>, limit: u32 },
    /// `icon` is empty when the source is known to have none.
    Put { source: String, posts: Vec<Post>, at: i64, icon: Option<String> },
    Failed { source: String, at: i64 },
    Read { ids: Vec<i64> },
    /// Everything of one source, or of all, up to a time.
    ReadAll { source: Option<String>, until: i64 },
    Visit { source: String, at: i64 },
    Summaries { rows: Vec<Summary> },
    Full { id: i64, text: String, html: String },
    Html { id: i64 },
    Comments { id: i64 },
    SaveComments { id: i64, comments: Value },
    /// Throws posts away, or brings them back.
    Discard { ids: Vec<i64>, gone: bool },
    Note { id: i64, path: Option<String> },
    Subscribe { url: String, title: String, site: Option<String>, at: i64 },
    Remove { sources: Vec<String> },
    /// The order the reader wants, or none to go by the newest posts again.
    Order { sources: Vec<String> },
    /// An empty name gives a source its own one back.
    Rename { source: String, name: String },
    Keep { source: String, keep: bool },
    Score { source: String, score: Value },
}

#[derive(Deserialize)]
pub struct Summary {
    id: i64,
    summary: Value,
}

fn put(db: &mut Connection, source: &str, posts: &[Post], at: i64) -> Result<usize> {
    let tx = db.transaction()?;
    // Removed while its posts were on their way.
    if !tx.prepare("SELECT 1 FROM reader_sources WHERE id=?")?.exists([source])? {
        return Ok(0);
    }
    let mut fresh = 0;
    for post in posts {
        if post.key.is_empty() || !(post.url.starts_with("https://") || post.url.starts_with("http://")) {
            continue;
        }
        // Counts and corrections follow the original. What was read stays read, and a summary stays with its text.
        // It may have been read on another computer already.
        let added = tx.prepare_cached(
            "INSERT INTO reader_posts(source,key,url,title,text,at,data,html,read,gone) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,
                coalesce((SELECT value='1' FROM facts WHERE kind='post' AND id=?1 AND field='r:'||?2),0),
                coalesce((SELECT value='1' FROM facts WHERE kind='post' AND id=?1 AND field='g:'||?2),0)) ON CONFLICT(source,key) DO NOTHING",
        )?.execute(params![source, post.key, post.url, post.title, post.text, post.at, post.data.to_string(), post.html])?;
        if added == 0 {
            tx.prepare_cached(
                "UPDATE reader_posts SET summary=CASE WHEN text=?4 THEN summary END, html=CASE WHEN text=?4 AND full IS NOT NULL THEN html ELSE ?7 END, full=CASE WHEN text=?4 THEN full END, url=?2, title=?3, text=?4, data=?5 WHERE source=?1 AND key=?6",
            )?.execute(params![source, post.url, post.title, post.text, post.data.to_string(), post.key, post.html])?;
        }
        fresh += added;
    }
    trim(&tx, source)?;
    tx.execute("UPDATE reader_sources SET checked=?, failed=0 WHERE id=?", params![at, source])?;
    tx.commit()?;
    Ok(fresh)
}

fn sources(db: &Connection) -> Result<Vec<Value>> {
    db.prepare(
        "SELECT s.id,s.url,s.title,s.site,s.added,s.checked,s.failed,s.opened,s.visits,s.keep,s.score,
            count(p.id), coalesce(sum(p.read=0),0), max(p.at), s.icon, s.position, s.alias
         FROM reader_sources s LEFT JOIN reader_posts p ON p.source=s.id AND p.gone=0 GROUP BY s.id",
    )?
    .query_map([], |r| {
        let score = r.get::<_, Option<String>>(10)?.map(decode).transpose()?;
        Ok(json!({
            "id": r.get::<_, String>(0)?, "url": r.get::<_, Option<String>>(1)?, "title": r.get::<_, Option<String>>(2)?,
            "site": r.get::<_, Option<String>>(3)?, "added": r.get::<_, i64>(4)?, "checked": r.get::<_, i64>(5)?,
            "failed": r.get::<_, i64>(6)?, "opened": r.get::<_, Option<i64>>(7)?, "visits": r.get::<_, i64>(8)?,
            "keep": r.get::<_, bool>(9)?, "score": score, "total": r.get::<_, i64>(11)?, "unread": r.get::<_, i64>(12)?,
            "latest": r.get::<_, Option<i64>>(13)?, "icon": r.get::<_, Option<String>>(14)?,
            "position": r.get::<_, Option<i64>>(15)?, "alias": r.get::<_, Option<String>>(16)?,
        }))
    })?
    .collect()
}

/// The subscribed feeds, for a backup.
pub(crate) fn feeds(db: &Connection) -> Result<Vec<Value>> {
    db.prepare("SELECT url,coalesce(alias,title),site,added,keep FROM reader_sources ORDER BY added,id")?
        .query_map([], |r| {
            Ok(json!({"url": r.get::<_, String>(0)?, "title": r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                "site": r.get::<_, Option<String>>(2)?, "added": r.get::<_, i64>(3)?, "keep": r.get::<_, bool>(4)?}))
        })?
        .collect()
}

/// An X profile is known by its handle, whatever its spelling. Everything else is a feed with its own address.
fn name(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok().filter(|url| url.scheme() == "https" && url.host_str() == Some("x.com"))?;
    let handle = parsed.path().trim_matches('/');
    (!handle.is_empty() && handle.len() <= 15 && handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).then(|| format!("x:{}", handle.to_lowercase()))
}

/// What names the subscription to an address.
pub(crate) fn address_id(url: &str) -> String {
    name(url).unwrap_or_else(|| url.to_owned())
}

/// Subscribes, and takes note of it. False when the subscription is there already.
pub(crate) fn subscribe(db: &Connection, url: &str, title: &str, site: Option<&str>, at: i64) -> Result<bool> {
    let added = insert(db, url, title, site, at)?;
    if added { note_source(db, &address_id(url), facts::now(db)?)? }
    Ok(added)
}

fn insert(db: &Connection, url: &str, title: &str, site: Option<&str>, at: i64) -> Result<bool> {
    let web = |url: &str| url.len() <= 2000 && Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host());
    let hub = url.len() <= 2000 && route(url).is_some();
    if !(web(url) || hub) || title.chars().count() > 300 || site.is_some_and(|site| !web(site)) {
        return Err(invalid());
    }
    let id = address_id(url);
    Ok(db.execute("INSERT OR IGNORE INTO reader_sources(id,url,title,site,added) VALUES(?1,?2,?3,?4,?5)", params![id, url, title, site, at])? > 0)
}

pub(crate) fn execute(db: &mut Connection, request: Request) -> Result<Value> {
    match request {
        Request::Open => return Ok(json!({"sources": sources(db)?, "following": following(db)?})),
        Request::Posts { source, unread, before, limit } => {
            let mut filter = String::from("gone=0");
            let mut values: Vec<Sql> = Vec::new();
            for (test, value) in [("source=?", source.map(Sql::from)), ("at<?", before.map(Sql::from))] {
                if let Some(value) = value {
                    filter += &format!(" AND {test}");
                    values.push(value);
                }
            }
            if unread {
                filter += " AND read=0";
            }
            values.push(Sql::from(i64::from(limit.min(500))));
            let rows = db
                .prepare(&format!("SELECT id,source,key,url,title,coalesce(full,text),at,data,summary,read,full IS NOT NULL,note,
                    coalesce(html LIKE '%<a href%' OR html LIKE '%<img %' OR html LIKE '%<blockquote%',0) FROM reader_posts WHERE {filter} ORDER BY at DESC, id DESC LIMIT ?"))?
                .query_map(params_from_iter(values), |r| {
                    Ok(json!({"id": r.get::<_, i64>(0)?, "source": r.get::<_, String>(1)?, "key": r.get::<_, String>(2)?,
                        "url": r.get::<_, String>(3)?, "title": r.get::<_, String>(4)?, "text": r.get::<_, String>(5)?, "at": r.get::<_, i64>(6)?,
                        "data": decode(r.get(7)?)?, "summary": r.get::<_, Option<String>>(8)?.map(decode).transpose()?, "read": r.get::<_, bool>(9)?, "whole": r.get::<_, bool>(10)?,
                        "note": r.get::<_, Option<String>>(11)?, "rich": r.get::<_, bool>(12)?}))
                })?
                .collect::<Result<Vec<_>>>()?;
            return Ok(json!(rows));
        }
        Request::Put { source, posts, at, icon } => {
            if let Some(icon) = icon.filter(|icon| icon.is_empty() || (icon.starts_with("https://") && icon.len() <= 2000)) {
                db.execute("UPDATE reader_sources SET icon=? WHERE id=?", params![icon, source])?;
            }
            return Ok(json!(put(db, &source, &posts, at)?));
        }
        Request::Failed { source, at } => {
            // `checked` stays zero until the first success, which decides what counts as new.
            db.execute("UPDATE reader_sources SET failed=failed+1, checked=CASE WHEN checked=0 THEN 0 ELSE ? END WHERE id=?", params![at, source])?;
        }
        Request::Read { ids } => {
            let tx = db.transaction()?;
            mark(&tx, &ids, "r", true)?;
            tx.commit()?;
        }
        Request::ReadAll { source, until } => {
            // Only what is here. Another computer may have posts that nobody has seen yet.
            let tx = db.transaction()?;
            let ids = tx.prepare("SELECT id FROM reader_posts WHERE read=0 AND at<=?1 AND (?2 IS NULL OR source=?2)")?.query_map(params![until, source], |r| r.get(0))?.collect::<Result<Vec<_>>>()?;
            mark(&tx, &ids, "r", true)?;
            tx.commit()?;
        }
        Request::Visit { source, at } => {
            db.execute("UPDATE reader_sources SET opened=?, visits=visits+1 WHERE id=?", params![at, source])?;
        }
        Request::Summaries { rows } => {
            let tx = db.transaction()?;
            for row in rows {
                tx.prepare_cached("UPDATE reader_posts SET summary=? WHERE id=?")?.execute(params![row.summary.to_string(), row.id])?;
            }
            tx.commit()?;
        }
        Request::Discard { ids, gone } => {
            let tx = db.transaction()?;
            mark(&tx, &ids, "g", gone)?;
            tx.commit()?;
        }
        Request::Comments { id } => {
            return db.query_row("SELECT comments FROM reader_posts WHERE id=?", [id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten().map_or(Ok(Value::Null), decode);
        }
        Request::SaveComments { id, comments } => {
            db.execute("UPDATE reader_posts SET comments=? WHERE id=?", params![comments.to_string(), id])?;
        }
        Request::Html { id } => {
            return Ok(json!(db.query_row("SELECT html FROM reader_posts WHERE id=?", [id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten().unwrap_or_default()));
        }
        Request::Full { id, text, html } => {
            db.execute("UPDATE reader_posts SET full=?, html=? WHERE id=?", params![text, html, id])?;
        }
        Request::Note { id, path } => {
            db.execute("UPDATE reader_posts SET note=? WHERE id=?", params![path, id])?;
        }
        Request::Subscribe { url, title, site, at } => {
            let tx = db.transaction()?;
            let added = subscribe(&tx, &url, &title, site.as_deref(), at)?;
            tx.commit()?;
            return Ok(json!(added));
        }
        Request::Remove { sources } => {
            let tx = db.transaction()?;
            let at = facts::now(&tx)?;
            for source in sources {
                if tx.execute("DELETE FROM reader_sources WHERE id=?", [&source])? > 0 { facts::set(&tx, "feed", &source, "on", at, "0")? }
            }
            tx.commit()?;
        }
        Request::Rename { source, name } => {
            let name = name.trim();
            if name.chars().count() > 100 {
                return Err(invalid());
            }
            let tx = db.transaction()?;
            tx.execute("UPDATE reader_sources SET alias=nullif(?,'') WHERE id=?", params![name, source])?;
            change(&tx, &source, "alias", name)?;
            tx.commit()?;
        }
        Request::Order { sources } => {
            let tx = db.transaction()?;
            facts::set(&tx, "reader", "order", "", facts::now(&tx)?, &json!(sources).to_string())?;
            place(&tx, &sources)?;
            tx.commit()?;
        }
        Request::Keep { source, keep } => {
            let tx = db.transaction()?;
            tx.execute("UPDATE reader_sources SET keep=? WHERE id=?", params![keep, source])?;
            change(&tx, &source, "keep", if keep { "1" } else { "0" })?;
            tx.commit()?;
        }
        Request::Score { source, score } => {
            db.execute("UPDATE reader_sources SET score=? WHERE id=?", params![score.to_string(), source])?;
        }
    }
    Ok(Value::Null)
}

#[tauri::command]
pub async fn reader_store(webview: Webview, request: Request) -> std::result::Result<Value, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || execute(&mut connect(&dir)?, request).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug)]
pub struct Feed {
    /// Where the feed itself is, which may be linked from the page the reader gave.
    url: String,
    title: String,
    site: Option<String>,
    /// A picture for the feed. Empty when there is none.
    icon: Option<String>,
    posts: Vec<Post>,
}

fn one_line(html: &str, most: usize) -> String {
    let text = Document::from(html).select("body").text();
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(most).collect()
}

fn pictures(html: &str, base: &Url) -> Vec<Value> {
    Document::from(html).select("img[src]").iter().filter_map(|image| {
        // Counting pixels are no pictures.
        if ["width", "height"].iter().any(|side| image.attr(side).and_then(|value| value.parse::<u32>().ok()).is_some_and(|size| size < 40)) {
            return None;
        }
        let url = base.join(&image.attr("src")?).ok().map(crate::web_page::direct).filter(|url| url.scheme() == "https" && url.as_str().len() <= 2000)?;
        Some(json!({"image": url.as_str()}))
    }).take(4).collect()
}

/// Some feeds, such as Hacker News, give nothing but a link to the comments.
fn only_link(html: &str, base: &Url) -> Option<Url> {
    let doc = Document::from(html);
    let links = doc.select("a[href]");
    let label = links.text().trim().to_owned();
    if links.length() != 1 || label.is_empty() || doc.select("body").text().trim() != label {
        return None;
    }
    base.join(&links.attr("href")?).ok().filter(|url| matches!(url.scheme(), "http" | "https"))
}

fn entry_html(entry: &feed_rs::model::Entry) -> String {
    entry.content.as_ref().and_then(|content| content.body.clone()).or(entry.summary.as_ref().map(|summary| summary.content.clone())).unwrap_or_default()
}

fn parse(bytes: &[u8], base: &Url, now: i64) -> Option<Feed> {
    let feed = feed_rs::parser::parse(bytes).ok()?;
    let web = |href: &str| base.join(href).ok().filter(|url| matches!(url.scheme(), "http" | "https"));
    // A feed also links to itself. The other one is the site.
    let site = feed.links.iter().filter(|link| link.rel.as_deref() != Some("self")).find_map(|link| web(&link.href)).map(String::from);
    let icon = feed.logo.or(feed.icon).and_then(|image| secure(&base.join(&image.uri).ok()?));
    let publisher = feed.title.as_ref().map(|title| one_line(&title.content, 200)).unwrap_or_default();
    let posts = feed.entries.into_iter().take(KEPT as usize).filter_map(|entry| {
        let title = entry.title.as_ref().map(|title| one_line(&title.content, 300)).unwrap_or_default();
        let link = entry.links.iter().find(|link| link.rel.as_deref().is_none_or(|rel| rel == "alternate")).or(entry.links.first());
        let url = link.and_then(|link| web(&link.href)).or_else(|| web(&entry.id))?;
        let html = entry_html(&entry);
        let discussed = only_link(&html, &url);
        let comments = discussed.is_some();
        let (_, text) = crate::web_page::page_text(&format!("<article>{html}</article>"));
        let text = if comments { String::new() } else if text.is_empty() { one_line(&html, 20_000) } else { text.chars().take(20_000).collect() };
        if title.is_empty() && text.is_empty() {
            return None;
        }
        let images = pictures(&html, &url);
        let mut data = json!({});
        if !images.is_empty() { data["media"] = json!(images) }
        let author = entry.authors.first().and_then(|author| author.name.as_deref()).map(|name| one_line(name, 60)).unwrap_or_default();
        if !author.is_empty() && author != publisher && !author.contains('@') { data["author"] = json!(author) }
        if let Some(comments) = discussed { data["comments"] = json!(comments.as_str()) }
        // A date in the future would keep the post on top for good.
        let at = entry.published.or(entry.updated).map_or(now, |time| time.timestamp().as_millisecond()).min(now);
        Some(Post { key: if entry.id.is_empty() { url.to_string() } else { entry.id.chars().take(1000).collect() },
            html: if comments { String::new() } else { crate::web_page::slim(&html, &url) }, url: url.into(), title, text, at, data })
    }).collect();
    let title = feed.title.map(|title| one_line(&title.content, 200)).filter(|title| !title.is_empty())
        .unwrap_or_else(|| base.host_str().unwrap_or_default().to_owned());
    Some(Feed { url: base.to_string(), title, site, icon, posts })
}

/// The feeds a web page links to.
fn linked(html: &str, base: &Url) -> Vec<Url> {
    Document::from(html).select("link[rel~=alternate][href]").iter()
        .filter(|link| link.attr("type").is_some_and(|kind| matches!(&*kind.to_lowercase(), "application/rss+xml" | "application/atom+xml" | "application/feed+json")))
        .filter_map(|link| base.join(&link.attr("href")?).ok()).take(3).collect()
}

/// Many sites give the address of a picture without encryption, and serve it with.
fn secure(url: &Url) -> Option<String> {
    let mut url = url.clone();
    if url.scheme() == "http" { url.set_scheme("https").ok()? }
    (url.scheme() == "https" && url.as_str().len() <= 2000).then(|| url.into())
}

/// Whether this is a picture. Some servers give a page with an error, or nothing, and say that all is well.
fn picture(bytes: &[u8]) -> bool {
    let start = String::from_utf8_lossy(&bytes[..bytes.len().min(600)]).to_lowercase();
    bytes.len() > 60 && ([b"\x89PNG".as_slice(), b"\xff\xd8\xff", b"GIF8", b"\0\0\x01\0"].iter().any(|kind| bytes.starts_with(kind))
        || (bytes.starts_with(b"RIFF") && bytes[8..].starts_with(b"WEBP")) || (start.contains("<svg") && !start.contains("<html")))
}

/// Where the icon of a site can be, the best first: what its feed names, what its page names, and where it usually is.
fn icon_places(named: Option<&str>, site: Option<&Url>, page: &[String]) -> Vec<String> {
    let mut places: Vec<String> = named.into_iter().map(str::to_owned).chain(page.iter().cloned()).collect();
    if let Some((site, host)) = site.and_then(|site| Some((site, site.host_str()?))) {
        places.extend(site.join("/favicon.ico").ok().and_then(|url| secure(&url)));
        if !host.starts_with("www.") { places.push(format!("https://www.{host}/favicon.ico")) }
        // For sites that turn programs away. Only their name is asked for.
        places.push(format!("https://www.google.com/s2/favicons?domain={host}&sz=64"));
    }
    let mut seen = std::collections::HashSet::new();
    places.retain(|place| seen.insert(place.clone()));
    places
}

/// The first of them that really is a picture, or nothing.
fn site_icon(named: Option<&str>, site: Option<&str>) -> String {
    let works = |place: &String| crate::web_page::download_feed(place).is_ok_and(|(_, bytes)| picture(&bytes));
    if let Some(named) = named.map(str::to_owned).filter(works) { return named }
    let mut site = site.and_then(|site| Url::parse(site).ok());
    let mut page = Vec::new();
    if let Some((url, bytes)) = site.as_ref().and_then(|site| crate::web_page::download_feed(site.as_str()).ok()) {
        let doc = Document::from(String::from_utf8_lossy(&bytes).as_ref());
        for select in ["link[rel~='apple-touch-icon'][href]", "link[rel~='icon'][href]"] {
            page.extend(doc.select(select).iter().filter_map(|link| secure(&url.join(&link.attr("href")?).ok()?)).take(2));
        }
        site = Some(url);
    }
    icon_places(None, site.as_ref(), &page).into_iter().find(works).unwrap_or_default()
}

/// RSSHub makes feeds of sites that have none. Its own server turns readers away, so public ones run by others are
/// asked, each when the one before has not answered for a moment, and the first answer is taken. Checked from the reader's side in December 2026.
const HUBS: [&str; 5] = ["https://rsshub-balancer.virworks.moe", "https://rsshub.rssforever.com", "https://rsshub.asailor.org", "https://hub.slarker.me", "https://rsshub.app"];
/// The server that answered last.
static HUB: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// The route in `rsshub://route`.
fn route(address: &str) -> Option<&str> {
    address.strip_prefix("rsshub://").map(|route| route.trim_matches('/')).filter(|route| !route.is_empty() && !route.contains("..") && !route.contains(char::is_whitespace))
}

fn from_hub(address: &str, route: &str, own: Option<&str>, now: i64) -> std::result::Result<Feed, String> {
    let last = HUB.lock().ok().and_then(|hub| hub.clone());
    let mut hubs: Vec<&str> = Vec::new();
    for hub in own.into_iter().chain(last.as_deref()).chain(HUBS) {
        let hub = hub.trim_end_matches('/');
        if !hubs.contains(&hub) { hubs.push(hub) }
    }
    let asked: Vec<_> = hubs.iter().map(|hub| {
        let url = format!("{hub}/{route}");
        move || {
            let (base, bytes) = crate::web_page::download_feed(&url).ok()?;
            parse(&bytes, &base, now).filter(|feed| !feed.posts.is_empty())
        }
    }).collect();
    let (at, mut feed) = first(asked, std::time::Duration::from_millis(2500)).ok_or("no-rsshub")?;
    let hub = hubs[at];
    if own.map(|own| own.trim_end_matches('/')) != Some(hub) { if let Ok(mut last) = HUB.lock() { *last = Some(hub.to_owned()) } }
    // The subscription is to the route, whichever server gives it.
    feed.url = address.to_owned();
    Ok(feed)
}

/// Starts one after the other, the next as soon as one fails or takes longer than `patience`. Gives the first result and whose it is.
fn first<T: Send + 'static>(work: Vec<impl FnOnce() -> Option<T> + Send + 'static>, patience: std::time::Duration) -> Option<(usize, T)> {
    use std::sync::mpsc::{channel, RecvTimeoutError};
    let (send, receive) = channel();
    let mut waiting = work.into_iter().enumerate();
    let mut running = 0;
    let mut more = true;
    loop {
        match waiting.next().filter(|_| more) {
            Some((at, job)) => {
                let send = send.clone();
                std::thread::spawn(move || { let _ = send.send((at, job())); });
                running += 1;
            }
            None => more = false,
        }
        if running == 0 { return None }
        let answer = if more { receive.recv_timeout(patience) } else { receive.recv().map_err(|_| RecvTimeoutError::Disconnected) };
        match answer {
            Ok((at, Some(result))) => return Some((at, result)),
            Ok((_, None)) => running -= 1,
            Err(_) => {}
        }
    }
}

/// The posts of a route as JSON in the shape of the news boards.
pub(crate) fn board(address: &str) -> Option<Value> {
    let rows: Vec<_> = fetch(address, None).ok()?.posts.into_iter().map(|post| json!({"link":post.url, "title":post.title, "detail":post.text})).collect();
    Some(json!({"data":rows}))
}

fn fetch(address: &str, hub: Option<&str>) -> std::result::Result<Feed, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64);
    if let Some(route) = route(address) {
        return from_hub(address, route, hub, now);
    }
    let (url, bytes) = crate::web_page::download_feed(address)?;
    if let Some(feed) = parse(&bytes, &url, now) {
        return Ok(feed);
    }
    for link in linked(&String::from_utf8_lossy(&bytes), &url) {
        if let Ok((url, bytes)) = crate::web_page::download_feed(link.as_str()) {
            if let Some(feed) = parse(&bytes, &url, now) {
                return Ok(feed);
            }
        }
    }
    Err("no-feed".into())
}

/// Reads a feed, or the one that a web page links to. `icon` asks for its icon, which is empty when there is none.
/// `hub` is the reader's own RSSHub server.
#[tauri::command]
pub async fn reader_feed(webview: Webview, url: String, icon: bool, hub: Option<String>) -> std::result::Result<Feed, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut feed = fetch(&url, hub.as_deref())?;
        // One that was not looked at may be long gone.
        feed.icon = icon.then(|| site_icon(feed.icon.as_deref(), feed.site.as_deref()));
        Ok(feed)
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Comment {
    number: u64,
    name: String,
    avatar: Option<String>,
    at: String,
    likes: u64,
    /// The number of the comment this one answers.
    to: Option<u64>,
    html: String,
}

#[derive(Serialize)]
pub struct Comments {
    /// How many there are, which can be more than were read.
    total: u64,
    rows: Vec<Comment>,
}

/// Topics of forums that run on Discourse, such as LINUX DO: `/t/words/123`.
fn topic(address: &str) -> Option<Url> {
    let mut url = Url::parse(address).ok().filter(|url| matches!(url.scheme(), "https" | "http"))?;
    let parts: Vec<_> = url.path_segments()?.filter(|part| !part.is_empty()).map(str::to_owned).collect();
    let at = parts.iter().position(|part| part == "t")?;
    let id = parts.iter().skip(at + 1).take(2).position(|part| part.len() < 12 && part.bytes().all(|byte| byte.is_ascii_digit()))?;
    let path = parts[..=at + 1 + id].join("/");
    url.set_path(&format!("/{path}.json"));
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

fn comments_of(page: &Value, base: &Url) -> Vec<Comment> {
    page["post_stream"]["posts"].as_array().into_iter().flatten().filter_map(|post| {
        let number = post["post_number"].as_u64()?;
        // The first is the topic itself. Other types are notes such as "closed this topic".
        if number < 2 || post["post_type"].as_u64() != Some(1) || post["hidden"] == true { return None }
        let html = crate::web_page::forum_html(post["cooked"].as_str()?, base);
        if html.is_empty() { return None }
        let name = [&post["name"], &post["username"]].into_iter().find_map(|name| name.as_str().map(str::trim).filter(|name| !name.is_empty()))?;
        let avatar = post["avatar_template"].as_str().and_then(|path| secure(&base.join(&path.replace("{size}", "64")).ok()?));
        let likes = post["actions_summary"].as_array().into_iter().flatten().find(|action| action["id"] == 2).and_then(|action| action["count"].as_u64()).unwrap_or(0);
        Some(Comment { number, name: name.chars().take(60).collect(), avatar, at: post["created_at"].as_str().unwrap_or_default().to_owned(),
            likes: likes.max(post["reaction_users_count"].as_u64().unwrap_or(0)), to: post["reply_to_post_number"].as_u64().filter(|to| *to > 1), html })
    }).collect()
}

/// So many pages of twenty are read, one after the other.
const COMMENT_PAGES: u32 = 5;

fn fetch_comments(address: &str) -> std::result::Result<Comments, String> {
    let url = topic(address).ok_or("no-comments")?;
    let mut rows: Vec<Comment> = Vec::new();
    let mut total = 0;
    for page in 1..=COMMENT_PAGES {
        let mut next = url.clone();
        if page > 1 {
            next.set_query(Some(&format!("page={page}")));
            std::thread::sleep(std::time::Duration::from_millis(400));
        }
        let read = crate::web_page::download_feed(next.as_str()).and_then(|(_, bytes)| serde_json::from_slice::<Value>(&bytes).map_err(|_| "no-comments".to_owned()));
        let page_of = match read {
            Ok(page_of) if page_of["post_stream"]["posts"].is_array() => page_of,
            // What came before is still worth showing.
            _ if page > 1 => break,
            Ok(_) => return Err("no-comments".into()),
            Err(error) => return Err(error),
        };
        total = page_of["posts_count"].as_u64().unwrap_or(1).saturating_sub(1);
        let before = rows.len();
        for row in comments_of(&page_of, &url) {
            if !rows.iter().any(|known| known.number == row.number) { rows.push(row) }
        }
        if u64::from(page) * 20 > total || (page > 1 && rows.len() == before) { break }
    }
    Ok(Comments { total: total.max(rows.len() as u64), rows })
}

/// What others answered to a topic of a forum.
#[tauri::command]
pub async fn reader_comments(webview: Webview, url: String) -> std::result::Result<Comments, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || fetch_comments(&url)).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Article {
    text: String,
    html: String,
}

/// The text of one article, for a feed that gives only its title or beginning. No AI is involved.
#[tauri::command]
pub async fn reader_article(webview: Webview, url: String) -> std::result::Result<Article, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || crate::web_page::read_article(&url).map(|(text, html)| Article { text: text.chars().take(20_000).collect(), html }))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;

    fn store() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::news_store::initialize(&db).unwrap();
        db
    }
    fn send(db: &mut Connection, request: Value) -> Result<Value> {
        execute(db, serde_json::from_value(request).unwrap())
    }
    fn post(key: &str, at: i64) -> Value {
        json!({"key":key,"url":format!("https://x.com/a/status/{key}"),"text":format!("post {key}"),"at":at})
    }

    #[test]
    fn keeps_posts_by_source_with_reading_and_summaries() {
        let mut db = store();
        let now = 100 * DAY;
        for url in ["https://x.com/A", "https://x.com/b"] {
            send(&mut db, json!({"action":"subscribe","url":url,"title":"","at":1})).unwrap();
        }
        let put = json!({"action":"put","source":"x:a","at":now,"posts":[post("1", now - 10 * DAY), post("2", now - DAY)]});
        // Everything of a new source is new.
        assert_eq!(send(&mut db, put.clone()).unwrap(), 2);
        assert_eq!(send(&mut db, put).unwrap(), 0);
        assert_eq!(send(&mut db, json!({"action":"put","source":"x:a","at":now + 1,"posts":[post("3", now - 5 * DAY)]})).unwrap(), 1);
        send(&mut db, json!({"action":"put","source":"x:b","at":now,"posts":[post("9", now)]})).unwrap();
        let list = |db: &mut Connection, request: Value| send(db, request).unwrap().as_array().unwrap().iter()
            .map(|row| row["key"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(list(&mut db, json!({"action":"posts","source":"x:a","unread":false,"limit":9})), ["2", "3", "1"]);
        assert_eq!(list(&mut db, json!({"action":"posts","unread":true,"limit":9})), ["9", "2", "3", "1"]);
        assert_eq!(list(&mut db, json!({"action":"posts","unread":true,"before":now,"limit":1})), ["2"]);
        let id = send(&mut db, json!({"action":"posts","source":"x:a","unread":false,"limit":1})).unwrap()[0]["id"].clone();
        send(&mut db, json!({"action":"summaries","rows":[{"id":id,"summary":{"text":"摘要"}}]})).unwrap();
        send(&mut db, json!({"action":"read","ids":[id]})).unwrap();
        // New counts change nothing else. A corrected text needs a new summary.
        let mut again = post("2", now - DAY);
        again["data"] = json!({"likes":5});
        let first = |db: &mut Connection| send(db, json!({"action":"posts","source":"x:a","unread":false,"limit":1})).unwrap()[0].clone();
        send(&mut db, json!({"action":"put","source":"x:a","at":now + 2,"posts":[again.clone()]})).unwrap();
        let row = first(&mut db);
        assert_eq!((&row["data"]["likes"], &row["summary"]["text"], &row["read"]), (&json!(5), &json!("摘要"), &json!(true)));
        again["text"] = json!("corrected");
        send(&mut db, json!({"action":"put","source":"x:a","at":now + 3,"posts":[again]})).unwrap();
        assert_eq!(first(&mut db)["summary"], Value::Null);
        // The whole article stays while the feed repeats the same beginning.
        let row = first(&mut db);
        assert_eq!((&row["text"], &row["whole"]), (&json!("corrected"), &json!(false)));
        send(&mut db, json!({"action":"full","id":row["id"],"text":"the whole article","html":"<p>whole</p>"})).unwrap();
        let mut again = post("2", now - DAY);
        again["text"] = json!("corrected");
        send(&mut db, json!({"action":"put","source":"x:a","at":now + 4,"posts":[again]})).unwrap();
        let row = first(&mut db);
        assert_eq!((&row["text"], &row["whole"], &row["note"]), (&json!("the whole article"), &json!(true), &Value::Null));
        assert_eq!(send(&mut db, json!({"action":"html","id":row["id"]})).unwrap(), "<p>whole</p>");
        send(&mut db, json!({"action":"note","id":row["id"],"path":"/notes/a.md"})).unwrap();
        assert_eq!(first(&mut db)["note"], "/notes/a.md");
        // What was thrown away does not come back with the feed, but can be brought back.
        let gone = first(&mut db);
        let count = |db: &mut Connection| list(db, json!({"action":"posts","source":"x:a","unread":false,"limit":9})).len();
        let before = count(&mut db);
        send(&mut db, json!({"action":"discard","ids":[gone["id"]],"gone":true})).unwrap();
        assert_eq!(send(&mut db, json!({"action":"put","source":"x:a","at":now + 5,"posts":[post("2", now - DAY)]})).unwrap(), 0);
        assert_eq!(count(&mut db), before - 1);
        let open = send(&mut db, json!({"action":"open"})).unwrap();
        assert_eq!(open["sources"].as_array().unwrap().iter().find(|row| row["id"] == "x:a").unwrap()["total"], json!(before - 1));
        send(&mut db, json!({"action":"discard","ids":[gone["id"]],"gone":false})).unwrap();
        assert_eq!(count(&mut db), before);
        send(&mut db, json!({"action":"readAll","source":"x:a","until":now})).unwrap();
        assert_eq!(list(&mut db, json!({"action":"posts","unread":true,"limit":9})), ["9"]);
    }

    #[test]
    fn the_hot_list_of_the_daily_news_becomes_a_subscription_once() {
        let mut db = store();
        let ids = |db: &mut Connection| send(db, json!({"action":"open"})).unwrap()["sources"].as_array().unwrap().iter().map(|row| row["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        // Not for someone who never had the daily news.
        initialize(&db).unwrap();
        assert!(ids(&mut db).is_empty());
        // It was ended before it was asked for here.
        send(&mut db, json!({"action":"subscribe","url":"rsshub://zhihu/hot","title":"","at":1})).unwrap();
        send(&mut db, json!({"action":"remove","sources":["rsshub://zhihu/hot"]})).unwrap();
        db.execute("INSERT INTO editions VALUES(1,1,'{}')", []).unwrap();
        initialize(&db).unwrap();
        assert_eq!(ids(&mut db), ["rsshub://zhihu/hot"]);
        assert!(!follow_facts(&db).unwrap());
        send(&mut db, json!({"action":"remove","sources":["rsshub://zhihu/hot"]})).unwrap();
        initialize(&db).unwrap();
        assert!(ids(&mut db).is_empty());
    }

    #[test]
    fn counts_visits_and_failures_and_removes_a_source_with_its_posts() {
        let mut db = store();
        // Nothing comes in without a subscription.
        assert_eq!(send(&mut db, json!({"action":"put","source":"x:a","at":DAY,"posts":[post("1", 1)]})).unwrap(), 0);
        assert_eq!(send(&mut db, json!({"action":"open"})).unwrap()["sources"], json!([]));
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://x.com/A","title":"Name","at":5})).unwrap(), true);
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://x.com/a","title":"Name","at":5})).unwrap(), false);
        send(&mut db, json!({"action":"failed","source":"x:a","at":5})).unwrap();
        send(&mut db, json!({"action":"put","source":"x:a","at":DAY,"posts":(0..KEPT + 20).map(|i| post(&i.to_string(), i)).collect::<Vec<_>>()})).unwrap();
        for at in [7, 8] {
            send(&mut db, json!({"action":"visit","source":"x:a","at":at})).unwrap();
        }
        send(&mut db, json!({"action":"keep","source":"x:a","keep":true})).unwrap();
        send(&mut db, json!({"action":"score","source":"x:a","score":{"score":70}})).unwrap();
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://a.org/feed","title":"A","at":9})).unwrap(), true);
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://a.org/feed","title":"B","at":9})).unwrap(), false);
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"rsshub://cls/depth/1000","title":"C","at":9})).unwrap(), true);
        for bad in ["file:///etc/passwd", "rsshub://", "rsshub://../x"] { assert!(send(&mut db, json!({"action":"subscribe","url":bad,"title":"","at":9})).is_err()) }
        send(&mut db, json!({"action":"put","source":"rsshub://cls/depth/1000","at":DAY,"posts":[],"icon":"https://a.org/i.png"})).unwrap();
        send(&mut db, json!({"action":"put","source":"rsshub://cls/depth/1000","at":DAY,"posts":[],"icon":"http://a.org/no.png"})).unwrap();
        assert_eq!(send(&mut db, json!({"action":"open"})).unwrap()["sources"].as_array().unwrap().iter().find(|row| row["title"] == "C").unwrap()["icon"], "https://a.org/i.png");
        send(&mut db, json!({"action":"remove","sources":["rsshub://cls/depth/1000"]})).unwrap();
        let open = send(&mut db, json!({"action":"open"})).unwrap();
        let row = open["sources"].as_array().unwrap().iter().find(|row| row["id"] == "x:a").unwrap();
        assert_eq!((&row["visits"], &row["opened"], &row["failed"], &row["total"], &row["latest"]), (&json!(2), &json!(8), &json!(0), &json!(KEPT), &json!(KEPT + 19)));
        assert_eq!((&row["keep"], &row["score"]["score"]), (&json!(true), &json!(70)));
        let named = |db: &mut Connection| send(db, json!({"action":"open"})).unwrap()["sources"].as_array().unwrap().iter().find(|row| row["id"] == "x:a").unwrap()["alias"].clone();
        send(&mut db, json!({"action":"rename","source":"x:a","name":" My name "})).unwrap();
        assert_eq!((named(&mut db), feeds(&db).unwrap()[0]["title"].clone()), (json!("My name"), json!("My name")));
        send(&mut db, json!({"action":"rename","source":"x:a","name":" "})).unwrap();
        assert_eq!(named(&mut db), Value::Null);
        let places = |db: &mut Connection| {
            let open = send(db, json!({"action":"open"})).unwrap();
            ["x:a", "https://a.org/feed"].map(|id| open["sources"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap()["position"].clone())
        };
        send(&mut db, json!({"action":"order","sources":["https://a.org/feed","x:a","gone"]})).unwrap();
        assert_eq!(places(&mut db), [json!(1), json!(0)]);
        send(&mut db, json!({"action":"order","sources":[]})).unwrap();
        assert_eq!(places(&mut db), [Value::Null, Value::Null]);
        assert_eq!(feeds(&db).unwrap().len(), 2);
        send(&mut db, json!({"action":"remove","sources":["x:a"]})).unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM reader_posts", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn reads_rss_and_atom_as_plain_text_with_pictures() {
        let base = Url::parse("https://blog.example/feed.xml").unwrap();
        let rss = r#"<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
            <title>博客 &amp; 笔记</title><link>https://blog.example/</link>
            <item><title>First &lt;b&gt;post&lt;/b&gt;</title><link>/one</link><guid isPermaLink="false">id-1</guid><pubDate>Fri, 25 Dec 2026 08:00:00 GMT</pubDate>
            <content:encoded><![CDATA[<p>Hello <a href="x">there</a></p><script>bad()</script><p>第二段</p><img src="/a.png"><img src="https://t.example/p.gif" width="1">]]></content:encoded></item>
            <item><title>Later</title><link>https://blog.example/two</link><pubDate>Fri, 25 Dec 2099 08:00:00 GMT</pubDate></item></channel></rss>"#;
        let now = 1_798_300_000_000;
        let feed = parse(rss.as_bytes(), &base, now).unwrap();
        assert_eq!((feed.title.as_str(), feed.site.as_deref(), feed.posts.len()), ("博客 & 笔记", Some("https://blog.example/"), 2));
        let one = &feed.posts[0];
        assert_eq!((one.key.as_str(), one.url.as_str(), one.title.as_str(), one.text.as_str()), ("id-1", "https://blog.example/one", "First post", "Hello there\n第二段"));
        assert_eq!(one.data, json!({"media":[{"image":"https://blog.example/a.png"}]}));
        assert_eq!(one.at, 1_798_185_600_000);
        assert_eq!(feed.posts[1].at, now);
        let atom = r#"<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><link rel="self" href="https://a.org/atom"/><link href="https://a.org/"/><id>a</id><updated>2026-12-20T00:00:00Z</updated>
            <entry><title>E</title><id>tag:a.org,1</id><link href="https://a.org/e"/><updated>2026-12-20T00:00:00Z</updated><summary>S</summary></entry></feed>"#;
        let feed = parse(atom.as_bytes(), &base, now).unwrap();
        assert_eq!((feed.site.as_deref(), feed.posts[0].text.as_str()), (Some("https://a.org/"), "S"));
        let hn = r#"<rss version="2.0"><channel><title>HN</title><link>https://hn.example/</link><item><title>Story</title><link>https://a.org/s</link><description><![CDATA[<a href="https://hn.example/item?id=1">Comments</a>]]></description></item>
            <item><title>Two</title><link>https://a.org/t</link><description><![CDATA[Read <a href="https://a.org/t">this</a>]]></description></item></channel></rss>"#;
        let feed = parse(hn.as_bytes(), &base, now).unwrap();
        assert_eq!((feed.posts[0].text.as_str(), &feed.posts[0].data["comments"]), ("", &json!("https://hn.example/item?id=1")));
        assert_eq!((feed.posts[1].text.as_str(), &feed.posts[1].data), ("Read this", &json!({})));
        assert!(parse(b"<html><head><title>x</title></head></html>", &base, now).is_none());
        let page = r#"<head><link rel="alternate" type="application/rss+xml" href="/rss"><link rel="alternate" hreflang="en" href="/en"></head>"#;
        assert_eq!(linked(page, &base).iter().map(Url::as_str).collect::<Vec<_>>(), ["https://blog.example/rss"]);
    }

    /// `cargo test -- --ignored --nocapture live_articles`
    #[test]
    #[ignore]
    fn live_articles() {
        let feed = fetch("https://news.ycombinator.com/rss", None).unwrap();
        let more = ["https://www.cls.cn/detail/2573767", "https://xueqiu.com/7123126150/422451953"];
        for url in more.into_iter().chain(feed.posts.iter().take(14).map(|post| post.url.as_str())) {
            let started = std::time::Instant::now();
            match crate::web_page::read_article(url) {
                Ok((text, html)) => {
                    let line = |text: String| text.replace('\n', " / ");
                    println!("{:?} {} chars, html {} | {url}\n    {} … {}", started.elapsed(), text.chars().count(), html.len(), line(text.chars().take(110).collect()),
                        line(text.chars().rev().take(90).collect::<Vec<_>>().into_iter().rev().collect()));
                }
                Err(error) => println!("{error} | {url}"),
            }
        }
    }

    #[test]
    fn reads_the_answers_of_a_forum_topic() {
        assert_eq!(topic("https://linux.do/t/topic/3438562?u=me#x").unwrap().as_str(), "https://linux.do/t/topic/3438562.json");
        assert_eq!(topic("https://forum.example/t/some-words/42/7").unwrap().as_str(), "https://forum.example/t/some-words/42.json");
        assert_eq!(topic("https://a.example/talk/t/42").unwrap().as_str(), "https://a.example/talk/t/42.json");
        for other in ["https://a.example/t/words", "https://a.example/post/42", "file:///t/words/42"] { assert!(topic(other).is_none(), "{other}") }
        let base = Url::parse("https://linux.do/t/topic/1.json").unwrap();
        let page = json!({"post_stream":{"posts":[
            {"post_number":1,"post_type":1,"name":"A","cooked":"<p>topic</p>"},
            {"post_number":2,"post_type":1,"name":"","username":"zlex","avatar_template":"/user_avatar/x/{size}/1.png","created_at":"2026-12-27T05:37:27Z","reaction_users_count":3,
             "actions_summary":[{"id":2,"count":2}],"reply_to_post_number":1,
             "cooked":"<aside class=\"quote\"><div class=\"title\"><img class=\"avatar\" src=\"/a.png\">A:</div><blockquote><p>q</p></blockquote></aside><p>Yes <img src=\"/smile.png\" class=\"emoji\" alt=\":smile:\" width=\"20\" height=\"20\"></p><div class=\"lightbox-wrapper\"><a href=\"/big.png\"><img src=\"/s.png\"><div class=\"meta\"><span>image 690×474</span></div></a></div>"},
            {"post_number":3,"post_type":3,"name":"M","cooked":"<p>closed</p>"},
            {"post_number":4,"post_type":1,"name":"H","hidden":true,"cooked":"<p>spam</p>"},
            {"post_number":5,"post_type":1,"name":"B","reply_to_post_number":2,"cooked":"<p>No</p>"}]}});
        let rows = comments_of(&page, &base);
        assert_eq!(rows.iter().map(|row| (row.number, row.name.as_str(), row.likes, row.to)).collect::<Vec<_>>(), [(2, "zlex", 3, None), (5, "B", 0, Some(2))]);
        assert_eq!(rows[0].avatar.as_deref(), Some("https://linux.do/user_avatar/x/64/1.png"));
        assert!(rows[0].html.contains("<blockquote><p>q</p></blockquote>") && rows[0].html.contains(r#"alt=":smile:""#) && rows[0].html.contains("/s.png"), "{}", rows[0].html);
        for gone in ["690×474", "/a.png"] { assert!(!rows[0].html.contains(gone), "{gone}") }
    }

    /// `cargo test -- --ignored --nocapture live_comments`
    #[test]
    #[ignore]
    fn live_comments() {
        let found = fetch_comments("https://linux.do/t/topic/3438562").unwrap();
        println!("{} of {}, last {}", found.rows.len(), found.total, found.rows.last().unwrap().html);
    }

    #[test]
    fn takes_only_pictures_for_icons() {
        let long = |start: &[u8]| [start, &[b'x'; 80]].concat();
        assert!(picture(&long(b"\x89PNG")) && picture(&long(b"\0\0\x01\0")) && picture(&long(b"<?xml version='1.0'?><svg>")) && picture(&long(b"RIFF1234WEBP")));
        assert!(!picture(&long(b"<!DOCTYPE html><html><svg>")) && !picture(b"") && !picture(b"\x89PNG"));
        let site = Url::parse("https://36kr.com/a").unwrap();
        assert_eq!(icon_places(Some("https://a.org/i.png"), Some(&site), &["https://a.org/i.png".into()]),
            ["https://a.org/i.png", "https://36kr.com/favicon.ico", "https://www.36kr.com/favicon.ico", "https://www.google.com/s2/favicons?domain=36kr.com&sz=64"]);
        assert!(icon_places(None, None, &[]).is_empty());
    }

    #[test]
    fn a_server_that_does_not_answer_holds_nobody_up() {
        use std::time::{Duration, Instant};
        let job = |wait: u64, result: Option<&'static str>| move || { std::thread::sleep(Duration::from_millis(wait)); result };
        let start = Instant::now();
        assert_eq!(first(vec![job(3000, Some("slow")), job(5, None), job(5, Some("third")), job(0, Some("never asked"))], Duration::from_millis(40)), Some((2, "third")));
        assert!(start.elapsed() < Duration::from_millis(1500));
        // A slow one is still taken when it is the only one that answers.
        assert_eq!(first(vec![job(120, Some("slow")), job(5, None)], Duration::from_millis(20)), Some((0, "slow")));
        assert_eq!(first(vec![job(5, None), job(0, None)], Duration::from_millis(20)), None);
    }

    /// `cargo test -- --ignored --nocapture live_feeds`
    #[test]
    #[ignore]
    fn live_feeds() {
        for url in ["http://www.36kr.com/feed", "rsshub://zhihu/hot", "https://linuxdorss.longpink.com/top.xml", "https://news.ycombinator.com/rss", "https://simonwillison.net/", "https://aihot.news/feed/daily.xml", "rsshub://cls/depth/1000", "rsshub://36kr/hot-list", "rsshub://wallstreetcn/hot", "https://sspai.com/feed", "https://www.ruanyifeng.com/blog/atom.xml", "https://www.latent.space/feed", "https://www.quantamagazine.org/feed/", "https://www.technologyreview.com/feed/", "https://aeon.co/feed.rss",
            "https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml", "https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml"] {
            match fetch(url, None) {
                Ok(feed) => println!("{url}: {} | {} posts | {} chars | {:?} | icon {:?} | {:?}", feed.title, feed.posts.len(), feed.posts.first().map_or(0, |post| post.text.chars().count()), feed.url,
                    site_icon(feed.icon.as_deref(), feed.site.as_deref()), feed.posts.first().map(|post| &post.data["author"])),
                Err(error) => println!("{url}: {error}"),
            }
        }
    }
}
