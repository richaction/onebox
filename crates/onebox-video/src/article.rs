//! Read a public X Article or long post and normalize its body into neutral blocks.
//!
//! The body comes from FxTwitter first, with X's guest GraphQL API as a fallback.
//! Articles have Draft.js blocks. Long posts (Note Tweets) have a separate full text.
use super::{fetch, fetch_with, images, prefix, x, Extra, Task, MAX_PAGE};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};
use tempfile::NamedTempFile;
use url::Url;

/// Public bearer token of the x.com web client, used only to request a guest token.
const BEARER: &str = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
/// GraphQL query id of TweetResultByRestId. X rotates these; a stale id fails loudly.
const QUERY_ID: &str = "qxWQxcMLiTPcavz9Qy5hwQ";
const FEATURES: &str = r#"{"creator_subscriptions_tweet_preview_api_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":false,"responsive_web_jetfuel_frame":false,"responsive_web_grok_share_attachment_enabled":false,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"tweet_awards_web_tipping_enabled":false,"responsive_web_grok_show_grok_translated_post":false,"responsive_web_grok_analysis_button_from_backend":false,"creator_subscriptions_quote_tweet_preview_enabled":false,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":true,"payments_enabled":false,"profile_label_improvements_pcf_label_in_post_enabled":true,"rweb_tipjar_consumption_enabled":true,"verified_phone_label_enabled":false,"responsive_web_grok_image_annotation_enabled":false,"responsive_web_graphql_skip_user_profile_image_extensions_enabled":false,"responsive_web_graphql_timeline_navigation_enabled":true,"responsive_web_enhance_cards_enabled":false,"responsive_web_twitter_article_notes_tab_enabled":true,"rweb_video_screen_enabled":false}"#;
const MAX_IMAGES: usize = 200;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Span {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub strike: bool,
    pub code: bool,
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    /// Level 1 is the article's largest subheading, not the article title.
    Heading { level: u8, spans: Vec<Span> },
    Paragraph(Vec<Span>),
    Quote(Vec<Span>),
    ListItem { ordered: bool, depth: u8, spans: Vec<Span> },
    Code(String),
    /// `index` points into the article's image list.
    Image { index: usize, caption: Option<String> },
    Markdown(String),
    Math(String),
    Divider,
    Embed(String),
}

pub struct Article {
    pub title: String,
    pub author: Option<String>,
    pub url: String,
    pub published: Option<String>,
    pub cover: Option<usize>,
    pub blocks: Vec<Block>,
    pub images: Vec<images::Image>,
    /// Blocks or entities that were kept as plain text or dropped.
    pub skipped: usize,
}

impl Article {
    /// Serializes the article once `hrefs[i]` holds the saved location of `images[i]`.
    pub fn to_json(&self, hrefs: &[String]) -> Value {
        let spans = |spans: &[Span]| -> Value {
            spans
                .iter()
                .map(|s| {
                    json!({"text": s.text, "bold": s.bold, "italic": s.italic,
                        "strike": s.strike, "code": s.code, "link": s.link})
                })
                .collect()
        };
        let blocks: Vec<Value> = self
            .blocks
            .iter()
            .filter_map(|block| {
                Some(match block {
                    Block::Heading { level, spans: s } => {
                        json!({"type": "heading", "level": level, "spans": spans(s)})
                    }
                    Block::Paragraph(s) => json!({"type": "paragraph", "spans": spans(s)}),
                    Block::Quote(s) => json!({"type": "quote", "spans": spans(s)}),
                    Block::ListItem {
                        ordered,
                        depth,
                        spans: s,
                    } => json!({"type": "listItem", "ordered": ordered, "depth": depth, "spans": spans(s)}),
                    Block::Code(text) => json!({"type": "code", "text": text}),
                    Block::Image { index, caption } => {
                        json!({"type": "image", "src": hrefs.get(*index)?, "caption": caption})
                    }
                    Block::Markdown(text) => json!({"type": "markdown", "text": text}),
                    Block::Math(text) => json!({"type": "math", "text": text}),
                    Block::Divider => json!({"type": "divider"}),
                    Block::Embed(url) => json!({"type": "embed", "url": url}),
                })
            })
            .collect();
        json!({
            "title": self.title,
            "author": self.author,
            "url": self.url,
            "published": self.published,
            "cover": self.cover.and_then(|i| hrefs.get(i)),
            "blocks": blocks,
            "skipped": self.skipped,
        })
    }
}

