use super::download;
use serde_json::{json, Value};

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

pub(super) fn fetch(feed: &str) -> Result<String, String> {
    match feed {
        "zhihu_search" => {
            let response = get_json("https://www.zhihu.com/api/v4/search/hot_search")
                .ok_or("Zhihu trending searches unavailable")?;
            Ok(json!({"data":zhihu_search(&response)}).to_string())
        }
        "zhihu" => std::thread::scope(|scope| {
            let hot = scope.spawn(|| {
                get_json("https://60s.viki.moe/v2/zhihu").filter(|board| board["data"].as_array().is_some_and(|rows| !rows.is_empty()))
                    .or_else(|| crate::reader::board("rsshub://zhihu/hot"))
            });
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
        let raw = fetch("zhihu_search").unwrap();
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
        assert!(fetch("x").is_err());
        let result: Value = serde_json::from_str(&fetch("zhihu").unwrap()).unwrap();
        let data = result["data"].as_array().unwrap();
        println!(
            "{} entries, {} hourly",
            data.len(),
            data.iter().filter(|r| r["hourly"] == true).count()
        );
        assert!(!data.is_empty());
        assert!(data.iter().any(|row| row["detail"].is_string()));
    }
}
