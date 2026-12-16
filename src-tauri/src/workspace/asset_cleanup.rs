//! Only direct, content-addressed Onebox imports are eligible. Be conservative:
//! any mention of the hash in any open root protects every copy of that file.
use super::{active_roots, workspace_path, workspace_preference};
use crate::{
    attachments::{copy_with_hash, document_name, ASSET_HASH_LEN, FILE_OPERATION},
    fs::selected_path,
    workspace_links::links,
};
use percent_encoding::percent_decode;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
};

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub(crate) struct Candidate {
    name: String,
    bytes: u64,
    hash: String,
}

fn text_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "md" | "markdown"
            | "mdown"
            | "mkd"
            | "mdx"
            | "txt"
            | "html"
            | "htm"
            | "css"
            | "svg"
            | "xml"
            | "json"
            | "canvas"
            | "yaml"
            | "yml"
            | "org"
            | "rst"
            | "csv"
    )
}

fn mentions(data: &[u8], remaining: &mut BTreeSet<String>) {
    // Keep raw mentions too (wiki links, HTML, front matter, unused link definitions).
    let decoded: Vec<_> = percent_decode(data)
        .filter(|b| *b != 0)
        .map(|b| b.to_ascii_lowercase())
        .collect();
    for run in decoded.split(|b| !b.is_ascii_hexdigit()) {
        for hash in run.windows(ASSET_HASH_LEN) {
            if let Ok(key) = std::str::from_utf8(hash) {
                remaining.remove(key);
            }
        }
    }
}

fn check_references(path: &Path, remaining: &mut BTreeSet<String>) -> io::Result<()> {
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut line = Vec::new();
    let mut entities = false;
    while !remaining.is_empty() && reader.read_until(b'\n', &mut line)? != 0 {
        entities |= line.windows(2).any(|w| w == b"&#");
        mentions(&line, remaining);
        line.clear();
    }
    // CommonMark also allows numeric character references inside a URL.
    if entities && document_name(path) && !remaining.is_empty() {
        let text = fs::read_to_string(path)?;
        for link in links(&text) {
            mentions(link.href.as_bytes(), remaining);
        }
    }
    Ok(())
}

fn scan(roots: &[PathBuf], folder: &Path) -> Result<Vec<Candidate>, String> {
    let root = roots
        .iter()
        .find(|r| folder.starts_with(r) && folder != *r)
        .ok_or("请先打开 assets 所在的工作区")?;
    if folder.file_name().is_none_or(|name| name != "assets")
        || root.canonicalize().as_ref().ok() != Some(root)
    {
        return Err("只能清理工作区内的 assets 文件夹".into());
    }
    let folder = workspace_path(root, root, folder)?;
    let error = |e: io::Error| format!("未能完整检查工作区，已停止清理（{e}）");
    let mut files = Vec::new();
    let mut remaining = BTreeSet::new();
    let mut sidecars = BTreeSet::new();
    for entry in fs::read_dir(&folder).map_err(error)? {
        let entry = entry.map_err(error)?;
        let path = entry.path();
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if let Some(video) = name.strip_suffix(".onebox-subtitles.json") {
            sidecars.insert(video.to_owned());
        }
        if !entry.file_type().map_err(error)?.is_file() || document_name(&path) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem.len() == ASSET_HASH_LEN && stem.bytes().all(|b| b.is_ascii_hexdigit()) {
            remaining.insert(stem.to_owned());
            files.push((name, stem.to_owned()));
        }
    }
    if remaining.is_empty() {
        return Ok(Vec::new());
    }
    let mut dirs = roots.to_vec();
    while let Some(dir) = dirs.pop() {
        if !fs::symlink_metadata(&dir).map_err(error)?.is_dir() {
            return Err("有工作区无法访问，已停止清理".into());
        }
        for entry in fs::read_dir(&dir).map_err(error)? {
            let entry = entry.map_err(error)?;
            let ty = entry.file_type().map_err(error)?;
            let path = entry.path();
            if ty.is_dir() && entry.file_name() != ".git" {
                dirs.push(path);
            } else if ty.is_file() && text_file(&path) {
                check_references(&path, &mut remaining)
                    .map_err(|e| format!("无法检查 {}（{e}）", path.display()))?;
            } else if ty.is_symlink() {
                if let Ok(target) = path.canonicalize() {
                    mentions(target.to_string_lossy().as_bytes(), &mut remaining);
                }
            }
            if remaining.is_empty() {
                return Ok(Vec::new());
            }
        }
    }
    let mut result = Vec::new();
    for (name, stem) in files {
        if !remaining.contains(&stem) || sidecars.contains(&name) {
            continue;
        }
        let path = workspace_path(root, root, &folder.join(&name))?;
        let file = fs::File::open(path).map_err(error)?;
        let bytes = file.metadata().map_err(error)?.len();
        let hash = copy_with_hash(file, io::sink())?;
        if hash.starts_with(&stem) {
            result.push(Candidate { name, bytes, hash });
        }
    }
    result.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    Ok(result)
}

