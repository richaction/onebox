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
        let added = tx.prepare_cached(
            "INSERT INTO reader_posts(source,key,url,title,text,at,data,read,html) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source,key) DO NOTHING",
        )?.execute(params![source, post.key, post.url, post.title, post.text, post.at, post.data.to_string(), false, post.html])?;
        if added == 0 {
            tx.prepare_cached(
                "UPDATE reader_posts SET summary=CASE WHEN text=?4 THEN summary END, html=CASE WHEN text=?4 AND full IS NOT NULL THEN html ELSE ?7 END, full=CASE WHEN text=?4 THEN full END, url=?2, title=?3, text=?4, data=?5 WHERE source=?1 AND key=?6",
            )?.execute(params![source, post.url, post.title, post.text, post.data.to_string(), post.key, post.html])?;
        }
        fresh += added;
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

pub(crate) fn subscribe(db: &Connection, url: &str, title: &str, site: Option<&str>, at: i64) -> Result<bool> {
    let web = |url: &str| url.len() <= 2000 && Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host());
    let hub = url.len() <= 2000 && route(url).is_some();
    if !(web(url) || hub) || title.chars().count() > 300 || site.is_some_and(|site| !web(site)) {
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
        Request::Discard { ids, gone } => {
            let tx = db.transaction()?;
            for id in ids {
                tx.prepare_cached("UPDATE reader_posts SET gone=? WHERE id=?")?.execute(params![gone, id])?;
            }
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
        Request::Subscribe { url, title, site, at } => return Ok(json!(subscribe(db, &url, &title, site.as_deref(), at)?)),
        Request::Remove { sources } => {
            let tx = db.transaction()?;
            for source in sources {
                tx.execute("DELETE FROM reader_sources WHERE id=?", [source])?;
            }
            tx.commit()?;
        }
        Request::Rename { source, name } => {
            let name = name.trim();
            if name.chars().count() > 100 {
                return Err(invalid());
            }
            db.execute("UPDATE reader_sources SET alias=nullif(?,'') WHERE id=?", params![name, source])?;
        }
        Request::Order { sources } => {
            let tx = db.transaction()?;
            tx.execute("UPDATE reader_sources SET position=NULL", [])?;
            for (position, source) in sources.iter().enumerate() {
                tx.prepare_cached("UPDATE reader_sources SET position=? WHERE id=?")?.execute(params![position as i64, source])?;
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

/// The icon a website names, or the one where it usually is.
fn site_icon(site: &str) -> String {
    let Ok((url, bytes)) = crate::web_page::download_feed(site) else { return String::new() };
    let doc = Document::from(String::from_utf8_lossy(&bytes).as_ref());
    let named = ["link[rel~='apple-touch-icon'][href]", "link[rel~='icon'][href]"].iter()
        .find_map(|select| doc.select(select).iter().find_map(|link| secure(&url.join(&link.attr("href")?).ok()?)));
    named.or_else(|| secure(&url.join("/favicon.ico").ok()?)).unwrap_or_default()
}

/// RSSHub makes feeds of sites that have none. Its own server turns readers away, so public ones run by others are
/// asked, each when the one before did not answer. Checked from the reader's side in December 2026.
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
    for hub in hubs {
        let Ok((base, bytes)) = crate::web_page::download_feed(&format!("{hub}/{route}")) else { continue };
        let Some(mut feed) = parse(&bytes, &base, now).filter(|feed| !feed.posts.is_empty()) else { continue };
        if own != Some(hub) { if let Ok(mut last) = HUB.lock() { *last = Some(hub.to_owned()) } }
        // The subscription is to the route, whichever server gives it.
        feed.url = address.to_owned();
        return Ok(feed);
    }
    Err("no-rsshub".into())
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

/// Reads a feed, or the one that a web page links to. `icon` asks for the icon of the site where the feed has none.
/// `hub` is the reader's own RSSHub server.
#[tauri::command]
pub async fn reader_feed(webview: Webview, url: String, icon: bool, hub: Option<String>) -> std::result::Result<Feed, String> {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut feed = fetch(&url, hub.as_deref())?;
        if icon && feed.icon.is_none() { feed.icon = Some(feed.site.as_deref().map(site_icon).unwrap_or_default()) }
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

    /// `cargo test -- --ignored --nocapture live_feeds`
    #[test]
    #[ignore]
    fn live_feeds() {
        for url in ["https://news.ycombinator.com/rss", "https://simonwillison.net/", "https://aihot.news/feed/daily.xml", "rsshub://cls/depth/1000", "rsshub://36kr/hot-list/24", "rsshub://wallstreetcn/hot",
            "https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml", "https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml"] {
            match fetch(url, None) {
                Ok(feed) => println!("{url}: {} | {} posts | {} chars | {:?} | icon {:?} | {:?}", feed.title, feed.posts.len(), feed.posts.first().map_or(0, |post| post.text.chars().count()), feed.url,
                    feed.icon.or_else(|| feed.site.as_deref().map(site_icon)), feed.posts.first().map(|post| &post.data["author"])),
                Err(error) => println!("{url}: {error}"),
            }
        }
    }
}
