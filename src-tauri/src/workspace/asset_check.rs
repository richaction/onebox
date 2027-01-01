use super::{active_roots, workspace_path, workspace_preference};
use crate::{
    attachments::{copy_with_hash, document_name, normalize, relative_href, ASSET_HASH_LEN, FILE_OPERATION},
    markdown,
};
use pulldown_cmark::{Event, Tag};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;

#[derive(Ord, PartialOrd, Eq, PartialEq)]
struct Source {
    document: PathBuf,
    href: String,
}

#[derive(Default)]
struct Asset {
    // Missing files have no version. A zero-byte file is still a real file.
    version: Option<String>,
    sources: BTreeSet<Source>,
}

#[derive(Default)]
struct Report {
    roots: Vec<PathBuf>,
    assets: BTreeMap<PathBuf, Asset>,
    issues: Vec<String>,
    note_roots: BTreeSet<PathBuf>,
    // Directory stamps detect new or renamed notes while a cleanup scan is in flight.
    mentioned: BTreeSet<String>,
    checked: Vec<(PathBuf, String)>,
}

struct Candidate {
    path: PathBuf,
    version: String,
}

pub(super) fn stamp(meta: &fs::Metadata) -> io::Result<String> {
    let mut stamp = format!("{}:{:?}", meta.len(), meta.modified()?);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        stamp.push_str(&format!(":{}:{}", meta.dev(), meta.ino()));
    }
    Ok(stamp)
}

fn asset_path(roots: &[PathBuf], path: &Path) -> bool {
    roots.iter().any(|root| {
        path.strip_prefix(root).is_ok_and(|relative| {
            // Still read hidden Markdown documents, but never offer hidden files or
            // application data under dot-directories for cleanup.
            if relative
                .iter()
                .any(|part| part.as_encoded_bytes().starts_with(b"."))
            {
                return false;
            }
            std::iter::once(root.file_name().unwrap_or_default())
                .chain(relative.parent().into_iter().flat_map(Path::iter))
                .any(|name| name.eq_ignore_ascii_case("assets"))
        })
    })
}

fn destination(folder: &Path, href: &str) -> Option<PathBuf> {
    if let Some((path, _)) = relative_href(href) {
        return Some(normalize(&folder.join(path)));
    }
    if href.starts_with("file:") {
        return Some(normalize(
            &tauri::Url::parse(href).ok()?.to_file_path().ok()?,
        ));
    }
    if href.starts_with('/') && !href.starts_with("//") {
        let path = href.split(['?', '#']).next()?;
        return Some(normalize(Path::new(
            percent_encoding::percent_decode_str(path)
                .decode_utf8()
                .ok()?
                .as_ref(),
        )));
    }
    None
}

