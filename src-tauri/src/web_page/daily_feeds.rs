use super::download;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn get_json(url: &str) -> Option<Value> {
    let (_, bytes) = download(url, "Accept: application/json").ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn zhihu(hot: &Value, hourly: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in hot["data"].as_array().into_iter().flatten().take(50) {
        if let Some(link) = item["link"].as_str() {
            if seen.insert(link) {
                rows.push(item.clone());
            }
        }
    }
    // These are two distinct rankings. Keep the regular hot list first.
    for item in hourly["data"].as_array().into_iter().flatten().take(100) {
        let question = &item["question"];
        let Some(link) = question["url"].as_str() else {
            continue;
        };
        if seen.insert(link) {
            rows.push(json!({"link":link, "title":question["title"], "hourly":true,
                "newViews":item["reaction"]["new_pv"], "answer_cnt":item["reaction"]["answer_num"]}));
        }
    }
    rows
}

// Zhihu's "大家都在搜" is a list of search terms, independent of the question boards.
// Discard tracking fields and redirects. Build only the public search destination.
fn zhihu_search(response: &Value) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    response["hot_search_queries"]
        .as_array()
        .into_iter()
        .flatten()
        .take(100)
        .enumerate()
        .filter_map(|(index, item)| {
            let query = item["query"].as_str()?.trim();
            if query.is_empty()
                || query.chars().count() > 150
                || query.chars().any(char::is_control)
                || !seen.insert(query)
            {
                return None;
            }
            let mut link = tauri::Url::parse("https://www.zhihu.com/search?type=content").ok()?;
            link.query_pairs_mut().append_pair("q", query);
            let tag = item["label"]
                .as_str()
                .filter(|v| matches!(*v, "hot" | "new" | "activity"));
            Some(json!({
                "link": link.as_str(), "title": query, "rank": index + 1,
                "hot": item["hot"].as_u64(), "heat": item["hot_show"].as_str(), "tag": tag
            }))
        })
        .collect()
}

const HOUR: u64 = 3600000;

fn timeline(html: &str, account: &str, now: u64) -> Option<Vec<Value>> {
    let script = html.split("<script").find(|s| {
        s.split_once('>')
            .is_some_and(|(tag, _)| tag.contains("id=\"__NEXT_DATA__\""))
    })?;
    let root: Value =
        serde_json::from_str(script.split_once('>')?.1.split_once("</script>")?.0).ok()?;
    let entries = root
        .pointer("/props/pageProps/timeline/entries")?
        .as_array()?;
    ranked(
        entries.iter().map(|entry| &entry["content"]["tweet"]),
        account,
        now,
    )
}

fn ranked<'a>(
    tweets: impl Iterator<Item = &'a Value>,
    account: &str,
    now: u64,
) -> Option<Vec<Value>> {
    let mut posts = Vec::new();
    let mut history = Vec::new();
    for tweet in tweets {
        if !tweet["user"]["screen_name"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(account))
            || !tweet["retweeted_status"].is_null()
            || !tweet["in_reply_to_status_id_str"].is_null()
        {
            continue;
        }
        let Some(id) = tweet["id_str"].as_str() else {
            continue;
        };
        if !id.bytes().all(|b| b.is_ascii_digit()) || tweet["user"]["protected"] == true {
            continue;
        }
        let Ok(number) = id.parse::<u64>() else {
            continue;
        };
        let created = (number >> 22) + 1288834974657;
        if created > now + 300_000 {
            continue;
        }
        let likes = tweet["favorite_count"].as_u64().unwrap_or(0);
        let reposts = tweet["retweet_count"].as_u64().unwrap_or(0);
        let score = likes as f64
            + 2. * reposts as f64
            + tweet["reply_count"].as_f64().unwrap_or_default()
            + tweet["quote_count"].as_f64().unwrap_or_default();
        let age = now.saturating_sub(created);
        if age <= 30 * 24 * HOUR {
            history.push(score);
        }
        if age > 48 * HOUR {
            continue;
        }
        let text = tweet["full_text"]
            .as_str()
            .or_else(|| tweet["text"].as_str())
            .unwrap_or_default();
        if text.starts_with("RT @") || text.trim().is_empty() {
            continue;
        }
        posts.push(
            json!({"id":id, "link":format!("https://x.com/{account}/status/{id}"),
            "detail":text, "created":created, "likes":likes, "reposts":reposts, "score":score,
            "truncated":tweet["truncated"] == true || text.contains("… https://t.co/")}),
        );
    }
    history.sort_by(f64::total_cmp);
    for post in &mut posts {
        let engagement = post["score"].as_f64()?;
        let age = now.saturating_sub(post["created"].as_u64()?) as f64 / HOUR as f64;
        let mut boost = 1.;
        if history.len() >= 5 && history[history.len() / 2] > 0. {
            boost = engagement / history[history.len() / 2];
            post["boost"] = json!(boost);
        }
        post["score"] =
            json!((engagement.ln_1p() + 1.) * boost.clamp(0.5, 5.).sqrt() / (1. + age / 18.));
    }
    sort_posts(&mut posts);
    posts.truncate(6);
    Some(posts)
}