#[derive(Debug, PartialEq)]
struct Parsed {
    title: String,
    cover: Option<usize>,
    blocks: Vec<Block>,
    images: Vec<Url>,
    skipped: usize,
}

struct Source {
    parsed: Parsed,
    author: Option<String>,
    published: Option<String>,
}

impl Source {
    fn article(article: &Value, author: Option<String>, published: Option<String>) -> Result<Self, String> {
        Ok(Self {
            parsed: parse(article)?,
            author,
            published,
        })
    }

    fn note(text: &Value, media: &Value, author: Option<String>, published: Option<String>) -> Result<Self, String> {
        let text = text.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("未返回文章正文")?;
        let mut blocks: Vec<_> = text.replace("\r\n", "\n").split("\n\n")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Block::Paragraph(vec![Span { text: s.to_owned(), ..Default::default() }]))
            .collect();
        let mut images = Vec::new();
        let mut skipped = 0;
        for item in media.as_array().into_iter().flatten().take(x::MAX_MEDIA) {
            if item["type"] != "photo" {
                skipped += 1;
                continue;
            }
            let url = item["media_url_https"].as_str().and_then(media_url)
                .ok_or("X 返回了无效的图片地址")?;
            blocks.push(Block::Image { index: images.len(), caption: None });
            images.push(url);
        }
        Ok(Self {
            parsed: Parsed { title: String::new(), cover: None, blocks, images, skipped },
            author,
            published,
        })
    }
}

/// Accepts only plain status links; explains the article, photo and video forms.
fn status_id(url: &Url) -> Result<&str, String> {
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    match x::post(url, "article") {
        Ok(Some((id, _))) => Ok(id),
        Ok(None) => Err("请粘贴公开 X 文章的帖子链接".into()),
        Err(_) if parts.contains(&"article") => {
            Err("请粘贴分享这篇文章的帖子链接（…/status/…），文章页链接无法直接读取".into())
        }
        Err(_) if parts.iter().any(|p| *p == "photo" || *p == "video") => {
            Err("这是 X 图片或视频链接，请改用「图片」或「视频」插入".into())
        }
        Err(error) => Err(error),
    }
}

/// `pbs.twimg.com/media/<name>.<ext>` → `…/media/<name>?format=<ext>&name=orig`.
fn media_url(raw: &str) -> Option<Url> {
    let mut url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || url.host_str() != Some("pbs.twimg.com")
        || !url.path().starts_with("/media/")
    {
        return None;
    }
    let path = url.path().to_owned();
    let pairs: Vec<(String, String)> = match path.rsplit_once('.') {
        Some((stem, ext)) if !ext.contains('/') && !ext.is_empty() => {
            url.set_path(stem);
            vec![("format".into(), ext.into())]
        }
        _ => url
            .query_pairs()
            .filter(|(k, _)| k != "name")
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect(),
    };
    url.set_query(None);
    {
        let mut query = url.query_pairs_mut();
        for (k, v) in pairs {
            query.append_pair(&k, &v);
        }
        query.append_pair("name", "orig");
    }
    Some(url)
}

fn web_link(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let candidate = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let url = Url::parse(&candidate).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host_str().is_some()).then(|| url.into())
}

#[derive(Clone, Default, PartialEq)]
struct Attr {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
    link: Option<String>,
}

fn number(value: &Value) -> Option<usize> {
    value
        .as_u64()
        .map(|v| v as usize)
        .or_else(|| value.as_str()?.parse().ok())
}

fn key(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|v| v.to_string()))
}

