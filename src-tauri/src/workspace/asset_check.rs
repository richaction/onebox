use super::{active_roots, workspace_path, workspace_preference};
use crate::{
    attachments::{document_name, normalize, relative_href, FILE_OPERATION},
    markdown,
};
use pulldown_cmark::{Event, Tag};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};
use tauri::AppHandle;

#[derive(Serialize, Ord, PartialOrd, Eq, PartialEq)]
struct Source {
    document: PathBuf,
    href: String,
}

#[derive(Serialize, Default)]
struct Asset {
    // Missing files have no version. A zero-byte file is still a real file.
    version: Option<String>,
    size: u64,
    sources: BTreeSet<Source>,
}

#[derive(Serialize, Default)]
pub(crate) struct Report {
    roots: Vec<PathBuf>,
    assets: BTreeMap<PathBuf, Asset>,
    issues: Vec<String>,
    documents: usize,
    // Directory stamps detect new or renamed notes while a cleanup scan is in flight.
    #[serde(skip)]
    checked: Vec<(PathBuf, String)>,
}

#[derive(Deserialize)]
pub(crate) struct Candidate {
    path: PathBuf,
    version: String,
}

fn stamp(meta: &fs::Metadata) -> io::Result<String> {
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
        self.documents += 1;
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
            asset.size = meta.len();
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

#[tauri::command]
pub(crate) async fn check_workspace_assets(app: AppHandle) -> Result<Report, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || Ok(scan(active_roots(&settings)?)))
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
    roots: Vec<PathBuf>,
    items: Vec<Candidate>,
) -> Result<Cleanup, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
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
    let emptied: BTreeSet<_> = result.removed.iter().filter_map(|path| emptied_assets(&report.roots, path)).collect();
    for folder in emptied {
        // The attachments are gone either way. A folder that stays does no harm.
        let _ = trash(&folder);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(result.documents, 2);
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
    fn takes_an_emptied_assets_folder_along_but_nothing_else() {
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
        let removed = Candidate { version: scan(roots.to_vec()).assets[&last].version.clone().unwrap(), path: last.clone() };
        let bin = tempfile::tempdir().unwrap();
        let result = clean(roots.to_vec(), vec![removed], |path| {
            fs::rename(path, bin.path().join(path.file_name().unwrap())).map_err(|e| e.to_string())
        }).unwrap();
        assert_eq!(result.removed, std::slice::from_ref(&last));
        assert!(!assets.exists() && root.join("notes").exists());
        // It goes to the Trash as a whole, captions included.
        assert!(bin.path().join("assets").join(captions.file_name().unwrap()).exists());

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
