//! One portable file with every saved brief, the X accounts and their ratings.
//! Restoring merges: it adds what is missing and never drops what is already here.
use crate::news_store::{accounts, connect, decode, documents, invalid, load, load_x, save_accounts, store, Account};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::Path;
use tauri::{Manager, Webview};

type Reply = std::result::Result<Value, String>;
const FORMAT: &str = "onebox-news-backup";
const LIMIT: u64 = 1024 * 1024 * 1024;

fn slots(db: &Connection, query: &str) -> Result<Vec<i64>> {
    db.prepare(query)?.query_map([], |r| r.get(0))?.collect()
}

fn collect(db: &mut Connection) -> Result<Value> {
    // One read transaction, so that a brief saved meanwhile is either in or out.
    let tx = db.transaction()?;
    let editions = slots(&tx, "SELECT slot FROM editions ORDER BY slot")?
        .into_iter()
        .map(|slot| load(&tx, slot))
        .collect::<Result<Vec<_>>>()?;
    let briefs = slots(&tx, "SELECT slot FROM x_briefs ORDER BY slot")?
        .into_iter()
        .map(|slot| load_x(&tx, slot))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"format":FORMAT,"version":1,"editions":editions,"xBriefs":briefs,"accounts":accounts(&tx)?,
        "xRecords":documents(&tx, "x_records", 0)?,"xReviews":documents(&tx, "x_reviews", 0)?}))
}

fn stories(edition: &Value) -> impl Iterator<Item = &Value> {
    ["stories", "extra"].into_iter().flat_map(|key| edition[key].as_array().into_iter().flatten())
}

/// How much of an edition GPT has finished. The fuller copy of a brief is kept.
fn finished(edition: &Value) -> usize {
    stories(edition)
        .map(|story| usize::from(story["analysis"].is_object()) * 2 + usize::from(story["digest"].is_object()))
        .sum()
}

// The app opens these links and relies on these shapes, so a damaged or edited file must not get in.
fn valid_edition(edition: &Value) -> bool {
    let link = |feed: &str, url: &str| match feed {
        "x" => url.starts_with("https://x.com/"),
        "zhihu" => url.starts_with("https://www.zhihu.com/question/"),
        "zhihu_search" => url.starts_with("https://www.zhihu.com/search?type=content&q="),
        _ => false,
    };
    edition["missing"].is_array()
        && edition["stories"].is_array()
        && edition["fetched"].is_i64()
        && stories(edition).all(|story| {
            story["listings"].as_array().is_some_and(|rows| {
                !rows.is_empty()
                    && rows.iter().all(|row| {
                        row["title"].is_string()
                            && row["summary"].is_string()
                            && row["rank"].is_i64()
                            && link(row["feed"].as_str().unwrap_or(""), row["url"].as_str().unwrap_or(""))
                    })
            })
        })
}

fn valid_brief(brief: &Value) -> bool {
    let text = |value: &Value, keys: &[&str]| keys.iter().all(|key| value[*key].is_string());
    let post = |post: &Value| {
        text(post, &["id", "handle", "name", "text"])
            && post["at"].is_i64()
            && post["likes"].is_number()
            && post["url"].as_str().is_some_and(|url| url.starts_with("https://x.com/"))
    };
    ["slot", "fetched", "accounts", "read"].iter().all(|key| brief[*key].is_i64())
        && brief["items"].as_array().is_some_and(|items| {
            items.iter().all(|item| {
                text(item, &["kind", "title", "overview", "reason", "action"])
                    && item["points"].as_array().is_some_and(|points| points.iter().all(Value::is_string))
                    && item["posts"].as_array().is_some_and(|posts| !posts.is_empty() && posts.iter().all(post))
            })
        })
}

