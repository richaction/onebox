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
                "media": pictures(post),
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

/// Pictures of a post, and the still of a video. Only from X's own image server.
fn pictures(post: &Value) -> Vec<Value> {
    post["media"]["all"].as_array().into_iter().flatten().filter_map(|item| {
        let video = item["type"] != "photo";
        let image = item[if video { "thumbnail_url" } else { "url" }].as_str().filter(|url| url.starts_with("https://pbs.twimg.com/"))?;
        Some(if video { json!({ "image": image, "video": true }) } else { json!({ "image": image }) })
    }).take(4).collect()
}

/// When the page reaches back past `since` (in seconds), nothing older is needed.
fn reaches(results: &Value, since: i64) -> bool {
    // A pinned post comes first and can be years old. Count only from the end.
    results.as_array().and_then(|posts| posts.iter().rev().find_map(|post| post["created_timestamp"].as_i64())).is_some_and(|at| at < since)
}

/// The latest sign of life, answers to other people included. A repost carries the date of the original.
fn active(handle: &str, results: &Value) -> Option<i64> {
    results.as_array()?.iter().filter(|post| {
        post["reposted_by"].is_null() && post["author"]["screen_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(handle))
    }).filter_map(|post| post["created_timestamp"].as_i64()).max().map(|at| at * 1000)
}

/// `days` asks for everything of so many days, on several pages where one is not enough.
pub(super) fn fetch(handle: &str, days: Option<u32>) -> Result<String, String> {
    if !valid(handle) {
        return Err("Invalid account".into());
    }
    let base = format!("https://api.fxtwitter.com/2/profile/{handle}");
    // The plain timeline often fails upstream. The one with replies uses another route, and
    // posts with pictures or video a third. Any of them, even a 404, may work a moment later.
    let replies = "statuses?with_replies=1&count=40";
    // A whole week must come from the full timeline: with pictures alone, someone who writes looks silent.
    let other = if days.is_some() { replies } else { "media?count=20" };
    for (attempt, list) in [replies, other, replies].into_iter().enumerate() {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(1200));
        }
        let Some(mut page) = read(&format!("{base}/{list}")) else {
            continue;
        };
        let author = page["results"].as_array().into_iter().flatten().find(|post| {
            post["author"]["screen_name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(handle))
        });
        let Some(author) = author.map(|post| post["author"].clone()) else {
            continue;
        };
        let mut posts = own_posts(handle, &page["results"]);
        let shared = shared(handle, &page["results"]);
        let active = active(handle, &page["results"]);
        if let Some(days) = days {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64);
            let since = now - i64::from(days) * 86_400;
            for _ in 0..3 {
                if reaches(&page["results"], since) { break }
                let Some(cursor) = page["cursor"]["bottom"].as_str().filter(|text| !text.is_empty()) else { break };
                let Ok(url) = tauri::Url::parse_with_params(&format!("{base}/{list}"), [("cursor", cursor)]) else { break };
                let Some(next) = read(url.as_str()) else { break };
                let more = own_posts(handle, &next["results"]);
                let before = posts.len();
                for post in more {
                    if !posts.iter().any(|old| old["id"] == post["id"]) { posts.push(post) }
                }
                if posts.len() == before && next["cursor"] == page["cursor"] { break }
                page = next;
            }
        }
        return Ok(json!({
            "handle": author["screen_name"], "name": author["name"], "followers": author["followers"], "avatar": author["avatar_url"],
            "posts": posts, "shared": shared, "active": active,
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
            assert_eq!(fetch(handle, None).unwrap_err(), "Invalid account");
        }
    }

    #[test]
    fn keeps_pictures_from_x_only_and_stops_after_the_week() {
        let post = json!({"media":{"all":[
            {"type":"photo","url":"https://pbs.twimg.com/media/a.jpg"},
            {"type":"video","url":"https://video.twimg.com/a.mp4","thumbnail_url":"https://pbs.twimg.com/thumb/b.jpg"},
            {"type":"photo","url":"https://tracker.example/c.jpg"}]}});
        assert_eq!(json!(pictures(&post)), json!([{"image":"https://pbs.twimg.com/media/a.jpg"},{"image":"https://pbs.twimg.com/thumb/b.jpg","video":true}]));
        assert!(pictures(&json!({"media":{}})).is_empty());
        // An old pinned post at the top does not end the week.
        assert!(!reaches(&json!([{"created_timestamp":5},{"created_timestamp":900},{"created_timestamp":800}]), 700));
        assert!(reaches(&json!([{"created_timestamp":900},{"created_timestamp":600}]), 700));
        assert!(!reaches(&json!([]), 700));
        // An answer to someone else is a sign of life, a repost of an old post is not a date.
        let by = |name: &str, at: i64, reposted: Value| json!({"author":{"screen_name":name},"created_timestamp":at,"reposted_by":reposted,"replying_to":{"screen_name":"other"}});
        assert_eq!(active("me", &json!([by("Me", 5, Value::Null), by("other", 9, Value::Null), by("me", 8, json!({}))])), Some(5000));
        assert_eq!(active("me", &json!([])), None);
    }

    #[test]
    #[ignore = "reads a live public timeline"]
    fn live_timeline() {
        let page: Value = serde_json::from_str(&fetch("simonw", Some(7)).unwrap()).unwrap();
        let at: Vec<_> = page["posts"].as_array().unwrap().iter().filter_map(|post| post["at"].as_i64()).collect();
        println!("{} posts over {} days", at.len(), (at.iter().max().unwrap() - at.iter().min().unwrap()) / 86_400_000);
        assert!(!at.is_empty());
    }
}
