//! Subscriptions, read account by account: RSS and Atom feeds, and X accounts the reader chose.
//! X accounts are sources named `x:<handle>`, feeds are named by their address. Following someone on X
//! is no subscription: a source exists only once the reader has subscribed to it.
use crate::news_store::{connect, decode, following, invalid};
use dom_query::Document;
use rusqlite::{params, params_from_iter, types::Value as Sql, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Manager, Url, Webview};

/// Posts kept of one source. Older ones have been read, or will not be any more.
const KEPT: i64 = 100;
const DAY: i64 = 86_400_000;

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
    for column in ["full", "note"] {
        if !db.prepare("SELECT 1 FROM pragma_table_info('reader_posts') WHERE name=?")?.exists([column])? {
            db.execute_batch(&format!("ALTER TABLE reader_posts ADD COLUMN {column} TEXT"))?;
        }
    }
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
    Put { source: String, posts: Vec<Post>, at: i64 },
    Failed { source: String, at: i64 },
    Read { ids: Vec<i64> },
    /// Everything of one source, or of all, up to a time.
    ReadAll { source: Option<String>, until: i64 },
    Visit { source: String, at: i64 },
    Summaries { rows: Vec<Summary> },
    Full { id: i64, text: String },
    Note { id: i64, path: Option<String> },
    Subscribe { url: String, title: String, site: Option<String>, at: i64 },
    Remove { sources: Vec<String> },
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
    let Some(checked) = tx.query_row("SELECT checked FROM reader_sources WHERE id=?", [source], |r| r.get::<_, i64>(0)).optional()? else {
        return Ok(0);
    };
    let mut fresh = 0;
    for post in posts {
        if post.key.is_empty() || !(post.url.starts_with("https://") || post.url.starts_with("http://")) {
            continue;
        }
        // A new subscription does not begin with a pile of old posts to work through.
        let read = checked == 0 && post.at < at - 2 * DAY;
        // Counts and corrections follow the original. What was read stays read, and a summary stays with its text.
        let added = tx.prepare_cached(
            "INSERT INTO reader_posts(source,key,url,title,text,at,data,read) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,key) DO NOTHING",
        )?.execute(params![source, post.key, post.url, post.title, post.text, post.at, post.data.to_string(), read])?;
        if added == 0 {
            tx.prepare_cached(
                "UPDATE reader_posts SET summary=CASE WHEN text=?4 THEN summary END, full=CASE WHEN text=?4 THEN full END, url=?2, title=?3, text=?4, data=?5 WHERE source=?1 AND key=?6",
            )?.execute(params![source, post.url, post.title, post.text, post.data.to_string(), post.key])?;
        }
        fresh += added * usize::from(!read);
    }
    tx.execute(
        "DELETE FROM reader_posts WHERE source=?1 AND id NOT IN (SELECT id FROM reader_posts WHERE source=?1 ORDER BY at DESC, id DESC LIMIT ?2)",
        params![source, KEPT],
    )?;
    tx.execute("UPDATE reader_sources SET checked=?, failed=0 WHERE id=?", params![at, source])?;
    tx.commit()?;
    Ok(fresh)
}

fn sources(db: &Connection) -> Result<Vec<Value>> {
    db.prepare(
        "SELECT s.id,s.url,s.title,s.site,s.added,s.checked,s.failed,s.opened,s.visits,s.keep,s.score,
            count(p.id), coalesce(sum(p.read=0),0), max(p.at)
         FROM reader_sources s LEFT JOIN reader_posts p ON p.source=s.id GROUP BY s.id",
    )?
    .query_map([], |r| {
        let score = r.get::<_, Option<String>>(10)?.map(decode).transpose()?;
        Ok(json!({
            "id": r.get::<_, String>(0)?, "url": r.get::<_, Option<String>>(1)?, "title": r.get::<_, Option<String>>(2)?,
            "site": r.get::<_, Option<String>>(3)?, "added": r.get::<_, i64>(4)?, "checked": r.get::<_, i64>(5)?,
            "failed": r.get::<_, i64>(6)?, "opened": r.get::<_, Option<i64>>(7)?, "visits": r.get::<_, i64>(8)?,
            "keep": r.get::<_, bool>(9)?, "score": score, "total": r.get::<_, i64>(11)?, "unread": r.get::<_, i64>(12)?,
            "latest": r.get::<_, Option<i64>>(13)?,
        }))
    })?
    .collect()
}