fn sort_posts(posts: &mut [Value]) {
    posts.sort_by(|a, b| {
        b["score"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&a["score"].as_f64().unwrap_or_default())
    });
}

// Four workers across all profiles. A single timeline can fail without blocking the rest.
fn parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    std::thread::scope(|scope| {
        let work = &work;
        let workers: Vec<_> = (0..items.len().min(4))
            .map(|start| {
                scope.spawn(move || {
                    items
                        .iter()
                        .skip(start)
                        .step_by(4)
                        .map(work)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| w.join().unwrap_or_default())
            .collect()
    })
}

pub(super) fn validate(accounts: &[String]) -> Result<(), String> {
    if accounts.is_empty()
        || accounts.len() > 24
        || accounts.iter().any(|s| {
            s.is_empty()
                || s.len() > 15
                || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    {
        return Err("Invalid X accounts".into());
    }
    Ok(())
}

fn x_posts(accounts: &[String], cards: Vec<Value>) -> Result<Value, String> {
    validate(accounts)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let results = if cards.is_empty() {
        // Try one public timeline first. Avoid fanning out on rate limits.
        let public = |name: &String| {
            let url =
                format!("https://syndication.twitter.com/srv/timeline-profile/screen-name/{name}");
            let (_, bytes) = download(&url, "Accept: text/html")?;
            Ok::<_, String>(timeline(
                std::str::from_utf8(&bytes).unwrap_or_default(),
                name,
                now,
            ))
        };
        let first = public(&accounts[0]);
        if matches!(&first, Err(e) if e.contains("429")) {
            return Err("X rate limited".into());
        }
        let mut results = vec![first.unwrap_or_default()];
        results.extend(parallel(&accounts[1..], |name| {
            public(name).unwrap_or_default()
        }));
        results
    } else {
        accounts
            .iter()
            .map(|name| ranked(cards.iter(), name, now))
            .collect()
    };
    let available = results.iter().flatten().count();
    let mut posts: Vec<_> = results.into_iter().flatten().flatten().collect();
    sort_posts(&mut posts);
    let mut seen = std::collections::HashSet::new();
    posts.retain(|p| seen.insert(p["id"].as_str().unwrap_or_default().to_owned()));
    let truncated: Vec<_> = posts
        .iter()
        .enumerate()
        .filter(|(_, p)| p["truncated"] == true)
        .take(12)
        .collect();
    let expanded = parallel(&truncated, |(i, post)| {
        let id = post["id"].as_str()?;
        let response = get_json(&format!("https://api.fxtwitter.com/2/status/{id}"))?;
        let status = &response["status"];
        let text = status["text"].as_str()?;
        (status["id"] == id && text.len() > post["detail"].as_str()?.len())
            .then(|| (*i, text.chars().take(1600).collect::<String>()))
    });
    for (i, text) in expanded.into_iter().flatten() {
        posts[i]["detail"] = json!(text);
    }
    Ok(json!({"data":posts, "available":available}))
}

pub(super) fn fetch(
    feed: &str,
    accounts: &[String],
    cards: Option<Vec<Value>>,
) -> Result<String, String> {
    match feed {
        "x" => {
            let login = cards.is_none();
            match x_posts(accounts, cards.unwrap_or_default()) {
                Ok(result)
                    if result["data"]
                        .as_array()
                        .is_some_and(|posts| !posts.is_empty()) =>
                {
                    Ok(result.to_string())
                }
                _ if login => Err("site-login".into()),
                result => result.map(|v| v.to_string()),
            }
        }
        "zhihu_search" => {
            let response = get_json("https://www.zhihu.com/api/v4/search/hot_search")
                .ok_or("Zhihu trending searches unavailable")?;
            Ok(json!({"data":zhihu_search(&response)}).to_string())
        }
        "zhihu" => std::thread::scope(|scope| {
            let hot = scope.spawn(|| get_json("https://60s.viki.moe/v2/zhihu"));
            let hourly = get_json("https://www.zhihu.com/api/v4/creators/rank/hot?domain=0&period=hour&limit=100&offset=0");
            let hot = hot.join().unwrap_or_default();
            let rows = zhihu(&hot.unwrap_or_default(), &hourly.unwrap_or_default());
            Ok(json!({"data":rows}).to_string())
        }),
        _ => Err("Unknown feed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_recent_originals_and_rewards_unusual_response() {
        let now = 1797887123000;
        let tweet = |name: &str, ago: u64, likes: u64| {
            json!({
                "user":{"screen_name": name}, "id_str": ((now - ago * HOUR - 1288834974657) << 22).to_string(),
                "favorite_count": likes, "full_text":"New release"
            })
        };
        let mut rows: Vec<_> = (1..6).map(|n| tweet("alice", n, 10)).collect();
        rows.extend([
            tweet("Alice", 7, 200),
            tweet("Bob", 0, 5000),
            tweet("alice", 49, 9999),
        ]);
        let result = ranked(rows.iter(), "alice", now).unwrap();
        assert_eq!(result.len(), 6);
        assert_eq!(result[0]["boost"], 20.);
        assert_eq!(result[0]["likes"], 200);
        assert!(validate(&["name/foo".into()]).is_err());
        assert!(validate(&["name OR".into()]).is_err());
        assert!(fetch("weibo", &[], None).is_err());
    }

    #[test]
    fn reads_public_timeline_html_without_evaluating_scripts() {
        let html = r#"<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"timeline":{"entries":[{"content":{"tweet":{"id_str":"2134985990234075494","user":{"screen_name":"Alice"},"full_text":"A public update","favorite_count":30}}}]}}}}</script>"#;
        let now = (2134985990234075494u64 >> 22) + 1288834974657;
        let rows = timeline(html, "Alice", now).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0]["link"],
            "https://x.com/Alice/status/2134985990234075494"
        );
        assert!(timeline(html, "Bob", now).unwrap().is_empty());
        assert!(timeline(html, "Alice", now + 49 * HOUR).unwrap().is_empty());
    }

    #[test]
    fn trending_queries_keep_heat_and_rank_but_discard_tracking_fields() {
        let rows = zhihu_search(&json!({"hot_search_queries":[
            {"query":" GPT & AI? ", "label":"hot", "hot":4678843, "hot_show":"467 万",
             "redirect_link":"https://example.org", "attached_info":"private"},
            {"query":"GPT & AI?"}, {"query":""}, {"query":"上海新规","label":"unknown"}
        ]}));
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0]["link"],
            "https://www.zhihu.com/search?type=content&q=GPT+%26+AI%3F"
        );
        assert_eq!(rows[0]["hot"], 4678843);
        assert_eq!(rows[0]["tag"], "hot");
        assert!(rows[0].get("attached_info").is_none());
        assert!(rows[1]["tag"].is_null());
        assert_eq!(rows[1]["rank"], 4);
    }

    #[test]
    #[ignore = "reads the live public search trends"]
    fn live_zhihu_search() {
        let raw = fetch("zhihu_search", &[], None).unwrap();
        let result: Value = serde_json::from_str(&raw).unwrap();
        let rows = result["data"].as_array().unwrap();
        assert!(!rows.is_empty());
        assert!(rows[0]["hot"].is_number());
        println!(
            "{} search trends, {} tagged",
            rows.len(),
            rows.iter().filter(|row| row["tag"].is_string()).count()
        );
    }

    #[test]
    fn merges_hourly_questions_without_replacing_hot_list_details() {
        let rows = zhihu(
            &json!({"data":[{"link":"a","detail":"intro"}]}),
            &json!({"data":[{"question":{"url":"a"}},{"question":{"url":"b","title":"new"},"reaction":{"new_pv":45}}]}),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["detail"], "intro");
        assert_eq!(rows[1]["newViews"], 45);
    }

    #[test]
    #[ignore = "reads live public feeds"]
    fn live_daily_news() {
        let accounts: Vec<_> = "OpenAI AnthropicAI GoogleDeepMind xai karpathy sama simonw GitHub huggingface vercel levelsio swyx Reuters AP BBCWorld TechCrunch Tanghulu188 elonmusk".split_whitespace().map(str::to_owned).collect();
        for feed in ["zhihu", "x"] {
            let result: Value =
                serde_json::from_str(&fetch(feed, &accounts, Some(vec![])).unwrap()).unwrap();
            let data = result["data"].as_array().unwrap();
            println!(
                "{feed}: {} entries, {} available timelines, {} hourly, sample {:?}",
                data.len(),
                result["available"],
                data.iter().filter(|r| r["hourly"] == true).count(),
                data.iter().take(4).map(|p| &p["link"]).collect::<Vec<_>>()
            );
            assert!(!data.is_empty());
        }
    }
}
