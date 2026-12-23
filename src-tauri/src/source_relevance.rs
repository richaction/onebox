//! Apply the same inexpensive check to live platform cards and old keyword associations.
use serde_json::Value;
use std::borrow::Cow;

pub(crate) struct Topic {
    pairs: Vec<String>,
    // For a query without enough Chinese to compare. Zhihu pads such results with unrelated ones.
    words: Vec<String>,
    ride_hailing: bool,
    location: Option<&'static str>,
}

const COMMON: [&str; 16] = [
    "the", "of", "and", "for", "how", "what", "why", "is", "are", "to", "in", "on", "with", "vs", "an", "or",
];

fn latin_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| word.len() >= 2)
}

fn normalize(text: &str) -> Cow<'_, str> {
    if !text.contains(['網', '約', '車', '機', '運', '計']) {
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        text.chars()
            .map(|c| match c {
                '網' => '网',
                '約' => '约',
                '車' => '车',
                '機' => '机',
                '運' => '运',
                '計' => '计',
                c => c,
            })
            .collect(),
    )
}

impl Topic {
    pub(crate) fn new(keyword: &str) -> Option<Self> {
        // Older history can contain the original request instead of the search terms.
        let mut subject = keyword.trim_start();
        for prefix in ["请帮我", "帮我", "请你", "分析一下", "分析", "研究一下", "查一下", "搜索一下"] {
            if let Some(rest) = subject.strip_prefix(prefix) {
                subject = rest.trim_start();
            }
        }
        let mut query = normalize(subject).into_owned();
        for phrase in ["如何看待", "怎么看", "为什么", "是什么", "怎么样", "有哪些"]
        {
            query = query.replace(phrase, " ");
        }
        // Chinese queries often have no spaces. Two adjacent pairs can match
        // a single three-character subject even when the wording is different.
        let mut pairs = Vec::new();
        for word in query.split(|c: char| !('\u{3400}'..='\u{9fff}').contains(&c)) {
            let mut chars = word.chars();
            let Some(mut prev) = chars.next() else {
                continue;
            };
            for c in chars {
                if pairs.len() == 64 {
                    break;
                }
                let pair = format!("{prev}{c}");
                if !pairs.contains(&pair) {
                    pairs.push(pair);
                }
                prev = c;
            }
        }
        // Keep explicit place names mandatory. A pair such as 网约 plus 约车
        // describes the subject but provides no evidence about the city.
        let mut cities = [
            "上海", "北京", "天津", "重庆", "深圳", "广州", "杭州", "武汉", "成都", "南京", "苏州",
            "西安", "长沙", "郑州", "合肥", "青岛", "宁波", "东莞", "佛山", "厦门",
        ]
        .into_iter()
        .filter(|city| query.contains(city));
        let location = cities.next().filter(|_| cities.next().is_none());
        let mut words = Vec::new();
        if pairs.len() < 2 {
            for word in latin_words(&query).map(str::to_ascii_lowercase) {
                if words.len() < 10 && !COMMON.contains(&word.as_str()) && !words.contains(&word) {
                    words.push(word);
                }
            }
        }
        (pairs.len() >= 2 || !words.is_empty()).then(|| Self {
            pairs,
            words,
            ride_hailing: query.contains("网约车"),
            location,
        })
    }

    pub(crate) fn matches(
        &self,
        site: &str,
        title: &str,
        body: &str,
        translation: &str,
        truncated: bool,
    ) -> bool {
        // Zhihu answers inherit the question. X titles are author names.
        let title = if site == "x" { "" } else { title };
        if site == "official" {
            return true;
        }
        if !self.words.is_empty() {
            // X searches literally. A Zhihu card shows the passage that matched, or nothing yet.
            if site != "zhihu" || (title.is_empty() && body.is_empty()) {
                return true;
            }
            let shown: std::collections::HashSet<String> = [title, body, translation]
                .into_iter().flat_map(latin_words).map(str::to_ascii_lowercase).collect();
            let found = self.words.iter()
                .filter(|word| shown.contains(*word) || shown.contains(&format!("{word}s"))).count();
            return found >= self.words.len().div_ceil(2);
        }
        let fields = [normalize(title), normalize(body), normalize(translation)];
        let contains = |term: &str| fields.iter().any(|field| field.contains(term));
        if let Some(city) = self.location {
            let alias = city == "上海"
                && ["沪上", "在沪", "沪牌", "沪籍", "Shanghai"]
                    .iter()
                    .any(|s| contains(s));
            if !contains(city) && !alias {
                return false;
            }
        } else if fields.iter().all(|field| field.is_empty()) {
            return true;
        }
        // A very short preview may end before the subject. Keep a leading
        // query match until the original is available for a stronger check.
        if truncated
            && !self.ride_hailing
            && body.chars().take(60).count() < 60
            && contains(&self.pairs[0])
        {
            return true;
        }
        if self.ride_hailing {
            if contains("网约车") {
                return true;
            }
            // A city and a generic action alone are not transport evidence.
            let aliases = [
                "滴滴",
                "打车",
                "叫车",
                "等车",
                "出租汽车",
                "出租车",
                "计程车",
                "司机",
                "运力",
                "ride-hailing",
            ];
            return aliases.iter().any(|term| contains(term))
                && (self.pairs.len() == 2 || self.pairs.iter().any(|pair| contains(pair)));
        }
        self.pairs
            .iter()
            .filter(|pair| contains(pair))
            .nth(1)
            .is_some()
    }