fn merge(db: &mut Connection, backup: &Value) -> Result<Value> {
    let list = |key: &str| backup[key].as_array().cloned().ok_or_else(invalid);
    let (editions, briefs) = (list("editions")?, list("xBriefs")?);
    if !editions.iter().all(valid_edition) || !briefs.iter().all(valid_brief) {
        return Err(invalid());
    }
    let people: Vec<Account> = serde_json::from_value(backup["accounts"].clone()).map_err(|_| invalid())?;
    // All or nothing: a file that fails halfway changes nothing.
    let tx = db.transaction()?;
    let (mut zhihu, mut x) = (0, 0);
    for edition in editions {
        let slot = edition["slot"].as_i64().ok_or_else(invalid)?;
        let known: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM editions WHERE slot=?)", [slot], |r| r.get(0))?;
        if known {
            if finished(&load(&tx, slot)?) >= finished(&edition) {
                continue;
            }
            tx.execute("DELETE FROM editions WHERE slot=?", [slot])?;
        }
        store(&tx, edition, true)?;
        zhihu += 1;
    }
    for brief in briefs {
        let slot = brief["slot"].as_i64().ok_or_else(invalid)?;
        let count = |brief: &Value| brief["items"].as_array().map_or(0, Vec::len);
        let known = tx
            .query_row("SELECT data FROM x_briefs WHERE slot=?", [slot], |r| r.get::<_, String>(0))
            .optional()?
            .map(decode)
            .transpose()?;
        if known.is_some_and(|old| count(&old) >= count(&brief)) {
            continue;
        }
        tx.execute("INSERT OR REPLACE INTO x_briefs VALUES(?,?)", params![slot, brief.to_string()])?;
        x += 1;
    }
    // Backups from before the reviews have neither of these.
    for (key, table, time, body) in [("xRecords", "x_records", "slot", "accounts"), ("xReviews", "x_reviews", "at", "scores")] {
        for row in backup[key].as_array().into_iter().flatten() {
            let at = row[time].as_i64().filter(|_| row[body].is_object() || row[body].is_array()).ok_or_else(invalid)?;
            tx.execute(&format!("INSERT OR IGNORE INTO {table} VALUES(?,?)"), params![at, row.to_string()])?;
        }
    }
    let changed = save_accounts(&tx, people)?;
    tx.commit()?;
    Ok(json!({"zhihu":zhihu,"x":x,"accounts":changed}))
}

fn write(db: &mut Connection, path: &Path) -> Reply {
    let backup = collect(db).map_err(|e| e.to_string())?;
    // Replace an older backup only once the new one is complete.
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("Invalid path")?).map_err(|e| e.to_string())?;
    let mut gzip = GzEncoder::new(&mut file, Compression::default());
    gzip.write_all(backup.to_string().as_bytes())
        .and_then(|()| gzip.finish().map(|_| ()))
        .map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    let count = |key: &str| backup[key].as_array().map_or(0, Vec::len);
    Ok(json!({"zhihu":count("editions"),"x":count("xBriefs"),"accounts":count("accounts")}))
}

fn read(path: &Path) -> Reply {
    let unreadable = || "这不是有效的 Onebox 备份文件，没有改动任何数据。".to_string();
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut text = String::new();
    GzDecoder::new(file).take(LIMIT).read_to_string(&mut text).map_err(|_| unreadable())?;
    let backup: Value = serde_json::from_str(&text).map_err(|_| unreadable())?;
    if backup["format"] != FORMAT {
        return Err(unreadable());
    }
    if backup["version"] != 1 {
        return Err("这个备份来自更新版本的 Onebox，请先升级。".into());
    }
    Ok(backup)
}

