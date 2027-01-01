//! Finds feeds by name: in Feedly's public directory, and in the list of routes that RSSHub publishes.
//! Feedly gets the words that were typed. The list of RSSHub is searched on this computer.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::{Path, PathBuf}, sync::{Arc, Mutex}, time::{Duration, SystemTime}};
use tauri::{Manager, Url, Webview};

const CATALOG: &str = "https://docs.rsshub.app/routes.json";
const WEEK: Duration = Duration::from_secs(7 * 86_400);
const MOST: usize = 30;

/// A feed somebody could mean. `subscribers` and `weekly` are only known from Feedly.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Found {
    url: String,
    title: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    description: String,
    icon: Option<String>,
    subscribers: Option<u64>,
    weekly: Option<f64>,
    #[serde(skip)]
    rank: f64,
}

/// What is kept of a route: one feed that it gives, and all its names in lower case.
#[derive(Serialize, Deserialize, Clone, Debug)]
struct Route { url: String, title: String, names: String, heat: u64 }

fn text(value: &Value, most: usize) -> String {
    value.as_str().unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ").chars().take(most).collect()
}

/// X is read from FxTwitter, so a route to one of its accounts stands for the account.
fn account(url: &str) -> Option<String> {
    let name = url.strip_prefix("rsshub://twitter/user/")?;
    (!name.is_empty() && name.len() <= 15 && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')).then(|| format!("https://x.com/{name}"))
}

fn routes(catalog: &Value) -> Vec<Route> {
    let mut found: Vec<Route> = Vec::new();
    for space in catalog.as_object().into_iter().flat_map(|spaces| spaces.values()) {
        let site = text(&space["name"], 80);
        for route in space["routes"].as_object().into_iter().flat_map(|routes| routes.values()) {
            let features = &route["features"];
            if features["nsfw"] == true { continue }
            let heat = route["heat"].as_u64().unwrap_or(0);
            let name = text(&route["name"], 80);
            let mut add = |url: String, title: String, heat: u64| {
                if title.is_empty() || found.iter().rev().take(4).any(|old| old.title == title) { return }
                let names = format!("{title} {site} {name} {}", space["url"].as_str().unwrap_or_default()).to_lowercase();
                found.push(Route { url, title, names, heat });
            };
            let popular = route["topFeeds"].as_array().filter(|feeds| !feeds.is_empty());
            for feed in popular.into_iter().flatten() {
                let Some(url) = feed["url"].as_str().filter(|url| url.starts_with("rsshub://")) else { continue };
                let x = account(url);
                if x.is_none() && url.starts_with("rsshub://twitter/") { continue }
                // One that failed lately comes after those that work.
                let heat = if feed["errorAt"].is_string() { heat / 20 } else { heat };
                add(x.unwrap_or_else(|| url.to_owned()), text(&feed["title"], 120), heat);
            }
            if popular.is_none() && features["requireConfig"] != true && !features["requireConfig"].is_array() {
                let Some(example) = route["example"].as_str().filter(|path| path.starts_with('/') && !path.starts_with("/twitter/")) else { continue };
                add(format!("rsshub:/{example}"), if name.contains(&site) { name.clone() } else { format!("{site} - {name}") }, heat);
            }
        }
    }
    found
}

fn stored(file: &Path) -> Option<Vec<Route>> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// The list of RSSHub, fetched at most once a week. An old one is better than none.
fn catalog(file: &Path) -> Arc<Vec<Route>> {
    static KNOWN: Mutex<Option<Arc<Vec<Route>>>> = Mutex::new(None);
    // Two searches at a time need only one of them to fetch it.
    let mut known = KNOWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let fresh = file.metadata().and_then(|meta| meta.modified()).is_ok_and(|at| SystemTime::now().duration_since(at).unwrap_or_default() < WEEK);
    if let (true, Some(routes)) = (fresh, known.as_ref()) { return routes.clone() }
    if !fresh {
        let read = crate::web_page::download_json(CATALOG).ok().and_then(|body| serde_json::from_slice::<Value>(&body).ok()).map(|catalog| routes(&catalog));
        if let Some(read) = read.filter(|read| !read.is_empty()) {
            if let (Some(folder), Ok(body)) = (file.parent(), serde_json::to_vec(&read)) {
                let _ = std::fs::create_dir_all(folder).and_then(|()| std::fs::write(file, body));
            }
            return known.insert(Arc::new(read)).clone();
        }
    }
    if known.is_none() { *known = stored(file).map(Arc::new) }
    known.clone().unwrap_or_default()
}

/// How well a name answers what was typed, before it counts how many read it.
fn likeness(title: &str, query: &str) -> f64 {
    let title = title.to_lowercase();
    if title == query { 6. } else if title.starts_with(query) { 4.5 } else if title.contains(query) { 3. } else { 0. }
}

fn in_catalog(routes: &[Route], query: &str) -> Vec<Found> {
    let words: Vec<&str> = query.split_whitespace().collect();
    let mut found: Vec<Found> = routes.iter().filter(|route| words.iter().all(|word| route.names.contains(word))).map(|route| Found {
        url: route.url.clone(), title: route.title.clone(), description: String::new(), icon: None, subscribers: None, weekly: None,
        // The number is that of all feeds of a route, so it counts less than readers of one feed.
        rank: 1. + likeness(&route.title, query) + (route.heat as f64 / 10.).max(1.).log10() * 0.8,
    }).collect();
    found.sort_by(|a, b| b.rank.total_cmp(&a.rank));
    found.truncate(MOST);
    found
}

fn in_feedly(answer: &Value, query: &str, now: u64) -> Vec<Found> {
    answer["results"].as_array().into_iter().flatten().filter_map(|row| {
        let url = Url::parse(row["feedId"].as_str()?.strip_prefix("feed/")?).ok().filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str() != Some("gdata.youtube.com"))?;
        let title = text(&row["title"], 120);
        // Nobody wants to follow what has ended.
        let ended = row["lastUpdated"].as_u64().is_some_and(|at| at + 365 * 86_400_000 < now);
        if title.is_empty() || ended { return None }
        let subscribers = row["subscribers"].as_u64();
        let icon = ["iconUrl", "visualUrl"].iter().find_map(|key| row[*key].as_str()).filter(|url| url.starts_with("https://") && url.len() <= 2000);
        Some(Found { url: url.into(), rank: likeness(&title, query) + (subscribers.unwrap_or(0) as f64).max(1.).log10() * 0.8, title,
            description: text(&row["description"], 200), icon: icon.map(str::to_owned), subscribers, weekly: row["velocity"].as_f64() })
    }).collect()
}