impl Report {
    fn references(&mut self, document: &Path, text: &str) {
        if let Some(root) = self.roots.iter().find(|root| document.starts_with(root)) {
            self.note_roots.insert(root.clone());
        }
        // HTML, wiki links and front matter may refer to attachments outside CommonMark.
        // Prefer keeping a duplicate over losing a reference in another Markdown dialect.
        let decoded = percent_encoding::percent_decode_str(text).decode_utf8_lossy();
        self.mentioned.extend(
            decoded
                .split(|c: char| !c.is_ascii_hexdigit())
                .filter(|part| part.len() == ASSET_HASH_LEN)
                .map(str::to_ascii_lowercase),
        );
        let folder = document.parent().unwrap();
        for event in markdown::relocation_parser(text) {
            let Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) = event
            else {
                continue;
            };
            let Some(target) = destination(folder, &dest_url) else {
                continue;
            };
            if !asset_path(&self.roots, &target) || document_name(&target) {
                continue;
            }
            // Resolve casing and Unicode normalization on case-insensitive volumes.
            let path = match target.canonicalize().or_else(|error| crate::vault::with_seal(&target).canonicalize().map_err(|_| error)) {
                Ok(real) if asset_path(&self.roots, &real) && real.is_file() => real,
                Ok(_) => continue,
                Err(e) if e.kind() == io::ErrorKind::NotFound => target,
                Err(e) => {
                    self.issues.push(format!("{}：{e}", target.display()));
                    continue;
                }
            };
            self.assets.entry(path).or_default().sources.insert(Source {
                document: document.to_owned(),
                href: markdown::url(&dest_url),
            });
        }
    }

    fn can_clean(&self, path: &Path) -> bool {
        self.note_roots.iter().any(|root| path.starts_with(root) && path.parent() != Some(root))
            && !import_id(path).is_some_and(|id| self.mentioned.contains(id))
    }

    fn visit(&mut self, path: PathBuf, folders: &mut Vec<PathBuf>) -> io::Result<()> {
        let name = path
            .file_name()
            .unwrap()
            .to_str()
            .ok_or(io::ErrorKind::InvalidData)?;
        let meta = path.symlink_metadata()?;
        if meta.is_symlink() {
            self.issues
                .push(format!("未跟随符号链接：{}", path.display()));
        } else if meta.is_dir() {
            if name != ".git" {
                folders.push(path);
            }
        } else if meta.is_file() && crate::vault::note(&path) {
            self.checked.push((path.clone(), stamp(&meta)?));
            match crate::vault::read_text(&path) {
                Ok(text) => self.references(&path, &text),
                // Nothing is cleaned up while a note may use what looks unused.
                Err(error) if crate::vault::needs_password(&error) => self.issues.push(format!("加密笔记未解锁，无法检查：{}", path.display())),
                Err(error) => return Err(error),
            }
        } else if meta.is_file() && asset_path(&self.roots, &path) {
            let asset = self.assets.entry(path).or_default();
            asset.version = Some(stamp(&meta)?);
        }
        Ok(())
    }
}

fn scan(roots: Vec<PathBuf>) -> Report {
    let mut folders = roots.clone();
    let mut report = Report {
        roots,
        ..Report::default()
    };
    while let Some(folder) = folders.pop() {
        if !folder.canonicalize().is_ok_and(|real| real == folder) {
            report
                .issues
                .push(format!("目录不可用或路径已更改：{}", folder.display()));
            continue;
        }
        match folder.metadata().and_then(|meta| stamp(&meta)) {
            Ok(version) => report.checked.push((folder.clone(), version)),
            Err(e) => report.issues.push(format!("{}：{e}", folder.display())),
        }
        match fs::read_dir(&folder) {
            Err(e) => report.issues.push(format!("{}：{e}", folder.display())),
            Ok(entries) => {
                for entry in entries {
                    match entry {
                        Err(e) => report.issues.push(format!("{}：{e}", folder.display())),
                        Ok(entry) => {
                            let path = entry.path();
                            if let Err(e) = report.visit(path.clone(), &mut folders) {
                                report.issues.push(format!("{}：{e}", path.display()));
                            }
                        }
                    }
                }
            }
        }
    }
    // Subtitle edits live beside videos and are read implicitly, without a Markdown link.
    report.assets.retain(|path, asset| {
        !asset.sources.is_empty()
            || !path
                .as_os_str()
                .as_encoded_bytes()
                .ends_with(crate::subtitles::CACHE_SUFFIX.as_bytes())
    });
    report
}

const WEEK: u64 = 7 * 24 * 60 * 60;

#[derive(Serialize, Deserialize, Default)]
struct Observation {
    roots: Vec<PathBuf>,
    checked_at: u64,
    unused: BTreeMap<PathBuf, String>,
}

struct Plan {
    roots: Vec<PathBuf>,
    items: Vec<Candidate>,
}

// Only the native scanner can propose files. The editor can consume a plan once,
// after saving any pending Markdown edits.
static PENDING: Mutex<Option<Plan>> = Mutex::new(None);