/// Splits block text into styled spans. Draft.js offsets count UTF-16 code units.
fn inline(block: &Value, entities: &HashMap<String, &Value>) -> Vec<Span> {
    let text = block["text"].as_str().unwrap_or("");
    let units = text.encode_utf16().count();
    let mut attrs = vec![Attr::default(); units];
    let mut mark = |from: usize, to: usize, apply: &dyn Fn(&mut Attr)| {
        // Ranges past the text are clipped rather than rejected.
        for attr in attrs.iter_mut().take(to.min(units)).skip(from) {
            apply(attr);
        }
    };
    for range in block["inlineStyleRanges"].as_array().into_iter().flatten() {
        let (Some(offset), Some(length)) = (number(&range["offset"]), number(&range["length"]))
        else {
            continue;
        };
        let style = range["style"].as_str().unwrap_or("").to_ascii_lowercase();
        let apply: &dyn Fn(&mut Attr) = match style.as_str() {
            "bold" => &|a: &mut Attr| a.bold = true,
            "italic" => &|a: &mut Attr| a.italic = true,
            "strikethrough" => &|a: &mut Attr| a.strike = true,
            "code" => &|a: &mut Attr| a.code = true,
            _ => continue,
        };
        mark(offset, offset + length, apply);
    }
    for range in block["entityRanges"].as_array().into_iter().flatten() {
        let (Some(offset), Some(length)) = (number(&range["offset"]), number(&range["length"]))
        else {
            continue;
        };
        let Some(entity) = key(&range["key"]).and_then(|k| entities.get(&k)) else {
            continue;
        };
        if entity["type"].as_str().map(str::to_ascii_uppercase).as_deref() != Some("LINK") {
            continue;
        }
        let data = &entity["data"];
        if let Some(link) = [&data["url"], &data["href"]]
            .into_iter()
            .find_map(|v| web_link(v.as_str()?))
        {
            mark(offset, offset + length, &|a: &mut Attr| a.link = Some(link.clone()));
        }
    }
    let data = &block["data"];
    for (list, mention) in [(&data["urls"], false), (&data["mentions"], true)] {
        for range in list.as_array().into_iter().flatten() {
            let (Some(from), Some(to)) = (number(&range["fromIndex"]), number(&range["toIndex"]))
            else {
                continue;
            };
            let label = range["text"].as_str().unwrap_or("");
            let link = if mention {
                let handle = label.trim_start_matches('@');
                (!handle.is_empty() && handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
                    .then(|| format!("https://x.com/{handle}"))
            } else {
                [&range["expanded_url"], &range["url"]]
                    .into_iter()
                    .find_map(|v| web_link(v.as_str()?))
                    .or_else(|| web_link(label))
            };
            if let Some(link) = link {
                mark(from, to, &|a: &mut Attr| a.link = Some(link.clone()));
            }
        }
    }
    let mut spans: Vec<Span> = Vec::new();
    let mut unit = 0;
    for ch in text.chars() {
        let attr = attrs.get(unit).cloned().unwrap_or_default();
        unit += ch.len_utf16();
        match spans.last_mut() {
            Some(last)
                if last.bold == attr.bold
                    && last.italic == attr.italic
                    && last.strike == attr.strike
                    && last.code == attr.code
                    && last.link == attr.link =>
            {
                last.text.push(ch)
            }
            _ => spans.push(Span {
                text: ch.into(),
                bold: attr.bold,
                italic: attr.italic,
                strike: attr.strike,
                code: attr.code,
                link: attr.link,
            }),
        }
    }
    spans
}

fn parse(article: &Value) -> Result<Parsed, String> {
    let content = if article["content"]["blocks"].is_array() {
        &article["content"]
    } else {
        &article["content_state"]
    };
    let blocks = content["blocks"]
        .as_array()
        .filter(|b| !b.is_empty())
        .ok_or("X 未返回文章正文")?;
    let entities: HashMap<String, &Value> = match &content["entityMap"] {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| Some((key(&item["key"])?, &item["value"])))
            .collect(),
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        _ => HashMap::new(),
    };
    let media: HashMap<String, Url> = article["media_entities"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            Some((
                key(&m["media_id"])?,
                media_url(m["media_info"]["original_img_url"].as_str()?)?,
            ))
        })
        .collect();
    let mut images: Vec<Url> = Vec::new();
    let mut add_image = |url: &Url| -> usize {
        images.iter().position(|u| u == url).unwrap_or_else(|| {
            images.push(url.clone());
            images.len() - 1
        })
    };
    let cover = article["cover_media"]["media_info"]["original_img_url"]
        .as_str()
        .and_then(media_url)
        .map(|url| add_image(&url));
    let mut out: Vec<Block> = Vec::new();
    let mut skipped = 0;
    for block in blocks {
        let kind = block["type"].as_str().unwrap_or("");
        let text = block["text"].as_str().unwrap_or("");
        let blank = text.trim().is_empty();
        match kind {
            "atomic" => {
                let ranges = block["entityRanges"].as_array().filter(|r| !r.is_empty());
                for range in ranges.into_iter().flatten() {
                    let Some(entity) = key(&range["key"]).and_then(|k| entities.get(&k)) else {
                        skipped += 1;
                        continue;
                    };
                    let data = &entity["data"];
                    let entity_type = entity["type"].as_str().unwrap_or("").to_ascii_uppercase();
                    match entity_type.as_str() {
                        "MEDIA" => {
                            let caption = data["caption"]
                                .as_str()
                                .map(str::trim)
                                .filter(|c| !c.is_empty())
                                .map(str::to_owned);
                            for item in data["mediaItems"].as_array().into_iter().flatten() {
                                match key(&item["mediaId"]).and_then(|id| media.get(&id)) {
                                    Some(url) => out.push(Block::Image {
                                        index: add_image(url),
                                        caption: caption.clone(),
                                    }),
                                    None => skipped += 1,
                                }
                            }
                        }
                        "DIVIDER" => out.push(Block::Divider),
                        "MARKDOWN" => match data["markdown"].as_str().filter(|m| !m.trim().is_empty()) {
                            Some(markdown) => out.push(Block::Markdown(markdown.to_owned())),
                            None => skipped += 1,
                        },
                        "LATEX" => {
                            let tex = [&data["latex"], &data["tex"]]
                                .into_iter()
                                .find_map(|v| v.as_str())
                                .unwrap_or(text)
                                .trim();
                            if tex.is_empty() {
                                skipped += 1
                            } else {
                                out.push(Block::Math(tex.to_owned()))
                            }
                        }
                        "TWEET" => match key(&data["tweetId"])
                            .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
                        {
                            Some(id) => out.push(Block::Embed(format!("https://x.com/i/status/{id}"))),
                            None => skipped += 1,
                        },
                        "LINK" => match [&data["url"], &data["href"]]
                            .into_iter()
                            .find_map(|v| web_link(v.as_str()?))
                        {
                            Some(link) => out.push(Block::Embed(link)),
                            None => skipped += 1,
                        },
                        "TWEMOJI" => {}
                        _ => skipped += 1,
                    }
                }
                if ranges.is_none() && !blank {
                    skipped += 1;
                    out.push(Block::Paragraph(inline(block, &entities)));
                }
            }
            "unstyled" | "paragraph" => {
                if !blank {
                    out.push(Block::Paragraph(inline(block, &entities)))
                }
            }
            "header-one" | "header-two" | "header-three" | "header-four" | "header-five"
            | "header-six" => {
                if !blank {
                    let level = ["one", "two", "three", "four", "five", "six"]
                        .iter()
                        .position(|n| kind.ends_with(n))
                        .unwrap_or(0) as u8
                        + 1;
                    out.push(Block::Heading {
                        level,
                        spans: inline(block, &entities),
                    })
                }
            }
            "blockquote" => {
                if !blank {
                    out.push(Block::Quote(inline(block, &entities)))
                }
            }
            "unordered-list-item" | "ordered-list-item" => out.push(Block::ListItem {
                ordered: kind == "ordered-list-item",
                depth: number(&block["depth"]).unwrap_or(0).min(4) as u8,
                spans: inline(block, &entities),
            }),
            "code-block" => match out.last_mut() {
                // Draft.js stores each code line as its own block.
                Some(Block::Code(code)) => {
                    code.push('\n');
                    code.push_str(text);
                }
                _ => out.push(Block::Code(text.to_owned())),
            },
            _ => {
                if !blank {
                    skipped += 1;
                    out.push(Block::Paragraph(inline(block, &entities)));
                }
            }
        }
    }
    if out.is_empty() {
        return Err("X 未返回文章正文".into());
    }
    if images.len() > MAX_IMAGES {
        return Err(format!("文章配图超过 {MAX_IMAGES} 张，暂不支持导入"));
    }
    let title = article["title"].as_str().map(str::trim).unwrap_or("");
    Ok(Parsed {
        title: if title.is_empty() {
            "X 文章".into()
        } else {
            title.chars().take(200).collect()
        },
        cover,
        blocks: out,
        images,
        skipped,
    })
}