/// The subscribed feeds, for a backup.
pub(crate) fn feeds(db: &Connection) -> Result<Vec<Value>> {
    db.prepare("SELECT url,title,site,added,keep FROM reader_sources ORDER BY added,id")?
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

pub(crate) fn subscribe(db: &Connection, url: &str, title: &str, site: Option<&str>, at: i64) -> Result<bool> {
    let web = |url: &str| url.len() <= 2000 && Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host());
    if !web(url) || title.chars().count() > 300 || site.is_some_and(|site| !web(site)) {
        return Err(invalid());
    }
    let id = name(url).unwrap_or_else(|| url.to_owned());
    Ok(db.execute("INSERT OR IGNORE INTO reader_sources(id,url,title,site,added) VALUES(?1,?2,?3,?4,?5)", params![id, url, title, site, at])? > 0)
}

pub(crate) fn keep(db: &Connection, source: &str, keep: bool) -> Result<()> {
    db.execute("UPDATE reader_sources SET keep=?1 WHERE id=?2 OR url=?2", params![keep, source])?;
    Ok(())
}

fn execute(db: &mut Connection, request: Request) -> Result<Value> {
    match request {
        Request::Open => return Ok(json!({"sources": sources(db)?, "following": following(db)?})),
        Request::Posts { source, unread, before, limit } => {
            let mut filter = String::from("1");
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
            values.push(Sql::from(i64::from(limit.min(200))));
            let rows = db
                .prepare(&format!("SELECT id,source,key,url,title,coalesce(full,text),at,data,summary,read,full IS NOT NULL,note FROM reader_posts WHERE {filter} ORDER BY at DESC, id DESC LIMIT ?"))?
                .query_map(params_from_iter(values), |r| {
                    Ok(json!({"id": r.get::<_, i64>(0)?, "source": r.get::<_, String>(1)?, "key": r.get::<_, String>(2)?,
                        "url": r.get::<_, String>(3)?, "title": r.get::<_, String>(4)?, "text": r.get::<_, String>(5)?, "at": r.get::<_, i64>(6)?,
                        "data": decode(r.get(7)?)?, "summary": r.get::<_, Option<String>>(8)?.map(decode).transpose()?, "read": r.get::<_, bool>(9)?, "whole": r.get::<_, bool>(10)?,
                        "note": r.get::<_, Option<String>>(11)?}))
                })?
                .collect::<Result<Vec<_>>>()?;
            return Ok(json!(rows));
        }
        Request::Put { source, posts, at } => return Ok(json!(put(db, &source, &posts, at)?)),
        Request::Failed { source, at } => {
            // `checked` stays zero until the first success, which decides what counts as new.
            db.execute("UPDATE reader_sources SET failed=failed+1, checked=CASE WHEN checked=0 THEN 0 ELSE ? END WHERE id=?", params![at, source])?;
        }
        Request::Read { ids } => {
            let tx = db.transaction()?;
            for id in ids {
                tx.prepare_cached("UPDATE reader_posts SET read=1 WHERE id=?")?.execute([id])?;
            }
            tx.commit()?;
        }
        Request::ReadAll { source, until } => {
            db.execute("UPDATE reader_posts SET read=1 WHERE read=0 AND at<=?1 AND (?2 IS NULL OR source=?2)", params![until, source])?;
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
        Request::Full { id, text } => {
            db.execute("UPDATE reader_posts SET full=? WHERE id=?", params![text, id])?;
        }
        Request::Note { id, path } => {
            db.execute("UPDATE reader_posts SET note=? WHERE id=?", params![path, id])?;
        }
        Request::Subscribe { url, title, site, at } => return Ok(json!(subscribe(db, &url, &title, site.as_deref(), at)?)),
        Request::Remove { sources } => {
            let tx = db.transaction()?;
            for source in sources {
                tx.execute("DELETE FROM reader_sources WHERE id=?", [source])?;
            }
            tx.commit()?;
        }
        Request::Keep { source, keep: value } => keep(db, &source, value)?,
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
        let url = base.join(&image.attr("src")?).ok().filter(|url| url.scheme() == "https" && url.as_str().len() <= 2000)?;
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

/// One post as its feed gives it, with the address its links start from.
fn from_feed(address: &str, key: &str) -> Option<Page> {
    let (base, bytes) = crate::web_page::download_feed(address).ok()?;
    let feed = feed_rs::parser::parse(&bytes[..]).ok()?;
    let entry = feed.entries.into_iter().find(|entry| entry.id == key)?;
    let url = entry.links.first().and_then(|link| base.join(&link.href).ok()).unwrap_or(base);
    Some(Page { url: url.into(), html: entry_html(&entry) })
}

fn parse(bytes: &[u8], base: &Url, now: i64) -> Option<Feed> {
    let feed = feed_rs::parser::parse(bytes).ok()?;
    let web = |href: &str| base.join(href).ok().filter(|url| matches!(url.scheme(), "http" | "https"));
    // A feed also links to itself. The other one is the site.
    let site = feed.links.iter().filter(|link| link.rel.as_deref() != Some("self")).find_map(|link| web(&link.href)).map(String::from);
    let posts = feed.entries.into_iter().take(KEPT as usize).filter_map(|entry| {
        let title = entry.title.as_ref().map(|title| one_line(&title.content, 300)).unwrap_or_default();
        let link = entry.links.iter().find(|link| link.rel.as_deref().is_none_or(|rel| rel == "alternate")).or(entry.links.first());
        let url = link.and_then(|link| web(&link.href)).or_else(|| web(&entry.id))?;
        let html = entry_html(&entry);
        let comments = only_link(&html, &url);
        let (_, text) = crate::web_page::page_text(&format!("<article>{html}</article>"));
        let text = if comments.is_some() { String::new() } else if text.is_empty() { one_line(&html, 20_000) } else { text.chars().take(20_000).collect() };
        if title.is_empty() && text.is_empty() {
            return None;
        }
        let images = pictures(&html, &url);
        let mut data = json!({});
        if !images.is_empty() { data["media"] = json!(images) }
        if let Some(comments) = comments { data["comments"] = json!(comments.as_str()) }
        // A date in the future would keep the post on top for good.
        let at = entry.published.or(entry.updated).map_or(now, |time| time.timestamp().as_millisecond()).min(now);
        Some(Post { key: if entry.id.is_empty() { url.to_string() } else { entry.id.chars().take(1000).collect() },
            url: url.into(), title, text, at, data })
    }).collect();
    let title = feed.title.map(|title| one_line(&title.content, 200)).filter(|title| !title.is_empty())
        .unwrap_or_else(|| base.host_str().unwrap_or_default().to_owned());
    Some(Feed { url: base.to_string(), title, site, posts })
}

/// The feeds a web page links to.
fn linked(html: &str, base: &Url) -> Vec<Url> {
    Document::from(html).select("link[rel~=alternate][href]").iter()
        .filter(|link| link.attr("type").is_some_and(|kind| matches!(&*kind.to_lowercase(), "application/rss+xml" | "application/atom+xml" | "application/feed+json")))
        .filter_map(|link| base.join(&link.attr("href")?).ok()).take(3).collect()
}

fn fetch(address: &str) -> std::result::Result<Feed, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64);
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

/// Reads a feed, or the one that a web page links to.
#[tauri::command]
pub async fn reader_feed(webview: Webview, url: String) -> std::result::Result<Feed, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || fetch(&url)).await.map_err(|e| e.to_string())?
}