fn merge(lists: [Vec<Found>; 2]) -> Vec<Found> {
    let mut all: Vec<Found> = lists.into_iter().flatten().collect();
    all.sort_by(|a, b| b.rank.total_cmp(&a.rank));
    let mut seen = std::collections::HashSet::new();
    all.retain(|found| {
        let address = found.url.split_once("://").map_or(found.url.as_str(), |(_, rest)| rest).trim_start_matches("www.").trim_end_matches('/').to_lowercase();
        seen.insert(address)
    });
    all.truncate(MOST);
    all
}

fn search(query: &str, file: &Path) -> Result<Vec<Found>, String> {
    let query = query.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    if query.is_empty() || query.chars().count() > 100 { return Ok(Vec::new()) }
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
    std::thread::scope(|scope| {
        let feedly = scope.spawn(|| {
            let locale = if query.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) { "zh" } else { "en" };
            let url = Url::parse_with_params("https://cloud.feedly.com/v3/search/feeds", [("count", "20"), ("locale", locale), ("query", &query)]).ok()?;
            let answer: Value = serde_json::from_slice(&crate::web_page::download_json(url.as_str()).ok()?).ok()?;
            Some(in_feedly(&answer, &query, now))
        });
        let routes = catalog(file);
        let local = in_catalog(&routes, &query);
        let feedly = feedly.join().ok().flatten();
        // Nothing found is an answer, nothing reached is not.
        if feedly.is_none() && routes.is_empty() { return Err("offline".into()) }
        Ok(merge([feedly.unwrap_or_default(), local]))
    })
}