async fn run(webview: Webview, job: impl FnOnce(&mut Connection) -> Reply + Send + 'static) -> Reply {
    if webview.label() != "main" {
        return Err("Unknown window".into());
    }
    let dir = webview.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || job(&mut connect(&dir)?)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn news_backup(webview: Webview, path: String) -> Reply {
    run(webview, move |db| write(db, Path::new(&path))).await
}

#[tauri::command]
pub async fn news_restore(webview: Webview, path: String) -> Reply {
    run(webview, move |db| {
        let backup = read(Path::new(&path))?;
        merge(db, &backup).map_err(|_| "备份内容不完整，没有改动任何数据。".to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::news_store::{execute, initialize, Request};

    fn edition(slot: i64, analysis: Value) -> Value {
        json!({"slot":slot,"fetched":slot + 10,"missing":[],"stories":[{"heat":3,"update":false,"analysis":analysis,"listings":[
            {"feed":"zhihu","externalId":"33","url":"https://www.zhihu.com/question/33","title":"标题","summary":"摘要","rank":3}]}],"extra":[]})
    }

    fn brief(slot: i64, titles: &[&str]) -> Value {
        let items: Vec<_> = titles
            .iter()
            .map(|title| json!({"kind":"ai","title":title,"overview":"o","points":[],"reason":"r","action":"",
                "posts":[{"id":"1","handle":"a","name":"A","text":"t","at":5,"likes":1,"url":"https://x.com/a/status/1"}]}))
            .collect();
        json!({"slot":slot,"fetched":slot,"accounts":1,"read":1,"posts":1,"items":items})
    }

    fn database(editions: Vec<Value>, briefs: Vec<Value>, people: Value) -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        for edition in editions {
            execute(&mut db, Request::Save { edition }).unwrap();
        }
        for brief in briefs {
            execute(&mut db, Request::XSave { brief }).unwrap();
        }
        let accounts = serde_json::from_value(people).unwrap();
        execute(&mut db, Request::XAccounts { accounts }).unwrap();
        db
    }

    #[test]
    fn moves_everything_to_another_computer_and_merges_what_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.onebox-backup");
        let done = json!({"title":"t","overview":"总结"});
        let mut old = database(
            vec![edition(1, done.clone()), edition(2, done.clone())],
            vec![brief(1, &["a", "b"]), brief(2, &["c"])],
            json!([{"handle":"dotey","following":true,"updated":9},{"handle":"theo","following":false,"updated":3}]),
        );
        execute(&mut old, serde_json::from_value(json!({"action":"xRecord","record":{"slot":3,"accounts":{"a":{"posts":1}}}})).unwrap()).unwrap();
        execute(&mut old, serde_json::from_value(json!({"action":"xReview","review":{"at":4,"scores":[]}})).unwrap()).unwrap();
        assert_eq!(write(&mut old, &path).unwrap(), json!({"zhihu":2,"x":2,"accounts":2}));
        // An empty computer receives an exact copy.
        let mut empty = database(vec![], vec![], json!([]));
        assert_eq!(merge(&mut empty, &read(&path).unwrap()).unwrap(), json!({"zhihu":2,"x":2,"accounts":2}));
        let moved = execute(&mut empty, Request::XOpen).unwrap();
        assert_eq!((&moved["records"][0]["accounts"]["a"]["posts"], &moved["reviews"][0]["at"]), (&json!(1), &json!(4)));
        assert_eq!(collect(&mut empty).unwrap(), collect(&mut old).unwrap());
        // One in use keeps its own newer or fuller data.
        let mut used = database(
            vec![edition(1, Value::Null), edition(2, done), edition(3, Value::Null)],
            vec![brief(1, &["x", "y", "z"])],
            json!([{"handle":"theo","following":true,"updated":5}]),
        );
        assert_eq!(merge(&mut used, &read(&path).unwrap()).unwrap(), json!({"zhihu":1,"x":1,"accounts":1}));
        let now = collect(&mut used).unwrap();
        assert_eq!(now["editions"].as_array().unwrap().len(), 3);
        assert_eq!(now["editions"][0]["stories"][0]["analysis"]["overview"], "总结");
        assert_eq!(now["xBriefs"][0]["items"].as_array().unwrap().len(), 3);
        assert_eq!(now["accounts"][0]["following"], true);
        // Restoring twice adds nothing more.
        let again = merge(&mut used, &read(&path).unwrap()).unwrap();
        assert_eq!((&again["zhihu"], &again["x"]), (&json!(0), &json!(0)));
        assert_eq!(collect(&mut used).unwrap(), now);
    }

    #[test]
    fn a_damaged_or_foreign_file_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("b");
        std::fs::write(&path, "hello").unwrap();
        assert!(read(&path).is_err());
        let mut db = database(vec![], vec![], json!([]));
        let mut unsafe_link = brief(2, &["b"]);
        unsafe_link["items"][0]["posts"][0]["url"] = json!("file:///etc/passwd");
        let backup = json!({"editions":[edition(1, Value::Null)],"xBriefs":[brief(1, &["a"]), unsafe_link],"accounts":[]});
        assert!(merge(&mut db, &backup).is_err());
        let backup = json!({"editions":[edition(1, Value::Null)],"xBriefs":[],"accounts":[{"handle":"a/b","updated":1}]});
        assert!(merge(&mut db, &backup).is_err());
        assert_eq!(collect(&mut db).unwrap()["editions"], json!([]));
    }

    #[test]
    #[ignore = "copies the real archive: ONEBOX_TEST_NEWS_DB"]
    fn live_round_trip() {
        let path = std::env::var("ONEBOX_TEST_NEWS_DB").unwrap();
        let mut real = Connection::open(path).unwrap();
        initialize(&real).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("live");
        println!("{} · {} bytes", write(&mut real, &file).unwrap(), std::fs::metadata(&file).unwrap().len());
        let mut copy = database(vec![], vec![], json!([]));
        println!("{}", merge(&mut copy, &read(&file).unwrap()).unwrap());
        assert_eq!(collect(&mut copy).unwrap(), collect(&mut real).unwrap());
    }
}