/// The text of one article, for a feed that gives only its title or beginning. No AI is involved.
#[tauri::command]
pub async fn reader_article(webview: Webview, url: String) -> std::result::Result<String, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || crate::web_page::read_page(&url).map(|page| page.into_text().chars().take(20_000).collect()))
        .await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Page {
    url: String,
    html: String,
}

/// The article as HTML, to be saved as a note. A feed that has the whole text gives it cleaner than
/// the page around it, and without asking a site that turns readers away. `feed` is left out where it does not.
#[tauri::command]
pub async fn reader_page(webview: Webview, url: String, feed: Option<String>, key: String) -> std::result::Result<Page, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || match feed.and_then(|feed| from_feed(&feed, &key)) {
        Some(page) => Ok(page),
        None => crate::web_page::article_html(&url).map(|(url, html)| Page { url, html }),
    })
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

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
        // Of a new source only the last two days are new.
        assert_eq!(send(&mut db, put.clone()).unwrap(), 1);
        assert_eq!(send(&mut db, put).unwrap(), 0);
        assert_eq!(send(&mut db, json!({"action":"put","source":"x:a","at":now + 1,"posts":[post("3", now - 5 * DAY)]})).unwrap(), 1);
        send(&mut db, json!({"action":"put","source":"x:b","at":now,"posts":[post("9", now)]})).unwrap();
        let list = |db: &mut Connection, request: Value| send(db, request).unwrap().as_array().unwrap().iter()
            .map(|row| row["key"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(list(&mut db, json!({"action":"posts","source":"x:a","unread":false,"limit":9})), ["2", "3", "1"]);
        assert_eq!(list(&mut db, json!({"action":"posts","unread":true,"limit":9})), ["9", "2", "3"]);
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
        send(&mut db, json!({"action":"full","id":row["id"],"text":"the whole article"})).unwrap();
        let mut again = post("2", now - DAY);
        again["text"] = json!("corrected");
        send(&mut db, json!({"action":"put","source":"x:a","at":now + 4,"posts":[again]})).unwrap();
        let row = first(&mut db);
        assert_eq!((&row["text"], &row["whole"], &row["note"]), (&json!("the whole article"), &json!(true), &Value::Null));
        send(&mut db, json!({"action":"note","id":row["id"],"path":"/notes/a.md"})).unwrap();
        assert_eq!(first(&mut db)["note"], "/notes/a.md");
        send(&mut db, json!({"action":"readAll","source":"x:a","until":now})).unwrap();
        assert_eq!(list(&mut db, json!({"action":"posts","unread":true,"limit":9})), ["9"]);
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
        send(&mut db, json!({"action":"put","source":"x:a","at":DAY,"posts":(0..120).map(|i| post(&i.to_string(), i)).collect::<Vec<_>>()})).unwrap();
        for at in [7, 8] {
            send(&mut db, json!({"action":"visit","source":"x:a","at":at})).unwrap();
        }
        send(&mut db, json!({"action":"keep","source":"x:a","keep":true})).unwrap();
        send(&mut db, json!({"action":"score","source":"x:a","score":{"score":70}})).unwrap();
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://a.org/feed","title":"A","at":9})).unwrap(), true);
        assert_eq!(send(&mut db, json!({"action":"subscribe","url":"https://a.org/feed","title":"B","at":9})).unwrap(), false);
        assert!(send(&mut db, json!({"action":"subscribe","url":"file:///etc/passwd","title":"","at":9})).is_err());
        let open = send(&mut db, json!({"action":"open"})).unwrap();
        let row = open["sources"].as_array().unwrap().iter().find(|row| row["id"] == "x:a").unwrap();
        assert_eq!((&row["visits"], &row["opened"], &row["failed"], &row["total"], &row["latest"]), (&json!(2), &json!(8), &json!(0), &json!(100), &json!(119)));
        assert_eq!((&row["keep"], &row["score"]["score"]), (&json!(true), &json!(70)));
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
        let feed = fetch("https://news.ycombinator.com/rss").unwrap();
        for post in feed.posts.iter().take(12) {
            let started = std::time::Instant::now();
            let text = crate::web_page::read_page(&post.url).map(|page| page.into_text());
            println!("{:?} {:?} {} {}", started.elapsed(), text.as_ref().map(|text| text.chars().count()), post.title,
                text.as_deref().unwrap_or_default().chars().take(90).collect::<String>().replace('\n', " / "));
        }
    }

    /// `cargo test -- --ignored --nocapture live_feeds`
    #[test]
    #[ignore]
    fn live_feeds() {
        for url in ["https://news.ycombinator.com/rss", "https://simonwillison.net/", "https://aihot.news/feed/daily.xml",
            "https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml", "https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml"] {
            match fetch(url) {
                Ok(feed) => println!("{url}: {} | {} posts | {} chars | {:?}", feed.title, feed.posts.len(), feed.posts.first().map_or(0, |post| post.text.chars().count()), feed.url),
                Err(error) => println!("{url}: {error}"),
            }
        }
    }
}