fn verified_selection(
    folder: &Path,
    current: &[Candidate],
    selected: &[Candidate],
) -> Result<Vec<PathBuf>, String> {
    let mut available: HashSet<_> = current.iter().collect();
    let mut paths = Vec::new();
    for item in selected {
        let verified = available.take(item).ok_or("附件或引用已变化，请重新扫描")?;
        paths.push(folder.join(&verified.name));
    }
    Ok(paths)
}

#[tauri::command]
pub(crate) async fn workspace_unused_assets(
    app: tauri::AppHandle,
    folder: String,
    selected: Option<Vec<Candidate>>,
) -> Result<Vec<Candidate>, String> {
    let settings = workspace_preference(&app)?;
    let folder = selected_path(&app, folder)?;
    tokio::task::spawn_blocking(move || {
        let _lock = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let current = scan(&active_roots(&settings)?, &folder)?;
        let Some(selected) = selected else {
            return Ok(current);
        };
        let paths = verified_selection(&folder, &current, &selected)?;
        #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
        trash::delete_all(paths).map_err(|e| format!("未能全部移到废纸篓，请重新扫描（{e}）"))?;
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        return Err("此平台不支持移到废纸篓".into());
        Ok(selected)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::stage_attachment;

    fn import(root: &Path, bytes: &[u8], filename: &str) -> String {
        let item = stage_attachment(root, bytes, filename, None)
            .unwrap()
            .persist()
            .unwrap();
        serde_json::to_value(item).unwrap()["href"]
            .as_str()
            .unwrap()
            .strip_prefix("assets/")
            .unwrap()
            .to_owned()
    }

    #[test]
    fn protects_cross_root_references_sidecars_and_unmanaged_files() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("中文 空格");
        let other = base.join("other");
        fs::create_dir_all(other.join("nested")).unwrap();
        fs::create_dir(&root).unwrap();
        let assets = root.join("assets");
        let image = import(&root, b"cover", "cover.jpg");
        let video = import(&root, b"video", "video.mp4");
        let captioned = import(&root, b"cc", "movie.mp4");
        let extra = import(&root, b"html", "html.png");
        let wiki = import(&root, b"wiki", "wiki.jpg");
        let entity = import(&root, b"entity", "entity.jpg");
        let unused = import(&root, b"unused", "unreferenced.pdf");
        let changed = import(&root, b"before", "modified.png");
        fs::write(assets.join(&changed), "after").unwrap();
        fs::write(assets.join("manual.png"), "hand copied").unwrap();
        fs::write(
            assets.join(format!("{captioned}.onebox-subtitles.json")),
            "{}",
        )
        .unwrap();
        fs::write(other.join("nested/post.MARKDOWN"),
            format!("[![封面][img]](../../中文%20空格/assets/{video}?x=1#p)\n\n[img]: <../../中文 空格/assets/%{:02x}{}>\n\n![[{}]]\n\n![实体](assets/&#{};{})",
            image.as_bytes()[0], &image[1..], wiki.to_uppercase(), entity.as_bytes()[0], &entity[1..])).unwrap();
        fs::write(
            root.join("page.html"),
            format!("<img src='assets/{extra}'>"),
        )
        .unwrap();
        let found = scan(&[root, other], &assets).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, unused);
        assert_eq!(found[0].bytes, 6);
    }

    #[test]
    fn rejects_stale_forged_and_duplicate_selections_before_trashing_anything() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let assets = root.join("assets");
        let first = import(&root, b"first", "1.jpg");
        let second = import(&root, b"2", "2.jpg");
        let roots = std::slice::from_ref(&root);
        let mut shown = scan(roots, &assets).unwrap();
        assert_eq!(shown.len(), 2);
        assert_eq!(
            verified_selection(&assets, &shown, &shown[1..]).unwrap(),
            [assets.join(&second)]
        );
        fs::write(root.join("new.md"), format!("![new](assets/{first})")).unwrap();
        let now = scan(roots, &assets).unwrap();
        assert!(verified_selection(&assets, &now, &shown).is_err());
        shown[0].name = "../outside".into();
        assert!(verified_selection(&assets, &now, &shown).is_err());
        shown[0] = scan(roots, &assets).unwrap().remove(0);
        assert!(verified_selection(&assets, &now, &shown).is_err());
        assert!(assets.join(first).exists());
        assert!(assets.join(second).exists());
    }

    #[test]
    fn refuses_unreadable_roots_unrelated_directories_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        import(&root, b"item", "1.jpg");
        let assets = root.join("assets");
        assert!(scan(&[root.clone(), root.join("offline")], &assets).is_err());
        assert!(scan(&[], &assets).is_err());
        assert!(scan(std::slice::from_ref(&root), &root).is_err());
        #[cfg(unix)]
        {
            let nested = root.join("nested");
            fs::create_dir(&nested).unwrap();
            std::os::unix::fs::symlink(&assets, nested.join("assets")).unwrap();
            assert!(scan(&[root], &nested.join("assets")).is_err());
        }
    }
}