fn import_id(path: &Path) -> Option<&str> {
    if path.parent()?.file_name()? != "assets" || crate::vault::sealed(path) {
        return None;
    }
    let id = path.file_stem()?.to_str()?;
    (id.len() == ASSET_HASH_LEN && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

fn weekly_check(settings: &Path, now: u64) -> Result<Option<Plan>, String> {
    let roots = active_roots(settings)?;
    if roots.is_empty() {
        return Ok(None);
    }
    let history = settings.with_file_name("asset-observation.json");
    let previous: Observation = match fs::read(&history) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Observation::default(),
        Err(e) => return Err(e.to_string()),
    };
    let same_workspace = roots == previous.roots && now >= previous.checked_at;
    if same_workspace && now - previous.checked_at < WEEK {
        return Ok(None);
    }

    let report = scan(roots.clone());
    let mut next = Observation {
        roots: roots.clone(),
        checked_at: now,
        unused: BTreeMap::new(),
    };
    let mut items = vec![];
    // Incomplete checks break the observation chain. Never infer that every
    // attachment is unused just because no documents are available.
    if !report.note_roots.is_empty() && validate(&report, &[]).is_ok() {
        for (path, asset) in &report.assets {
            let (Some(id), Some(version)) = (import_id(path), &asset.version) else {
                continue;
            };
            if !asset.sources.is_empty() || !report.can_clean(path) {
                continue;
            }
            next.unused.insert(path.clone(), version.clone());
            if same_workspace && previous.unused.get(path) == Some(version) {
                // Only read the bytes of a mature candidate, off the UI thread.
                let file = fs::File::open(path).map_err(|e| e.to_string())?;
                if copy_with_hash(file, io::sink())?.starts_with(id) {
                    items.push(Candidate { path: path.clone(), version: version.clone() });
                }
            }
        }
    }
    if active_roots(settings)? != roots {
        return Ok(None);
    }
    super::write_file(&history, &serde_json::to_string(&next).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok((!items.is_empty()).then_some(Plan { roots, items }))
}

#[tauri::command]
pub(crate) async fn check_workspace_assets(app: AppHandle) -> Result<bool, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?;
        let plan = weekly_check(&settings, now.as_secs())?;
        let ready = plan.is_some();
        *PENDING.lock().map_err(|e| e.to_string())? = plan;
        Ok(ready)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate(report: &Report, items: &[Candidate]) -> Result<(), String> {
    if !report.issues.is_empty() || report.roots.is_empty() {
        return Err("扫描不完整，无法清理附件".into());
    }
    for (path, version) in &report.checked {
        if !path
            .symlink_metadata()
            .and_then(|meta| stamp(&meta))
            .is_ok_and(|value| value == *version)
        {
            return Err(format!(
                "扫描期间工作区有变化，请重新扫描：{}",
                path.display()
            ));
        }
    }
    let mut seen = BTreeSet::new();
    for item in items {
        if !seen.insert(&item.path)
            || !report.assets.get(&item.path).is_some_and(|asset| {
                asset.sources.is_empty() && asset.version.as_ref() == Some(&item.version)
            })
        {
            return Err(format!(
                "附件或引用已变化，请重新扫描：{}",
                item.path.display()
            ));
        }
    }
    Ok(())
}

fn verify_file(roots: &[PathBuf], item: &Candidate) -> Result<(), String> {
    let root = roots
        .iter()
        .find(|root| item.path.starts_with(root))
        .ok_or("附件不在工作区内")?;
    let path = workspace_path(root, root, &item.path)?;
    let meta = path.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || stamp(&meta).map_err(|e| e.to_string())? != item.version {
        return Err(format!("附件已变化：{}", path.display()));
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct Cleanup {
    removed: Vec<PathBuf>,
    error: Option<String>,
}

#[tauri::command]
pub(crate) async fn trash_unused_assets(
    app: AppHandle,
) -> Result<Cleanup, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let Plan { roots, items } = PENDING.lock().map_err(|e| e.to_string())?
            .take().ok_or("没有待清理的附件")?;
        let _guard = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        if roots != active_roots(&settings)? {
            return Err("工作区已变化，请重新扫描".into());
        }
        clean(roots, items, |path| {
            #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
            return trash::delete(path).map_err(|e| e.to_string());
            #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
            Err("此平台不支持移到废纸篓".into())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Nothing but files that systems leave behind, and captions of videos that are gone.
fn hollow(folder: &Path) -> bool {
    fs::read_dir(folder).is_ok_and(|entries| {
        entries.into_iter().all(|entry| {
            let Ok(entry) = entry else { return false };
            let Ok(kind) = entry.file_type() else { return false };
            if kind.is_dir() {
                return hollow(&entry.path());
            }
            let name = entry.file_name();
            kind.is_file()
                && name.to_str().is_some_and(|name| {
                    matches!(name, ".DS_Store" | "Thumbs.db" | "desktop.ini")
                        || name.strip_suffix(crate::subtitles::CACHE_SUFFIX).is_some_and(|video| !folder.join(video).exists())
                })
        })
    })
}

/// The assets folder that `removed` was in, when that was the last of its attachments.
pub(super) fn emptied_assets(roots: &[PathBuf], removed: &Path) -> Option<PathBuf> {
    let root = roots.iter().filter(|root| removed.starts_with(root)).max_by_key(|root| root.as_os_str().len())?;
    let folder = removed
        .ancestors()
        .skip(1)
        .take_while(|folder| folder != root)
        .find(|folder| folder.file_name().is_some_and(|name| name == "assets"))?;
    hollow(folder).then(|| folder.to_owned())
}

fn clean(
    roots: Vec<PathBuf>,
    items: Vec<Candidate>,
    mut trash: impl FnMut(&Path) -> Result<(), String>,
) -> Result<Cleanup, String> {
    // Validate the entire batch against a fresh scan before touching the first file.
    let report = scan(roots);
    if items.iter().any(|item| !report.can_clean(&item.path)) {
        return Err("工作区或附件引用已变化".into());
    }
    validate(&report, &items)?;
    let mut result = Cleanup {
        removed: vec![],
        error: None,
    };
    for item in items {
        let deleted = verify_file(&report.roots, &item).and_then(|_| trash(&item.path));
        if let Err(e) = deleted {
            result.error = Some(format!("无法移到废纸篓：{}（{e}）", item.path.display()));
            break;
        }
        result.removed.push(item.path);
    }
    // Only move individual verified files. A folder can contain subtitle edits
    // or new files synced between the scan and the move.
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_cleanup_only_trashes_unchanged_imports_after_two_complete_checks() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let settings = base.join("workspace.json");
        let root = base.join("notes");
        let other = base.join("other");
        let assets = root.join("assets");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir(&other).unwrap();
        super::super::save_roots(&settings, &[root.clone(), other.clone()]).unwrap();
        let add = |bytes: &[u8]| {
            let hash = copy_with_hash(bytes, io::sink()).unwrap();
            let path = assets.join(format!("{}.png", &hash[..ASSET_HASH_LEN]));
            fs::write(&path, bytes).unwrap();
            path
        };
        let unused = add(b"unused");
        let poster = add(b"poster");
        let html = add(b"html");
        let linked = add(b"linked");
        let modified = add(b"modified");
        fs::write(assets.join("manual.jpg"), "personal").unwrap();
        fs::write(assets.join("123456789abc.jpg"), "not an import").unwrap();
        fs::write(root.join("a.md"), format!(
            "[![](assets/{})](assets/movie.mp4)\n<img src='assets/{}'>",
            poster.file_name().unwrap().to_string_lossy(),
            html.file_name().unwrap().to_string_lossy()
        )).unwrap();
        let note = other.join("b.md");
        let check = |now| weekly_check(&settings, now).unwrap();
        assert!(check(1).is_none());
        fs::write(&modified, "replaced").unwrap();
        fs::write(&note, format!("![[{}]]", linked.file_name().unwrap().to_string_lossy())).unwrap();
        assert!(check(WEEK).is_none());
        let plan = check(WEEK + 1).unwrap();
        assert_eq!(plan.items.len(), 1);
        assert_eq!(plan.items[0].path, unused);
        // The editor saved a new reference after the background scan.
        fs::write(&note, format!("[live]({})", unused.display())).unwrap();
        assert!(clean(plan.roots, plan.items, |_| panic!("new reference")).is_err());
        assert!(unused.exists());
    }

    #[test]
    fn incomplete_or_changed_workspaces_restart_the_waiting_period() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let settings = base.join("workspace.json");
        let root = base.join("notes");
        fs::create_dir_all(root.join("assets")).unwrap();
        let file = root.join("assets/ba7816bf8f01.jpg");
        fs::write(&file, "abc").unwrap();
        let note = root.join("note.md");
        fs::write(&note, "ok").unwrap();
        super::super::save_roots(&settings, std::slice::from_ref(&root)).unwrap();
        let check = |week| weekly_check(&settings, week * WEEK).unwrap();
        assert!(check(1).is_none());
        fs::write(&note, [0xff]).unwrap();
        assert!(check(2).is_none());
        fs::write(&note, "ok").unwrap();
        assert!(check(3).is_none());
        let other = base.join("other");
        fs::create_dir(&other).unwrap();
        super::super::save_roots(&settings, &[root, other]).unwrap();
        assert!(check(4).is_none());
        let plan = check(5).unwrap();
        let bin = base.join("test-trash");
        let result = clean(plan.roots, plan.items, |path| {
            fs::rename(path, &bin).map_err(|e| e.to_string())
        }).unwrap();
        assert_eq!(result.removed, vec![file]);
        assert_eq!(fs::read(bin).unwrap(), b"abc");
    }

    #[test]
    fn checks_every_root_and_resolves_markdown_without_code_or_remote_links() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let notes = base.join("notes");
        let other = base.join("other");
        let assets = notes.join("assets/sub");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir(&other).unwrap();
        let image = assets.join("图 1.png");
        fs::write(&image, b"picture").unwrap();
        fs::write(assets.join("movie.mp4"), b"video").unwrap();
        fs::write(
            assets.join("movie.mp4.onebox-subtitles.json"),
            b"edited captions",
        )
        .unwrap();
        fs::write(assets.join("free.pdf"), b"").unwrap();
        fs::write(assets.join(".DS_Store"), b"hidden").unwrap();
        fs::create_dir(assets.join(".private")).unwrap();
        fs::write(assets.join(".private/metadata.json"), b"{}").unwrap();
        fs::write(
            notes.join("a.md"),
            concat!(
                "[![封面][img]](assets/sub/movie.mp4 \"onebox-video\")\n\n",
                "[img]: <assets/sub/图 1.png>\n\n",
                "[失效](assets/missing.pdf#page=3)\n\n",
                "`[code](assets/sub/free.pdf)` [remote](https://example.org/assets/out.png)\n",
                "```md\n![image](assets/sub/free.pdf)\n```\n",
            ),
        )
        .unwrap();
        fs::write(
            other.join("b.MARKDOWN"),
            "![x](../notes/assets/sub/%E5%9B%BE%201.png?v=1)",
        )
        .unwrap();
        let result = scan(vec![notes.clone(), other]);
        assert!(result.issues.is_empty());
        assert_eq!(result.note_roots.len(), 2);
        assert_eq!(result.assets.len(), 4);
        assert_eq!(result.assets[&image].sources.len(), 2);
        assert_eq!(result.assets[&assets.join("movie.mp4")].sources.len(), 1);
        let missing = &result.assets[&notes.join("assets/missing.pdf")];
        assert!(missing.version.is_none());
        assert_eq!(
            missing.sources.first().unwrap().href,
            "assets/missing.pdf#page=3"
        );
        let unused = &result.assets[&assets.join("free.pdf")];
        assert!(unused.sources.is_empty() && unused.version.is_some());
    }

    #[test]
    fn cleanup_rejects_references_changes_incomplete_scans_and_outside_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("assets")).unwrap();
        let file = root.join("assets/a.pdf");
        fs::write(&file, b"data").unwrap();
        let check = || scan(vec![root.clone()]);
        let original = check();
        let candidate = Candidate {
            path: file.clone(),
            version: original.assets[&file].version.clone().unwrap(),
        };
        let items = std::slice::from_ref(&candidate);
        validate(&original, items).unwrap();
        verify_file(&original.roots, &candidate).unwrap();
        let outside = root.join("a.pdf");
        fs::write(&outside, b"other").unwrap();
        assert!(validate(
            &check(),
            &[Candidate {
                path: outside,
                version: candidate.version.clone()
            }]
        )
        .is_err());
        let note = root.join("note.md");
        fs::write(&note, "[link](assets/a.pdf)").unwrap();
        assert!(validate(&original, items).is_err());
        assert!(validate(&check(), items).is_err());
        fs::write(&note, [0xff]).unwrap();
        assert!(validate(&check(), items).is_err());
        fs::write(&note, b"").unwrap();
        assert!(validate(&scan(vec![root.clone(), root.join("offline")]), items).is_err());
        fs::write(&file, b"replacement").unwrap();
        assert!(validate(&check(), items).is_err());
        assert!(verify_file(&original.roots, &candidate).is_err());
    }

    #[test]
    fn validates_the_whole_batch_and_reports_partial_trash_failures() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("assets")).unwrap();
        let a = root.join("assets/a.pdf");
        let b = root.join("assets/b.pdf");
        fs::write(&a, b"a").unwrap();
        fs::write(&b, b"b").unwrap();
        let roots = vec![root.clone()];
        let report = scan(roots.clone());
        let items = || {
            report
                .assets
                .iter()
                .map(|(path, asset)| Candidate {
                    path: path.clone(),
                    version: asset.version.clone().unwrap(),
                })
                .collect()
        };
        fs::write(root.join("doc.md"), "[new](assets/b.pdf)").unwrap();
        assert!(clean(roots.clone(), items(), |_| panic!(
            "must not trash anything"
        ))
        .is_err());
        fs::write(root.join("doc.md"), "").unwrap();
        let result = clean(roots, items(), |path| {
            if path == b {
                return Err("denied".into());
            }
            fs::rename(path, root.join("mock-trash")).map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(result.removed, vec![a]);
        assert!(result.error.unwrap().contains("denied"));
        assert!(b.exists());
    }

    #[test]
    fn automatic_cleanup_preserves_caption_files_and_their_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let assets = root.join("notes/assets");
        let make = |path: &str| {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "x").unwrap();
            path
        };
        let roots = [root.clone()];
        let last = make("notes/assets/sub/a.png");
        make("notes/assets/.DS_Store");
        let captions = make("notes/assets/v.mp4.onebox-subtitles.json");
        let video = make("notes/assets/v.mp4");
        assert_eq!(emptied_assets(&roots, &last), None);
        fs::remove_file(&video).unwrap();
        assert_eq!(emptied_assets(&roots, &last), None);
        make("notes/doc.md");
        let removed = Candidate { version: scan(roots.to_vec()).assets[&last].version.clone().unwrap(), path: last.clone() };
        let bin = tempfile::tempdir().unwrap();
        let result = clean(roots.to_vec(), vec![removed], |path| {
            fs::rename(path, bin.path().join(path.file_name().unwrap())).map_err(|e| e.to_string())
        }).unwrap();
        assert_eq!(result.removed, std::slice::from_ref(&last));
        assert!(assets.exists() && captions.exists());
        // Explicit file deletion can still recognize a hollow folder.
        assert_eq!(emptied_assets(&roots, &last), Some(assets.clone()));

        // Other folders, a hidden file of someone else's and a workspace called assets stay.
        fs::create_dir_all(root.join("notes/images")).unwrap();
        assert_eq!(emptied_assets(&roots, &root.join("notes/images/a.png")), None);
        make("notes/assets/.keep");
        assert_eq!(emptied_assets(&roots, &last), None);
        fs::remove_file(assets.join(".keep")).unwrap();
        assert_eq!(emptied_assets(&roots, &last), Some(assets.clone()));
        assert_eq!(emptied_assets(std::slice::from_ref(&assets), &last), None);
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_symlinks_or_trash_a_replacement() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("assets")).unwrap();
        let path = root.join("assets/alias");
        std::os::unix::fs::symlink(&root, &path).unwrap();
        let report = scan(vec![root]);
        assert!(!report.issues.is_empty());
        assert!(report.assets.is_empty());
        assert!(verify_file(
            &report.roots,
            &Candidate {
                path,
                version: String::new()
            }
        )
        .is_err());
    }
}