    pub(crate) fn filter_cards(&self, site: &str, raw: String) -> Result<String, String> {
        let mut data: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let Some(items) = data.get_mut("items").and_then(Value::as_array_mut) else {
            return Ok(raw);
        };
        let total = items.len();
        items.retain(|item| {
            self.matches(
                site,
                item["title"].as_str().unwrap_or_default(),
                item["excerpt"].as_str().unwrap_or_default(),
                "",
                item["truncated"].as_bool().unwrap_or(false),
            )
        });
        // Keep status and pagination even when an entire viewport is irrelevant.
        if items.len() == total {
            Ok(raw)
        } else {
            Ok(data.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_request_words_when_reopening_question_history() {
        let latin = Topic::new("请帮我分析 Rattle").unwrap();
        assert!(latin.matches("zhihu", "Rattle框架怎么样", "", "", false));
        assert!(!latin.matches("zhihu", "如何评价新框架", "关于 rattlesnake", "", false));
        assert!(latin.matches("x", "", "unrelated", "", false));
        let narrowed = Topic::new("NSH Rust UI 框架").unwrap();
        assert!(narrowed.matches("zhihu", "NSH 与 Tauri 横评", "Rust 编写", "", true));
        assert!(!narrowed.matches("zhihu", "如何评价NSH组发布的鹿叉", "同人文很少", "", true));
        assert!(Topic::new("!").is_none());
        let topic = Topic::new("请帮我分析上海清退网约车").unwrap();
        assert!(topic.matches("x", "", "上海网约车整治", "", false));
        assert!(!topic.matches("x", "", "武汉网约车清退", "", false));
    }

    #[test]
    fn rejects_unrelated_cards_before_they_consume_the_site_quota() {
        let topic = Topic::new("上海清退网约车").unwrap();
        let cards = serde_json::json!({"status":"ready", "paged":true, "items":[
            {"title":"上海网约车", "excerpt":"Solana 协议的资产清退与风险隔离方案"},
            {"excerpt":"上海地铁清退了退休职工"},
            {"excerpt":"上海最近打滴滴很难打到车"},
            {"excerpt":"上海實行網約車新政"},
            {"excerpt":"关于网约车合规的讨论"}
        ]});
        let raw = topic.filter_cards("x", cards.to_string()).unwrap();
        let kept: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(kept["paged"], true);
        assert_eq!(
            kept["items"].as_array().unwrap()[..],
            cards["items"].as_array().unwrap()[2..4]
        );
        assert!(topic.matches("zhihu", "上海市出租汽车条例", "有同感", "", false));
        assert!(!topic.matches("x", "author", "", "", false));
        assert!(topic.matches("x", "author", "上海路边等车", "", false));
        assert!(!topic.matches("x", "author", "新规落地，上海街头…", "", true));
        assert!(!topic.matches(
            "zhihu",
            "湖北武汉一网约车在万圣夜驶入人流拥挤路段",
            "618：这件事荒谬…",
            "",
            true
        ));
        assert!(topic.matches("zhihu", "上海清退无证网约车", "我也遇到了", "", true));
        assert!(topic.matches("x", "", "在沪网约车新规", "", false));
        assert!(Topic::new("网约车")
            .unwrap()
            .matches("zhihu", "武汉网约车", "", "", true));
        let other = Topic::new("深圳地铁涨价").unwrap();
        assert!(!other.matches("x", "", "黄金涨价", "", false));
        assert!(other.matches("x", "", "深圳要调整地铁票价", "", false));
    }
}