#[tauri::command]
pub async fn feed_search(webview: Webview, query: String) -> Result<Vec<Found>, String> {
    if webview.label() != "main" { return Err("Unknown window".into()) }
    let file: PathBuf = webview.path().app_cache_dir().map_err(|err| err.to_string())?.join("rsshub-routes.json");
    tauri::async_runtime::spawn_blocking(move || search(&query, &file)).await.map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn list() -> Vec<Route> {
        let feed = |url: &str, title: &str| json!({"url": url, "title": title});
        routes(&json!({
            "36kr": {"name": "36kr", "url": "36kr.com", "routes": {
                "/hot": {"name": "资讯热榜", "heat": 18000, "features": {}, "topFeeds": [feed("rsshub://36kr/hot-list", "36氪 - 24小时热榜"), feed("rsshub://36kr/hot-list/24", "36氪 - 24小时热榜")]},
                "/news": {"name": "快讯", "heat": 2000, "topFeeds": [feed("rsshub://36kr/newsflashes", "36氪 - 快讯"), {"url": "rsshub://36kr/news", "title": "36氪 - 最新资讯", "errorAt": "2026"}]},
                "/own": {"name": "我的", "example": "/36kr/own", "features": {"requireConfig": [{"name": "COOKIE"}]}}}},
            "twitter": {"name": "X", "url": "x.com", "routes": {"/user": {"name": "User", "heat": 9, "topFeeds": [feed("rsshub://twitter/user/karpathy", "Twitter @Andrej Karpathy"), feed("rsshub://twitter/media/a", "Media")]}}},
            "adult": {"name": "36x", "routes": {"/": {"name": "36x", "example": "/adult", "features": {"nsfw": true}}}},
            "blog": {"name": "Blog", "routes": {"/": {"name": "Posts", "example": "/blog/posts"}}}
        }))
    }

    #[test]
    fn finds_routes_by_every_name_they_have() {
        let find = |query: &str| in_catalog(&list(), query).into_iter().map(|found| found.url).collect::<Vec<_>>();
        // The same feed counts once, a failing one comes last, and neither private nor adult ones are offered.
        assert_eq!(find("36"), ["rsshub://36kr/hot-list", "rsshub://36kr/newsflashes", "rsshub://36kr/news"]);
        assert_eq!(find("36kr 热榜"), ["rsshub://36kr/hot-list"]);
        assert_eq!(find("karpathy"), ["https://x.com/karpathy"]);
        assert_eq!(find("posts"), ["rsshub://blog/posts"]);
        assert!(find("nobody").is_empty());
    }

    #[test]
    fn puts_the_best_match_first_and_drops_what_has_ended() {
        let now = 1_798_000_000_000;
        let row = |id: &str, title: &str, subscribers: u64, at: u64| json!({"feedId": format!("feed/{id}"), "title": title, "subscribers": subscribers, "velocity": 21.9, "lastUpdated": at, "iconUrl": "http://a.org/i.png"});
        let found = in_feedly(&json!({"results": [row("http://old.org/feed", "少数派", 9, 1), row("https://big.org/feed", "别的", 90_000, now), row("http://sspai.me/feed", "少数派", 41_675, now), row("javascript:x", "少数派", 1, now)]}), "少数派", now);
        let again = Found { url: "https://www.sspai.me/feed/".into(), rank: 0., ..found[1].clone() };
        let all = merge([found, vec![again]]);
        assert_eq!(all.iter().map(|found| found.url.as_str()).collect::<Vec<_>>(), ["http://sspai.me/feed", "https://big.org/feed"]);
        assert_eq!((all[0].subscribers, all[0].weekly, &all[0].icon), (Some(41_675), Some(21.9), &None));
    }

    /// `cargo test -- --ignored --nocapture live_feed_search`
    #[test]
    #[ignore]
    fn live_feed_search() {
        let dir = tempfile::tempdir().unwrap();
        for query in ["36", "少数派", "verge", "karpathy", "阮一峰"] {
            let start = std::time::Instant::now();
            let found = search(query, &dir.path().join("routes.json")).unwrap();
            println!("== {query}: {} in {:?}", found.len(), start.elapsed());
            for found in found.iter().take(7) { println!("{:.1} {} | {} | {:?}", found.rank, found.title, found.url, found.subscribers) }
        }
        println!("{} KB", dir.path().join("routes.json").metadata().unwrap().len() / 1024);
    }
}