fn read_json(file: &mut NamedTempFile, what: &str) -> Result<Value, String> {
    serde_json::from_reader(file.as_file_mut()).map_err(|_| format!("无法解析{what}返回的数据"))
}

fn fx_source(id: &str, value: &Value) -> Result<Source, String> {
    let status = &value["status"];
    let author = status["author"]["screen_name"].as_str().map(str::to_owned);
    let article = &status["article"];
    // A regular post's text may be only a teaser for a separate Article.
    if article.is_null() && status["is_note_tweet"] == true {
        let post = super::fxtwitter::normalize(value, id).ok_or("无法读取这条公开 X 帖子")?;
        let published = status["created_timestamp"].as_i64().map(civil_date);
        return Source::note(&status["text"], &post["mediaDetails"], author, published);
    }
    if !article.is_object() {
        return Err("未返回文章正文".into());
    }
    let published = article["created_at"]
        .as_str()
        .filter(|d| d.len() >= 10 && d.is_char_boundary(10))
        .map(|d| d[..10].to_owned());
    Source::article(article, author, published)
}

/// Days since 1970-01-01 → `YYYY-MM-DD` (Howard Hinnant's civil-from-days).
fn civil_date(secs: i64) -> String {
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

fn graphql(id: &str, file: &mut NamedTempFile, task: &dyn Task) -> Result<Source, String> {
    let auth = vec![format!("Authorization: Bearer {BEARER}")];
    let activate = Url::parse("https://api.x.com/1.1/guest/activate.json").unwrap();
    let post = Extra {
        headers: &auth,
        post: true,
    };
    fetch_with(activate, None, &post, file.as_file_mut(), MAX_PAGE, task, false)?;
    let guest = read_json(file, " X 官方接口")?;
    let token = guest["guest_token"]
        .as_str()
        .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("未获得访客令牌")?
        .to_owned();
    let mut url =
        Url::parse(&format!("https://api.x.com/graphql/{QUERY_ID}/TweetResultByRestId")).unwrap();
    let variables = json!({"tweetId": id, "withCommunity": false,
        "includePromotedContent": false, "withVoice": false});
    url.query_pairs_mut()
        .append_pair("variables", &variables.to_string())
        .append_pair("features", FEATURES)
        .append_pair(
            "fieldToggles",
            r#"{"withArticleRichContentState":true,"withArticlePlainText":false}"#,
        );
    let headers = vec![auth[0].clone(), format!("x-guest-token: {token}")];
    let get = Extra {
        headers: &headers,
        post: false,
    };
    fetch_with(url, None, &get, file.as_file_mut(), MAX_PAGE, task, false)?;
    graphql_source(id, &read_json(file, " X 官方接口")?)
}

fn graphql_source(id: &str, value: &Value) -> Result<Source, String> {
    let mut result = &value["data"]["tweetResult"]["result"];
    if result["__typename"] == "TweetWithVisibilityResults" {
        result = &result["tweet"];
    }
    if result["rest_id"] != id {
        return Err("读取到的文章与帖子不一致，请稍后重试".into());
    }
    let user = &result["core"]["user_results"]["result"];
    let author = user["core"]["screen_name"]
        .as_str()
        .or(user["legacy"]["screen_name"].as_str())
        .map(str::to_owned);
    let article = &result["article"]["article_results"]["result"];
    if result["article"].is_null() {
        let note = &result["note_tweet"]["note_tweet_results"]["result"];
        let media = &result["legacy"]["extended_entities"]["media"];
        let published = id.parse::<u64>().ok().filter(|id| *id >= 1 << 22)
            .map(|id| civil_date(((id >> 22) as i64 + 1_288_834_974_657) / 1000));
        return Source::note(&note["text"], media, author, published);
    }
    if !article["content_state"].is_object() {
        return Err("未返回文章正文".into());
    }
    let published = article["metadata"]["first_published_at_secs"]
        .as_i64()
        .map(civil_date);
    Source::article(article, author, published)
}

pub fn download(link: &str, dir: &Path, task: &dyn Task) -> Result<Article, String> {
    let url = Url::parse(link.trim()).map_err(|_| "X 文章链接无效")?;
    let id = status_id(&url)?.to_owned();
    let temp = || NamedTempFile::new_in(dir).map_err(|e| e.to_string());
    let mut file = temp()?;
    let source = x::with_fallback(task, x::Provider::FxTwitter, |provider| match provider {
        x::Provider::FxTwitter => {
            let value = super::fxtwitter::fetch_post(&id, file.as_file_mut(), task)?;
            fx_source(&id, &value)
        }
        x::Provider::Official => graphql(&id, &mut file, task),
    })?;
    let parsed = source.parsed;
    let author = source.author;
    let total = parsed.images.len();
    let mut images = Vec::with_capacity(total);
    for (i, url) in parsed.images.into_iter().enumerate() {
        task.step(i + 1, total);
        let mut file = temp()?;
        fetch(url, None, file.as_file_mut(), images::MAX_IMAGE, task, true)?;
        let ext = images::image_extension(&prefix(file.as_file_mut())?)
            .ok_or("X 返回的文章配图格式不受支持")?;
        images.push(images::Image {
            file,
            name: format!("x-article-{}.{ext}", i + 1),
        });
    }
    if task.cancelled() {
        return Err("已取消".into());
    }
    Ok(Article {
        title: parsed.title,
        url: match &author {
            Some(handle) => format!("https://x.com/{handle}/status/{id}"),
            None => format!("https://x.com/i/status/{id}"),
        },
        author,
        published: source.published,
        cover: parsed.cover,
        blocks: parsed.blocks,
        images,
        skipped: parsed.skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FX: &str = include_str!("../tests/fixtures/x-article-fxtwitter.json");
    const GQL: &str = include_str!("../tests/fixtures/x-article-graphql.json");

    fn span(text: &str) -> Span {
        Span {
            text: text.into(),
            ..Default::default()
        }
    }

    #[test]
    fn long_posts_keep_paragraphs_and_photos_without_importing_teasers() {
        let mut fx = json!({"status":{
            "id":"42", "is_note_tweet":true, "text":"First\r\nline\r\n\r\nSecond",
            "created_timestamp":1797761400,"author":{"screen_name":"writer"},
            "media":{"all":[{"type":"photo","url":"https://pbs.twimg.com/media/pic.jpg"}]}
        }});
        let source = fx_source("42", &fx).unwrap();
        assert_eq!(source.published.as_deref(),Some("2026-12-20"));
        assert_eq!(source.author.as_deref(),Some("writer"));
        assert!(source.parsed.title.is_empty());
        assert_eq!(source.parsed.blocks, vec![
            Block::Paragraph(vec![span("First\nline")]),
            Block::Paragraph(vec![span("Second")]),
            Block::Image {index:0,caption:None},
        ]);
        assert_eq!(source.parsed.images.len(), 1);
        fx["status"]["is_note_tweet"] = json!(false);
        assert!(fx_source("42", &fx).is_err());
        let gql=json!({"data":{"tweetResult":{"result":{"rest_id":"42","note_tweet":{
            "note_tweet_results":{"result":{"text":"Full text"}}}}}}});
        assert_eq!(graphql_source("42",&gql).unwrap().parsed.blocks, vec![Block::Paragraph(vec![span("Full text")])]);
        assert!(graphql_source("43",&gql).is_err());
    }

    #[test]
    fn parses_live_fxtwitter_sample() {
        let value: Value = serde_json::from_str(FX).unwrap();
        let parsed = parse(&value["status"]["article"]).unwrap();
        assert_eq!(
            parsed.title,
            "Full guide: how to unlock extreme focus on command"
        );
        let count = |f: fn(&Block) -> bool| parsed.blocks.iter().filter(|b| f(b)).count();
        assert_eq!(count(|b| matches!(b, Block::Heading { level: 2, .. })), 6);
        assert_eq!(count(|b| matches!(b, Block::ListItem { ordered: true, .. })), 8);
        assert_eq!(count(|b| matches!(b, Block::ListItem { ordered: false, .. })), 11);
        assert_eq!(count(|b| matches!(b, Block::Quote(_))), 3);
        assert_eq!(count(|b| matches!(b, Block::Image { .. })), 3);
        assert_eq!(parsed.cover, Some(0));
        assert_eq!(parsed.images.len(), 4);
        assert_eq!(
            parsed.images[0].as_str(),
            "https://pbs.twimg.com/media/G_Cd8kTWoAAaOlJ?format=jpg&name=orig"
        );
        assert_eq!(parsed.skipped, 0);
        let Block::Paragraph(first) = &parsed.blocks[0] else {
            panic!("first block should be a paragraph")
        };
        assert_eq!(first[0].text, "You haven't experienced anything near what you're capable of.");
        assert!(parsed.blocks.iter().any(|b| matches!(b,
            Block::Paragraph(s) if s.iter().any(|s| s.bold)
        )));
    }

    #[test]
    fn graphql_and_fxtwitter_samples_agree() {
        let fx: Value = serde_json::from_str(FX).unwrap();
        let gql: Value = serde_json::from_str(GQL).unwrap();
        let article = &gql["data"]["tweetResult"]["result"]["article"]["article_results"]["result"];
        assert_eq!(parse(article).unwrap(), parse(&fx["status"]["article"]).unwrap());
    }

    /// Shapes for links, code, dividers, formulas and embeds follow the FxTwitter
    /// OpenAPI schema and Draft.js conventions; no public sample was available.
    #[test]
    fn maps_rich_entities_with_utf16_offsets() {
        let article = json!({
            "title": "  中文标题 ",
            "media_entities": [{"media_id": "9", "media_info": {"original_img_url": "https://pbs.twimg.com/media/X.png"}}],
            "content": {"entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com/a"}}},
                {"key": "1", "value": {"type": "DIVIDER", "data": {}}},
                {"key": "2", "value": {"type": "MARKDOWN", "data": {"markdown": "```rust\nfn main() {}\n```"}}},
                {"key": "3", "value": {"type": "LATEX", "data": {}}},
                {"key": "4", "value": {"type": "TWEET", "data": {"tweetId": "123"}}},
                {"key": "5", "value": {"type": "POLL", "data": {}}},
                {"key": "6", "value": {"type": "MEDIA", "data": {"caption": "图注", "mediaItems": [{"mediaId": "9"}, {"mediaId": "404"}]}}},
                {"key": "7", "value": {"type": "MEDIA", "data": {"mediaItems": [{"mediaId": "9"}]}}}
            ], "blocks": [
                {"type": "unstyled", "text": "😀加粗 链接", "inlineStyleRanges": [{"offset": 2, "length": 2, "style": "Bold"}],
                 "entityRanges": [{"key": 0, "offset": 5, "length": 2}], "data": {}},
                {"type": "unstyled", "text": "hi @jack see x.co", "inlineStyleRanges": [], "entityRanges": [],
                 "data": {"mentions": [{"text": "jack", "fromIndex": 3, "toIndex": 8}], "urls": [{"text": "x.co", "fromIndex": 13, "toIndex": 17}]}},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 1, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 2, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": "E=mc^2", "entityRanges": [{"key": 3, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 4, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 5, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 6, "offset": 0, "length": 1}]},
                {"type": "atomic", "text": " ", "entityRanges": [{"key": 7, "offset": 0, "length": 1}]},
                {"type": "unordered-list-item", "text": "nested", "depth": 1},
                {"type": "code-block", "text": "a"},
                {"type": "code-block", "text": "b"},
                {"type": "header-one", "text": "H"},
                {"type": "mystery", "text": "kept"},
                {"type": "unstyled", "text": "   "}
            ]}
        });
        let parsed = parse(&article).unwrap();
        assert_eq!(parsed.title, "中文标题");
        assert_eq!(parsed.cover, None);
        let link = |text: &str, href: &str| Span {
            link: Some(href.into()),
            ..span(text)
        };
        assert_eq!(
            parsed.blocks,
            vec![
                Block::Paragraph(vec![
                    span("😀"),
                    Span { bold: true, ..span("加粗") },
                    span(" "),
                    link("链接", "https://example.com/a"),
                ]),
                Block::Paragraph(vec![
                    span("hi "),
                    link("@jack", "https://x.com/jack"),
                    span(" see "),
                    link("x.co", "https://x.co/"),
                ]),
                Block::Divider,
                Block::Markdown("```rust\nfn main() {}\n```".into()),
                Block::Math("E=mc^2".into()),
                Block::Embed("https://x.com/i/status/123".into()),
                Block::Image { index: 0, caption: Some("图注".into()) },
                Block::Image { index: 0, caption: None },
                Block::ListItem { ordered: false, depth: 1, spans: vec![span("nested")] },
                Block::Code("a\nb".into()),
                Block::Heading { level: 1, spans: vec![span("H")] },
                Block::Paragraph(vec![span("kept")]),
            ]
        );
        assert_eq!(parsed.images.len(), 1);
        // POLL entity, missing media 404 and the unknown block type.
        assert_eq!(parsed.skipped, 3);
        assert!(parse(&json!({"content": {"blocks": []}})).is_err());
    }

    #[test]
    fn accepts_only_status_links() {
        let id = |link: &str| status_id(&Url::parse(link).unwrap()).map(str::to_owned);
        assert_eq!(id("https://x.com/a/status/42?s=20").unwrap(), "42");
        assert_eq!(id("https://twitter.com/i/web/status/42").unwrap(), "42");
        assert!(id("https://x.com/i/article/42").unwrap_err().contains("帖子链接"));
        assert!(id("https://x.com/a/article/42").unwrap_err().contains("帖子链接"));
        assert!(id("https://x.com/a/status/42/photo/1").unwrap_err().contains("「图片」"));
        assert!(id("https://example.com/a/status/42").is_err());
    }

    #[test]
    fn normalizes_media_and_dates() {
        assert_eq!(
            media_url("https://pbs.twimg.com/media/A?format=webp&name=small").unwrap().as_str(),
            "https://pbs.twimg.com/media/A?format=webp&name=orig"
        );
        assert!(media_url("https://example.com/media/A.jpg").is_none());
        assert_eq!(civil_date(1_768_761_227), "2026-01-18");
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(web_link("javascript:alert(1)"), None);
    }

    #[test]
    #[ignore = "downloads a public X Article over the network"]
    fn downloads_public_x_article() {
        struct Live(Option<String>);
        impl Task for Live {
            fn cancelled(&self) -> bool {
                false
            }
            fn progress(&self, _: u64, _: Option<u64>) {}
            fn x_proxy(&self) -> Option<(&str, &str)> {
                Some((self.0.as_deref()?, ""))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let task = Live(std::env::var("HTTPS_PROXY").ok());
        let link = std::env::var("ONEBOX_TEST_X_ARTICLE")
            .unwrap_or("https://x.com/thedankoe/status/2012956603297964167".into());
        let article = download(&link, dir.path(), &task).unwrap();
        if std::env::var_os("ONEBOX_TEST_X_ARTICLE").is_some() {
            assert!(!article.blocks.is_empty());
            println!("{} blocks, {} images, {:?}",article.blocks.len(),article.images.len(),article.published);
            return;
        }
        assert!(!article.title.is_empty());
        assert!(article.blocks.len() > 10);
        assert_eq!(article.images.len(), 4);
        // The fallback alone must also read the body.
        let mut file = NamedTempFile::new_in(dir.path()).unwrap();
        let id = link.rsplit('/').next().unwrap();
        let official = graphql(id, &mut file, &task).unwrap();
        assert!(official.parsed.blocks.len() > 10);
    }
}
