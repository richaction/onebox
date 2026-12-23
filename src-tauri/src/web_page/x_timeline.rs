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

fn read(url: &str) -> Option<Value> {
    let (_, bytes) = download(url, "Accept: application/json").ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(super) fn fetch(handle: &str) -> Result<String, String> {
    if handle.is_empty()
        || handle.len() > 15
        || !handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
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
            "posts": own_posts(handle, &page["results"]),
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
    }

    #[test]
    fn only_requests_plain_handles() {
        for handle in ["", "a/b", "a?b", "名字", "sixteen_letters_"] {
            assert_eq!(fetch(handle).unwrap_err(), "Invalid account");
        }
    }

    #[test]
    #[ignore = "reads a live public timeline"]
    fn live_timeline() {
        let page: Value = serde_json::from_str(&fetch("simonw").unwrap()).unwrap();
        assert!(!page["posts"].as_array().unwrap().is_empty());
    }
}
