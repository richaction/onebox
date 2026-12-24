//! Recent public posts of one X account, read through FxTwitter's free API.
//! Only a handle from the reader's account list leaves this computer.
use super::download;
use serde_json::{json, Value};

fn own_posts(handle: &str, results: &Value) -> Vec<Value> {
    results
        .as_array()
        .into_iter()
        .flatten()
        .filter(|post| {
            // This timeline also carries reposts and the other side of conversations.
            post["type"] == "status"
                && post["reposted_by"].is_null()
                && post["author"]["screen_name"]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(handle))
        })
        .filter_map(|post| {
            let parent = &post["replying_to"];
            // A reply to oneself continues a thread. Other replies need their context.
            let continues = parent["screen_name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(handle));
            if !parent.is_null() && !continues {
                return None;
            }
            let quote = &post["quote"];
            Some(json!({
                "id": post["id"].as_str()?,
                "text": post["text"].as_str()?,
                "at": post["created_timestamp"].as_i64()? * 1000,
                "likes": post["likes"], "reposts": post["reposts"], "replies": post["replies"],
                "sensitive": post["possibly_sensitive"] == true,
                "parent": parent["status"],
                "quote": quote["text"].as_str().map(|text| json!({
                    "handle": quote["author"]["screen_name"], "text": text })),
            }))
        })
        .collect()
}

/// Whom this account reposted. That is how new accounts are found.
fn shared(handle: &str, results: &Value) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for post in results.as_array().into_iter().flatten().filter(|post| !post["reposted_by"].is_null()) {
        let Some(author) = post["author"]["screen_name"].as_str().filter(|name| valid(name)) else { continue };
        if !author.eq_ignore_ascii_case(handle) && !found.iter().any(|name| name == author) {
            found.push(author.to_owned());
        }
    }
    found
}

fn read(url: &str) -> Option<Value> {
    let (_, bytes) = download(url, "Accept: application/json").ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn valid(handle: &str) -> bool {
    !handle.is_empty() && handle.len() <= 15 && handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn person(user: &Value) -> Option<String> {
    let handle = user["screen_name"].as_str().filter(|handle| valid(handle))?;
    let short = |key: &str, limit| {
        user[key].as_str().map(|text| text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(limit).collect::<String>())
    };
    Some(json!({ "handle": handle, "name": short("name", 60), "followers": user["followers"].as_i64(),
        "description": short("description", 200) }).to_string())
}

/// Who an account is, from its handle or from one of its posts.
pub(super) fn profile(handle: Option<&str>, post: Option<&str>) -> Result<String, String> {
    if handle.is_some_and(|handle| !valid(handle))
        || post.is_some_and(|id| id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()))
        || handle.or(post).is_none()
    {
        return Err("Invalid account".into());
    }
    let same = |user: &Value| handle.is_none_or(|handle| {
        user["screen_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(handle))
    });
    // The service at times reports an existing account as missing. Ask again, and by other routes.
    let mut pages = Vec::new();
    if let Some(id) = post { pages.push(format!("https://api.fxtwitter.com/2/status/{id}")) }
    if let Some(handle) = handle {
        let base = format!("https://api.fxtwitter.com/2/profile/{handle}");
        pages.extend([base.clone(), format!("{base}/media?count=5"), format!("{base}/statuses?with_replies=1&count=20"), base]);
    } else {
        pages.extend(pages.clone());
    }
    for (attempt, url) in pages.iter().enumerate() {
        if attempt > 0 { std::thread::sleep(std::time::Duration::from_millis(900)) }
        let Some(page) = read(url) else { continue };
        let authors = page["results"].as_array().into_iter().flatten().map(|post| &post["author"]);
        let found = [&page["user"], &page["status"]["author"]].into_iter().chain(authors)
            .filter(|user| same(user)).find_map(person);
        if let Some(found) = found {
            return Ok(found);
        }
    }
    Err("X account unavailable".into())
}

pub(super) fn fetch(handle: &str) -> Result<String, String> {
    if !valid(handle) {
        return Err("Invalid account".into());
    }
    let base = format!("https://api.fxtwitter.com/2/profile/{handle}");
    // The plain timeline often fails upstream. The one with replies uses another route, and
    // posts with pictures or video a third. Any of them, even a 404, may work a moment later.
    let replies = "statuses?with_replies=1&count=40";
    for (attempt, list) in [replies, "media?count=20", replies].into_iter().enumerate() {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(1200));
        }
        let Some(page) = read(&format!("{base}/{list}")) else {
            continue;
        };
        let author = page["results"].as_array().into_iter().flatten().find(|post| {
            post["author"]["screen_name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(handle))
        });
        let Some(author) = author.map(|post| &post["author"]) else {
            continue;
        };
        return Ok(json!({
            "handle": author["screen_name"], "name": author["name"], "followers": author["followers"],
            "posts": own_posts(handle, &page["results"]), "shared": shared(handle, &page["results"]),
        })
        .to_string());
    }
    Err("X account unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_own_posts_and_threads_but_no_reposts_or_conversations() {
        let post = |id: &str, author: &str, parent: Value, reposted: Value| json!({
            "type":"status","id":id,"text":"hello","created_timestamp":1797883760,"likes":3,"reposts":1,"replies":0,
            "author":{"screen_name":author},"replying_to":parent,"reposted_by":reposted,
            "quote":{"type":"status","text":"quoted","author":{"screen_name":"other"}}});
        let rows = own_posts("simonw", &json!([
            post("1", "SimonW", Value::Null, Value::Null),
            post("2", "simonw", json!({"screen_name":"simonw","status":"1"}), Value::Null),
            post("3", "simonw", json!({"screen_name":"other","status":"9"}), Value::Null),
            post("4", "other", Value::Null, Value::Null),
            post("5", "simonw", Value::Null, json!({"screen_name":"simonw"})),
            {"type":"tombstone"}
        ]));
        assert_eq!(rows.iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), ["1", "2"]);
        assert_eq!(rows[1]["parent"], "1");
        assert_eq!(rows[0]["at"], 1797883760000i64);
        assert_eq!(rows[0]["quote"]["handle"], "other");
        let reposts = json!([
            post("1", "simonw", Value::Null, json!({"screen_name":"simonw"})),
            post("2", "someone", Value::Null, json!({"screen_name":"simonw"})),
            post("3", "someone", Value::Null, json!({"screen_name":"simonw"})),
            post("4", "bystander", Value::Null, Value::Null),
        ]);
        assert_eq!(shared("simonw", &reposts), ["someone"]);
    }

    #[test]
    fn only_requests_plain_handles() {
        for handle in ["", "a/b", "a?b", "名字", "sixteen_letters_"] {
            assert_eq!(fetch(handle).unwrap_err(), "Invalid account");
            assert_eq!(profile(Some(handle), None).unwrap_err(), "Invalid account");
        }
        assert_eq!(profile(None, Some("1/2")).unwrap_err(), "Invalid account");
        assert_eq!(profile(None, None).unwrap_err(), "Invalid account");
    }

    #[test]
    #[ignore = "reads live public profiles"]
    fn live_profiles() {
        for (handle, post) in [(Some("dotey"), None), (Some("simonw"), None), (None, Some("2135612887557439518")), (Some("zz_no_such_acct1"), None)] {
            println!("{handle:?} {post:?} -> {:?}", profile(handle, post));
        }
    }

    #[test]
    #[ignore = "reads a live public timeline"]
    fn live_timeline() {
        let page: Value = serde_json::from_str(&fetch("simonw").unwrap()).unwrap();
        assert!(!page["posts"].as_array().unwrap().is_empty());
    }
}
