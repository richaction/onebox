pub(crate) mod asset_check;
mod companions;
pub(crate) mod source_notes;
#[cfg(target_os = "macos")]
use crate::clipboard::write_files_to_pasteboard;
use crate::{
    vault,
    attachments::{copy_with_hash, document_name, normalize, relative_href, FILE_OPERATION},
    fs::{selected_path, write_file},
    workspace_links::{links, rebased_link, rewrite},
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceEntry {
    path: PathBuf,
    name: String,
    directory: bool,
    markdown: bool,
    accessible: bool,
    /// The note opens in gallery mode. Of an encrypted one only its reader knows.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    gallery: bool,
}

#[derive(Serialize)]
pub(crate) struct WorkspaceRoot {
    root: PathBuf,
    folders: Vec<PathBuf>,
    entries: Vec<WorkspaceEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceMove {
    destination: PathBuf,
    destinations: Vec<PathBuf>,
    active_document: Option<PathBuf>,
    active_document_changed: bool,
}

fn workspace_path(root: &Path, real_root: &Path, path: &Path) -> Result<PathBuf, String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "路径不在当前工作区内")?;
    for part in relative.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err("此路径不能在工作区内操作".into());
        }
    }
    let expected = real_root.join(relative);
    let actual = path
        .canonicalize()
        .map_err(|err| format!("无法访问路径：{err}"))?;
    if actual != expected {
        return Err("工作区操作需要实际路径，不能通过符号链接移动".into());
    }
    Ok(actual)
}

fn list_entries(path: &Path) -> io::Result<Vec<WorkspaceEntry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if vault::key_file(&name) {
            continue;
        }
        let kind = entry.file_type()?;
        let path = entry.path();
        let markdown = kind.is_file() && vault::note(&path);
        entries.push(WorkspaceEntry {
            gallery: markdown && document_name(&path) && crate::markdown::opens_as_gallery(&path),
            markdown,
            path,
            name,
            directory: kind.is_dir(),
            accessible: kind.is_dir() || kind.is_file(),
        });
    }
    entries.sort_by_cached_key(|entry| {
        (
            !entry.directory,
            entry.name.to_lowercase(),
            entry.name.clone(),
        )
    });
    Ok(entries)
}

fn workspace_preference(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|err| err.to_string())?
        .join("workspace.json"))
}

fn active_roots(settings: &Path) -> Result<Vec<PathBuf>, String> {
    let bytes = match fs::read(settings) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Roots(Vec<PathBuf>),
        Legacy(Option<PathBuf>),
    }
    match serde_json::from_slice(&bytes).map_err(|e| e.to_string())? {
        Saved::Roots(roots) => Ok(roots),
        Saved::Legacy(None) => Ok(vec![]),
        Saved::Legacy(Some(primary)) => {
            let mut roots = vec![primary.clone()];
            match fs::read(settings.with_file_name("workspace-folders.json")) {
                Ok(data) => {
                    let mut refs: BTreeMap<PathBuf, Vec<PathBuf>> =
                        serde_json::from_slice(&data).map_err(|e| e.to_string())?;
                    roots.extend(refs.remove(&primary).unwrap_or_default());
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
            Ok(roots)
        }
    }
}

/// The folders of the workspace, including any on a disk that is not connected.
pub(crate) fn roots(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    active_roots(&workspace_preference(app)?)
}

fn save_roots(settings: &Path, roots: &[PathBuf]) -> Result<(), String> {
    fs::create_dir_all(settings.parent().unwrap()).map_err(|e| e.to_string())?;
    write_file(
        settings,
        &serde_json::to_string(roots).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

fn add_root(roots: &mut Vec<PathBuf>, path: PathBuf) -> Result<(), String> {
    if roots.contains(&path) {
        return Ok(());
    }
    if roots
        .iter()
        .any(|root| root.starts_with(&path) || path.starts_with(root))
    {
        return Err("此文件夹与已有工作区根目录重叠".into());
    }
    fs::read_dir(&path).map_err(|e| e.to_string())?;
    roots.push(path);
    Ok(())
}

fn workspace_root(app: &AppHandle, roots: &[PathBuf]) -> Result<Option<WorkspaceRoot>, String> {
    let Some(root) = roots
        .iter()
        .find(|p| p.is_dir() && p.canonicalize().is_ok_and(|real| &real == *p))
    else {
        return Ok(None);
    };
    for path in roots {
        if path.is_dir() && path.canonicalize().is_ok_and(|real| real == *path) {
            app.fs_scope()
                .allow_directory(path, true)
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(Some(WorkspaceRoot {
        root: root.clone(),
        entries: list_entries(root).map_err(|e| e.to_string())?,
        folders: roots.iter().filter(|p| *p != root).cloned().collect(),
    }))
}

/// Deletes the view settings and thumbnails that Finder and Explorer scatter over the folders.
/// The systems make them again as needed, so there is nothing to keep in the Trash.
fn sweep(folder: &Path) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        let name = entry.file_name();
        if kind.is_dir() {
            // Not into repositories and the like, which are none of the notes.
            if !name.as_encoded_bytes().starts_with(b".") && name != "node_modules" {
                sweep(&entry.path());
            }
        } else if kind.is_file() && (name == ".DS_Store" || name == "Thumbs.db") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn sweep_in_background(roots: Vec<PathBuf>) {
    std::thread::spawn(move || roots.iter().for_each(|root| sweep(root)));
}

#[tauri::command]
pub(crate) async fn update_workspace_folder(
    app: AppHandle,
    root: PathBuf,
    path: String,
    remove: bool,
) -> Result<Option<WorkspaceRoot>, String> {
    let settings = workspace_preference(&app)?;
    let folder = if remove {
        PathBuf::from(path)
    } else {
        selected_path(&app, path)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let mut roots = active_roots(&settings)?;
        if !roots.contains(&root) {
            return Err("工作区已切换".into());
        }
        if remove {
            roots.retain(|p| p != &folder);
        } else {
            add_root(
                &mut roots,
                folder.canonicalize().map_err(|e| e.to_string())?,
            )?;
        }
        let workspace = workspace_root(&app, &roots)?;
        save_roots(&settings, &roots)?;
        if !remove {
            sweep_in_background(roots);
        }
        Ok(workspace)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RootRename {
    workspace: Option<WorkspaceRoot>,
    destination: PathBuf,
    active_document: Option<PathBuf>,
}

/// Renames `folder`, one of `roots`, on disk and replaces it in place in `roots`.
fn rename_root(roots: &mut [PathBuf], folder: &Path, name: &str) -> Result<PathBuf, String> {
    let index = roots.iter().position(|p| p == folder).ok_or("这个根目录已不在工作区中")?;
    let parent = folder.parent().ok_or("找不到上级目录")?;
    let destination = parent.join(rename_leaf(folder, name, true)?);
    if destination == folder {
        return Ok(destination);
    }
    if !case_only_rename(folder, &destination).map_err(|e| e.to_string())? {
        ensure_absent(&destination).map_err(|_| "同一位置已有同名文件夹".to_string())?;
    }
    rename_noclobber(folder, &destination).map_err(|e| e.to_string())?;
    roots[index] = destination.clone();
    Ok(destination)
}

/// Renames a root folder on disk and points the workspace at its new name. The folder keeps its
/// place among the roots; links inside it are relative and stay valid.
#[tauri::command]
pub(crate) async fn rename_workspace_root(
    app: AppHandle,
    root: PathBuf,
    folder: PathBuf,
    name: String,
    active_document: Option<PathBuf>,
) -> Result<RootRename, String> {
    let settings = workspace_preference(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let mut roots = active_roots(&settings)?;
        if !roots.contains(&root) {
            return Err("工作区已切换".into());
        }
        let destination = rename_root(&mut roots, &folder, &name)?;
        if destination == folder {
            return Ok(RootRename { workspace: workspace_root(&app, &roots)?, destination, active_document });
        }
        let workspace = match workspace_root(&app, &roots).and_then(|workspace| save_roots(&settings, &roots).map(|_| workspace)) {
            Ok(workspace) => workspace,
            Err(error) => {
                let undo = rename_noclobber(&destination, &folder).map_err(|e| e.to_string());
                return Err(report_rollback(error, undo));
            }
        };
        let active_document = active_document.map(|path| match path.strip_prefix(&folder) {
            Ok(rest) => destination.join(rest),
            Err(_) => path,
        });
        Ok(RootRename { workspace, destination, active_document })
    })
    .await
    .map_err(|e| e.to_string())?
}

// Finder paths enter the filesystem scope only on drop. During hover, accept
// exactly the OS-provided payload for type detection without granting access.
#[derive(Default)]
pub(crate) struct HoveredPaths(std::sync::Mutex<Vec<PathBuf>>);

impl HoveredPaths {
    pub(crate) fn update(&self, event: &tauri::DragDropEvent) {
        match event {
            tauri::DragDropEvent::Enter { paths, .. } => {
                self.0.lock().unwrap().clone_from(paths);
            }
            tauri::DragDropEvent::Drop { .. } | tauri::DragDropEvent::Leave => {
                self.0.lock().unwrap().clear();
            }
            _ => {}
        }
    }
}

#[tauri::command]
pub(crate) async fn dropped_workspace_directories(
    app: AppHandle,
    paths: Vec<String>,
) -> Result<Vec<PathBuf>, String> {
    let hovering = app.state::<HoveredPaths>().0.lock().unwrap()
        .iter().map(PathBuf::as_path).eq(paths.iter().map(Path::new));
    tauri::async_runtime::spawn_blocking(move || {
        let mut directories = Vec::new();
        for path in paths {
            let path = if hovering { PathBuf::from(path) } else { selected_path(&app, path)? };
            if path.is_dir() {
                directories.push(path);
            }
        }
        Ok(directories)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn select_workspace_root(
    app: AppHandle,
    path: String,
) -> Result<WorkspaceRoot, String> {
    let selected = selected_path(&app, path)?;
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let root = selected.canonicalize().map_err(|err| err.to_string())?;
        let mut roots = active_roots(&settings)?;
        add_root(&mut roots, root)?;
        let workspace = workspace_root(&app, &roots)?.ok_or("无法读取工作区")?;
        save_roots(&settings, &roots)?;
        sweep_in_background(roots);
        Ok(workspace)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn restore_workspace_root(
    app: AppHandle,
) -> Result<Option<WorkspaceRoot>, String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let roots = active_roots(&settings)?;
        let workspace = workspace_root(&app, &roots)?;
        sweep_in_background(roots);
        Ok(workspace)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn clear_workspace_root(app: AppHandle) -> Result<(), String> {
    let settings = workspace_preference(&app)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        save_roots(&settings, &[])
    })
    .await
    .map_err(|err| err.to_string())?
}

fn create_entry(
    remembered: Option<&Path>,
    root: &Path,
    folder: &Path,
    name: &str,
    directory: bool,
) -> Result<WorkspaceEntry, String> {
    if remembered != Some(root) {
        return Err("请先打开一个工作区根目录".into());
    }
    let name = name.trim();
    if name.is_empty()
        || name.ends_with('.')
        || name
            .chars()
            .any(|ch| ch.is_control() || "\\/:*?\"<>|".contains(ch))
        || Path::new(name).file_name().and_then(|leaf| leaf.to_str()) != Some(name)
    {
        return Err("请输入有效的名称".into());
    }
    let real_root = root.canonicalize().map_err(|err| err.to_string())?;
    if real_root != root {
        return Err("工作区根目录已变化，请重新打开文件夹".into());
    }
    let parent = workspace_path(root, &real_root, folder)?;
    let name = if directory || name.starts_with('.') || Path::new(name).extension().is_some() {
        name.to_owned()
    } else {
        format!("{name}.md")
    };
    let path = parent.join(&name);
    let result = if directory {
        fs::create_dir(&path)
    } else {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map(drop)
    };
    result.map_err(|err| match err.kind() {
        io::ErrorKind::AlreadyExists => "这里已有同名文件或文件夹".into(),
        _ => format!("新建失败：{err}"),
    })?;
    let markdown = !directory && document_name(&path);
    Ok(WorkspaceEntry {
        path,
        name,
        directory,
        markdown,
        accessible: true,
        gallery: false,
    })
}

#[tauri::command]
pub(crate) async fn create_workspace_entry(
    app: AppHandle,
    root: String,
    folder: String,
    name: String,
    directory: bool,
) -> Result<WorkspaceEntry, String> {
    let settings = workspace_preference(&app)?;
    let root = selected_path(&app, root)?;
    let folder = selected_path(&app, folder)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        create_entry(
            active_roots(&settings)?
                .contains(&root)
                .then_some(root.as_path()),
            &root,
            &folder,
            &name,
            directory,
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn trash_workspace_entry(
    app: AppHandle,
    root: String,
    path: String,
) -> Result<(), String> {
    let settings = workspace_preference(&app)?;
    let root = selected_path(&app, root)?;
    let path = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let real_root = root.canonicalize().map_err(|err| err.to_string())?;
        if real_root != root || !active_roots(&settings)?.contains(&root) {
            return Err("请先打开此工作区".into());
        }
        let entry = workspace_path(&root, &real_root, &path)?;
        if entry == real_root {
            return Err("不能删除工作区根目录".into());
        }
        let kind = entry
            .symlink_metadata()
            .map_err(|err| err.to_string())?
            .file_type();
        if !(kind.is_file() || kind.is_dir()) {
            return Err("此项目不能移到废纸篓".into());
        }
        #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
        return trash::delete(&entry).map_err(|err| format!("移到废纸篓失败：{err}")).map(|()| {
            if let Some(folder) = asset_check::emptied_assets(std::slice::from_ref(&real_root), &entry) {
                let _ = trash::delete(folder);
            }
        });
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        Err("此平台不支持移到废纸篓".into())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn import_workspace_files(
    app: AppHandle,
    root: String,
    folder: String,
    paths: Vec<String>,
) -> Result<WorkspaceImport, String> {
    let settings = workspace_preference(&app)?;
    let root = selected_path(&app, root)?;
    let folder = selected_path(&app, folder)?;
    let sources = paths
        .into_iter()
        .map(|path| selected_path(&app, path))
        .collect::<Vec<_>>();
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let real_root = root.canonicalize().map_err(|err| err.to_string())?;
        if !active_roots(&settings)?.contains(&real_root) {
            return Err("请先打开此工作区".into());
        }
        let folder = workspace_path(&root, &real_root, &folder)?;
        let mut result = WorkspaceImport::default();
        for source in sources {
            match source.and_then(|source| {
                copy_import_entry(&source, &folder)
            }) {
                Ok(path) => result.paths.push(path),
                Err(_) => result.failed += 1,
            }
        }
        Ok(result)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[derive(Default, Serialize)]
pub(crate) struct WorkspaceImport {
    paths: Vec<PathBuf>,
    failed: usize,
}

#[tauri::command]
pub(crate) async fn copy_workspace_file_to_clipboard(
    app: AppHandle,
    root: String,
    sources: Vec<String>,
) -> Result<isize, String> {
    #[cfg(target_os = "macos")]
    {
        let settings = workspace_preference(&app)?;
        let root = selected_path(&app, root)?;
        let sources = sources
            .into_iter()
            .map(|path| selected_path(&app, path))
            .collect::<Result<Vec<_>, _>>()?;
        tokio::task::spawn_blocking(move || {
            let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
            let real_root = root.canonicalize().map_err(|err| err.to_string())?;
            let roots = active_roots(&settings)?;
            if real_root != root || !roots.contains(&root) {
                return Err("请先打开此工作区".into());
            }
            if sources.is_empty() {
                return Err("请选择要复制的文件或文件夹".into());
            }
            let sources = sources
                .into_iter()
                .map(|source| {
                    let owner = roots
                        .iter()
                        .find(|folder| source.starts_with(folder))
                        .ok_or("文件不在工作区内")?;
                    let source = workspace_path(owner, owner, &source)?;
                    if &source == owner
                        || !fs::symlink_metadata(&source)
                            .is_ok_and(|metadata| metadata.is_file() || metadata.is_dir())
                    {
                        return Err("请选择要复制的文件或文件夹".into());
                    }
                    Ok(source)
                })
                .collect::<Result<Vec<_>, String>>()?;
            objc2::rc::autoreleasepool(|_| {
                write_files_to_pasteboard(&objc2_app_kit::NSPasteboard::generalPasteboard(), &sources)
            })
        })
        .await
        .map_err(|err| err.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, root, sources);
        Err("当前平台不支持复制文件到系统剪贴板".into())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn read_clipboard_paths(
    board: &objc2_app_kit::NSPasteboard,
    local_change_count: Option<isize>,
) -> Result<Option<Vec<PathBuf>>, String> {
    use objc2::ClassType;
    use objc2_foundation::{NSArray, NSURL};

    let change_count = board.changeCount();
    if local_change_count == Some(change_count) {
        return Ok(None);
    }
    let classes = NSArray::from_slice(&[NSURL::class()]);
    // NSURL conforms to NSPasteboardReading. The returned objects are checked
    // before the path is used, and non-file and remote URLs are ignored.
    let objects = unsafe { board.readObjectsForClasses_options(&classes, None) };
    let paths = objects
        .into_iter()
        .flat_map(|objects| objects.to_vec())
        .filter_map(|object| {
            let url = object.downcast::<NSURL>().ok()?;
            if !url.isFileURL() || url.host().is_some_and(|host| {
                let host = host.to_string();
                !host.is_empty() && !host.eq_ignore_ascii_case("localhost")
            }) {
                return None;
            }
            let path = PathBuf::from(url.path()?.to_string());
            path.is_absolute().then_some(path)
        })
        .collect();
    if board.changeCount() != change_count {
        return Err("剪贴板内容已变化，请重试".into());
    }
    Ok(Some(paths))
}

fn copy_import_entry(source: &Path, folder: &Path) -> Result<PathBuf, String> {
    let metadata = fs::symlink_metadata(source).map_err(|err| err.to_string())?;
    if metadata.is_dir() {
        let source = source.canonicalize().map_err(|err| err.to_string())?;
        return copy_directory_to_folder(&source, folder);
    }
    copy_into_workspace(source, folder).map_err(|err| err.to_string())
}

#[tauri::command]
pub(crate) async fn paste_workspace_clipboard(
    app: AppHandle,
    root: String,
    folder: String,
    local_change_count: Option<isize>,
) -> Result<Option<WorkspaceImport>, String> {
    #[cfg(target_os = "macos")]
    {
        let settings = workspace_preference(&app)?;
        let root = selected_path(&app, root)?;
        let folder = selected_path(&app, folder)?;
        tokio::task::spawn_blocking(move || {
            let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
            let real_root = root.canonicalize().map_err(|err| err.to_string())?;
            if real_root != root || !active_roots(&settings)?.contains(&root) {
                return Err("请先打开此工作区".into());
            }
            let folder = workspace_path(&root, &real_root, &folder)?;
            if !folder.is_dir() {
                return Err("请选择目标文件夹".into());
            }
            let paths = objc2::rc::autoreleasepool(|_| {
                read_clipboard_paths(
                    &objc2_app_kit::NSPasteboard::generalPasteboard(),
                    local_change_count,
                )
            })?;
            let Some(paths) = paths else {
                return Ok(None);
            };
            let mut result = WorkspaceImport::default();
            for path in paths {
                match copy_import_entry(&path, &folder) {
                    Ok(path) => result.paths.push(path),
                    Err(_) => result.failed += 1,
                }
            }
            Ok(Some(result))
        })
        .await
        .map_err(|err| err.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, root, folder, local_change_count);
        Err("当前平台不支持从系统剪贴板粘贴文件".into())
    }
}

#[tauri::command]
pub(crate) async fn copy_workspace_file(
    app: AppHandle,
    root: String,
    source: String,
    target: String,
) -> Result<PathBuf, String> {
    let settings = workspace_preference(&app)?;
    let root = selected_path(&app, root)?;
    let source = selected_path(&app, source)?;
    let target = selected_path(&app, target)?;
    tokio::task::spawn_blocking(move || {
        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        let real_root = root.canonicalize().map_err(|err| err.to_string())?;
        if real_root != root || !active_roots(&settings)?.contains(&root) {
            return Err("请先打开此工作区".into());
        }
        let source = workspace_path(&root, &real_root, &source)?;
        let target = workspace_path(&root, &real_root, &target)?;
        copy_entry(&source, &target)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn copy_entry(source: &Path, target: &Path) -> Result<PathBuf, String> {
    let source_type = fs::symlink_metadata(source)
        .map_err(|err| err.to_string())?
        .file_type();
    if !target.is_dir() || !(source_type.is_file() || source_type.is_dir()) {
        return Err("请选择要复制的文件或文件夹，以及目标文件夹".into());
    }
    if source_type.is_dir() {
        return copy_directory_to_folder(source, target);
    }
    let from = source.parent().ok_or("找不到上级目录")?;
    let mut rewritten = None;
    if from != target && vault::note(source) {
        match vault::read_text(source) {
            Ok(text) => {
                rewritten = rewrite(&text, &links(&text), |href| {
                    rebased_link(href, from, target, |_| None)
                })?;
            }
            Err(err) if err.kind() == io::ErrorKind::InvalidData => {}
            Err(err) => return Err(format!("无法读取 Markdown：{err}")),
        }
    }
    copy_file_to_folder(source, target, rewritten.as_deref()).map_err(|err| format!("复制失败：{err}"))
}

fn copy_directory_to_folder(source: &Path, target: &Path) -> Result<PathBuf, String> {
    if target.starts_with(source) {
        return Err("不能将文件夹粘贴到自身或其子目录".into());
    }
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("无效文件夹名")?;
    let staging = tempfile::Builder::new()
        .prefix(".onebox-copy-")
        .tempdir_in(target)
        .map_err(|err| format!("复制失败：{err}"))?;
    let staged = staging.path().join("folder");
    snapshot_tree(source, Some(&staged))?;
    let mut destination = target.join(name);
    let mut suffix = 2;
    loop {
        match rename_exclusive(&staged, &destination) {
            Ok(()) => return Ok(destination),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                destination = target.join(format!("{name} ({suffix})"));
                suffix += 1;
            }
            Err(error) => return Err(format!("复制失败：{error}")),
        }
    }
}

fn copy_into_workspace(source: &Path, folder: &Path) -> io::Result<PathBuf> {
    copy_file_to_folder(source, folder, None)
}

fn copy_file_to_folder(source: &Path, folder: &Path, content: Option<&str>) -> io::Result<PathBuf> {
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "无效文件名"))?;
    let metadata = fs::symlink_metadata(source)?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "请选择普通文件",
        ));
    }
    let mut staged = tempfile::NamedTempFile::new_in(folder)?;
    if let Some(content) = content {
        staged.write_all(&vault::encode(source, content)?)?;
    } else {
        io::copy(&mut File::open(source)?, &mut staged)?;
    }
    staged.as_file().set_permissions(metadata.permissions())?;
    staged.as_file().sync_all()?;
    let (stem, extension) = vault::split_name(source);
    let mut destination = folder.join(name);
    let mut suffix = 2;
    loop {
        match staged.persist_noclobber(&destination) {
            Ok(_) => return Ok(destination),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                staged = error.file;
                destination = folder.join(format!("{stem} ({suffix}){extension}"));
                suffix += 1;
            }
            Err(error) => return Err(error.error),
        }
    }
}

fn preview_file(root: Option<&Path>, entry: &Path) -> Result<PathBuf, String> {
    let path = match root {
        Some(root) => workspace_path(
            root,
            &root.canonicalize().map_err(|err| err.to_string())?,
            entry,
        )?,
        None => entry.canonicalize().map_err(|err| err.to_string())?,
    };
    if !path.is_file() {
        return Err("请选择普通文件".into());
    }
    Ok(path)
}

fn internal_preview_file(root: Option<&Path>, entry: &Path) -> Result<PathBuf, String> {
    let path = preview_file(root, entry)?;
    let unsupported = [entry, path.as_path()].iter().any(|candidate| {
        candidate
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                ["wps", "et", "dps", "wpt", "ett", "dpt"]
                    .iter()
                    .any(|format| extension.eq_ignore_ascii_case(format))
            })
    });
    if unsupported {
        return Err("无法预览此文件。可以使用「打开方式」。".into());
    }
    Ok(path)
}

pub(crate) fn prepare_preview_asset(
    app: &AppHandle,
    root: Option<&Path>,
    entry: &Path,
) -> Result<PathBuf, String> {
    let path = internal_preview_file(root, entry)?;
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|err| err.to_string())?;
    Ok(path)
}

#[tauri::command]
pub(crate) async fn reveal_workspace_location(
    app: AppHandle,
    root: Option<String>,
    path: String,
) -> Result<(), String> {
    let root = root.map(|root| selected_path(&app, root)).transpose()?;
    let entry = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || {
        if let Some(root) = root {
            workspace_path(&root, &root.canonicalize().map_err(|err| err.to_string())?, &entry)?;
        } else {
            entry.symlink_metadata().map_err(|err| err.to_string())?;
        }
        #[cfg(target_os = "macos")]
        return std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&entry)
            .status()
            .map_err(|err| err.to_string())?
            .success()
            .then_some(())
            .ok_or_else(|| "无法在访达中显示此项目".into());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut selection = std::ffi::OsString::from("/select,\"");
            selection.push(&entry);
            selection.push("\"");
            return std::process::Command::new("explorer.exe")
                .raw_arg(selection)
                .spawn()
                .map(drop)
                .map_err(|err| err.to_string());
        }

        #[cfg(not(any(target_os = "macos", windows)))]
        {
            let folder = if entry.is_dir() {
                entry.as_path()
            } else {
                entry.parent().ok_or("无法确定所在文件夹")?
            };
            open::that(folder).map_err(|err| err.to_string())
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn open_workspace_attachment(
    app: AppHandle,
    root: Option<String>,
    path: String,
    application: Option<String>,
) -> Result<(), String> {
    let root = root.map(|root| selected_path(&app, root)).transpose()?;
    let entry = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || {
        let path = preview_file(root.as_deref(), &entry)?;
        #[cfg(target_os = "macos")]
        if let Some(application) = application.as_deref() {
            if !objc2::rc::autoreleasepool(|_| {
                file_applications(&path)
                    .iter()
                    .any(|item| item.path == application)
            }) {
                return Err("该应用不在此文件的可用列表中".into());
            }
            return std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg(application)
                .arg(&path)
                .status()
                .map_err(|err| err.to_string())?
                .success()
                .then_some(())
                .ok_or_else(|| "无法用所选应用打开".into());
        }
        #[cfg(not(target_os = "macos"))]
        let _ = application;
        open::that(path).map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[derive(Serialize)]
pub(crate) struct FileApplication {
    path: String,
    name: String,
    default: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileApplications {
    items: Vec<FileApplication>,
    default_icon: Option<String>,
}

#[cfg(target_os = "macos")]
fn file_applications(path: &Path) -> Vec<FileApplication> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSFileManager, NSString, NSURL};

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let workspace = NSWorkspace::sharedWorkspace();
    let default_url = workspace.URLForApplicationToOpenURL(&url);
    let available = workspace.URLsForApplicationsToOpenURL(&url);
    let candidates = default_url
        .iter()
        .cloned()
        .chain(available.to_vec())
        .filter_map(|app| {
            let path = app.path()?.to_string();
            let display = NSFileManager::defaultManager()
                .displayNameAtPath(&NSString::from_str(&path))
                .to_string();
            let name = display.strip_suffix(".app").unwrap_or(&display).to_owned();
            let bundle = NSBundle::bundleWithURL(&app);
            let identity = bundle
                .as_ref()
                .and_then(|bundle| bundle.bundleIdentifier())
                .map(|id| id.to_string().to_lowercase());
            Some((
                identity,
                FileApplication {
                    path,
                    name,
                    default: default_url.as_deref() == Some(&*app),
                },
            ))
        })
        .collect();
    unique_file_applications(candidates)
}

#[cfg(target_os = "macos")]
fn unique_file_applications(
    mut candidates: Vec<(Option<String>, FileApplication)>,
) -> Vec<FileApplication> {
    // Prefer the default, then installed app bundles over nested helpers and temporary copies.
    candidates.sort_by_cached_key(|(_, app)| {
        let bundle_path = Path::new(&app.path);
        let installed = bundle_path
            .parent()
            .is_some_and(|parent| parent.ends_with("Applications"))
            && !app.path.contains(".app/")
            && !app.path.starts_with("/private/var/");
        (
            !app.default,
            !installed,
            app.name.to_lowercase(),
            app.path.clone(),
        )
    });
    let mut ids = BTreeSet::new();
    let mut names = BTreeSet::new();
    let mut applications = Vec::new();
    for (identity, app) in candidates {
        let name = app.name.trim().to_lowercase();
        if names.contains(&name) || identity.as_ref().is_some_and(|id| ids.contains(id)) {
            continue;
        }
        names.insert(name);
        ids.extend(identity);
        applications.push(app);
    }
    applications.sort_by_cached_key(|app| (!app.default, app.name.to_lowercase()));
    applications
}

#[cfg(target_os = "macos")]
fn file_application_icon(path: &str) -> Option<Vec<u8>> {
    use objc2::AnyThread;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation, NSDeviceRGBColorSpace,
        NSGraphicsContext, NSWorkspace,
    };
    use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString};

    const SIZE: isize = 36;
    let icon = NSWorkspace::sharedWorkspace().iconForFile(&NSString::from_str(path));
    // A null planes pointer asks AppKit to allocate the RGBA backing buffer.
    let bitmap = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(), std::ptr::null_mut(), SIZE, SIZE, 8, 4, true, false,
            NSDeviceRGBColorSpace, 0, 0,
        )
    }?;
    let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&bitmap)?;
    let previous_context = NSGraphicsContext::currentContext();
    NSGraphicsContext::setCurrentContext(Some(&context));
    icon.drawInRect_fromRect_operation_fraction(
        NSRect::new(NSPoint::ZERO, NSSize::new(SIZE as f64, SIZE as f64)),
        NSRect::ZERO,
        NSCompositingOperation::Copy,
        1.0,
    );
    NSGraphicsContext::setCurrentContext(previous_context.as_deref());

    // PNG encoding accepts an empty properties dictionary.
    let png = unsafe {
        bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
    }?;
    Some(png.to_vec())
}

#[cfg(target_os = "macos")]
fn cached_file_application_icon(path: &str) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::sync::Mutex;

    static CACHE: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());
    if let Some(icon) = CACHE.lock().ok()?.get(path).cloned() {
        return Some(icon);
    }
    // Drawing can be slow on a cold lookup. Keep the cache available to other requests.
    let png = file_application_icon(path)?;
    let icon = format!("data:image/png;base64,{}", STANDARD.encode(png));
    CACHE.lock().ok()?.insert(path.into(), icon.clone());
    Some(icon)
}

#[tauri::command]
pub(crate) async fn workspace_file_applications(
    app: AppHandle,
    root: Option<String>,
    path: String,
    on_list: tauri::ipc::Channel<FileApplications>,
) -> Result<BTreeMap<String, String>, String> {
    let root = root.map(|root| selected_path(&app, root)).transpose()?;
    let entry = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || {
        let path = preview_file(root.as_deref(), &entry)?;
        #[cfg(target_os = "macos")]
        return objc2::rc::autoreleasepool(|_| {
            let items = file_applications(&path);
            let default_icon = items
                .iter()
                .find(|app| app.default)
                .and_then(|app| cached_file_application_icon(&app.path));
            let alternatives: Vec<_> = items
                .iter()
                .filter(|app| !app.default)
                .map(|app| app.path.clone())
                .collect();
            on_list
                .send(FileApplications {
                    items,
                    default_icon,
                })
                .map_err(|err| err.to_string())?;
            Ok(alternatives
                .into_iter()
                .filter_map(|path| cached_file_application_icon(&path).map(|icon| (path, icon)))
                .collect())
        });
        #[cfg(not(target_os = "macos"))]
        {
            let _ = path;
            on_list
                .send(FileApplications {
                    items: Vec::new(),
                    default_icon: None,
                })
                .map_err(|err| err.to_string())?;
            Ok(BTreeMap::new())
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn workspace_preview(
    app: AppHandle,
    root: Option<String>,
    path: String,
) -> Result<PathBuf, String> {
    let settings = workspace_preference(&app)?;
    let root = root.map(|root| selected_path(&app, root)).transpose()?;
    let entry = selected_path(&app, path)?;
    tokio::task::spawn_blocking(move || {
        if let Some(root) = &root {
            let real_root = root.canonicalize().map_err(|err| err.to_string())?;
            if !active_roots(&settings)?.contains(&real_root) {
                return Err("请先打开此工作区".into());
            }
        }
        prepare_preview_asset(&app, root.as_deref(), &entry)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn workspace_entries(
    app: AppHandle,
    root: String,
    folder: String,
) -> Result<Vec<WorkspaceEntry>, String> {
    let root = PathBuf::from(root);
    let folder = PathBuf::from(folder);
    tokio::task::spawn_blocking(move || {
        let real_root = root.canonicalize().map_err(|err| err.to_string())?;
        if root != real_root {
            return Err("工作区根目录已变化，请重新添加文件夹".into());
        }
        if !app.fs_scope().is_allowed(&root) {
            // A referenced volume may have been offline when the workspace was restored.
            if !active_roots(&workspace_preference(&app)?)?.contains(&root) {
                return Err("请先打开此工作区".into());
            }
            app.fs_scope()
                .allow_directory(&root, true)
                .map_err(|err| err.to_string())?;
        }
        if !app.fs_scope().is_allowed(&folder) {
            return Err("无法访问此文件夹".into());
        }
        workspace_path(&root, &real_root, &folder)?;
        list_entries(&folder).map_err(|err| format!("读取目录失败：{err}"))
    })
    .await
    .map_err(|err| err.to_string())?
}

struct Edit {
    before_path: PathBuf,
    after_path: PathBuf,
    before: String,
    after: String,
}

fn verify_edits(edits: &[Edit]) -> Result<(), String> {
    for edit in edits {
        let path = &edit.before_path;
        if vault::read_text(path).map_err(|err| err.to_string())? != edit.before {
            return Err(format!("文档已被其他程序修改：{}", path.display()));
        }
        OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(|err| format!("无法写入 {}：{err}", path.display()))?;
    }
    Ok(())
}

fn replace_text(path: &Path, expected: &str, next: &str) -> Result<(), String> {
    if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
        || vault::read_text(path).map_err(|err| err.to_string())? != expected
    {
        return Err(format!("文档已变化：{}", path.display()));
    }
    vault::write_text(path, next).map_err(|err| format!("无法保存 {}：{err}", path.display()))
}

fn report_rollback(error: String, rollback: Result<(), String>) -> String {
    match rollback {
        Ok(()) => error,
        Err(err) => format!("{error}。恢复时遇到问题：{err}"),
    }
}

fn undo_edits(edits: &[Edit]) -> Result<(), String> {
    let mut first_error = None;
    for edit in edits.iter().rev() {
        if let Err(err) = replace_text(&edit.after_path, &edit.after, &edit.before) {
            first_error.get_or_insert(err);
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn apply_edits(edits: &[Edit]) -> Result<(), String> {
    for (index, edit) in edits.iter().enumerate() {
        if let Err(err) = replace_text(&edit.after_path, &edit.before, &edit.after) {
            return Err(report_rollback(err, undo_edits(&edits[..index])));
        }
    }
    Ok(())
}

fn moved_path(path: &Path, moves: &BTreeMap<PathBuf, PathBuf>) -> Option<PathBuf> {
    path.ancestors().find_map(|source| {
        let destination = moves.get(source)?;
        Some(if path == source {
            destination.clone()
        } else {
            destination.join(path.strip_prefix(source).unwrap())
        })
    })
}

fn related_edits(
    root: &Path,
    other_roots: &[PathBuf],
    moves: &BTreeMap<PathBuf, PathBuf>,
    attachments: &mut companions::Attachments,
) -> Result<Vec<Edit>, String> {
    let mut folders = vec![(root.to_owned(), true)];
    if !attachments.is_empty() {
        for other in other_roots.iter().filter(|other| *other != root) {
            if !other.canonicalize().is_ok_and(|actual| actual == *other) {
                attachments.keep_originals();
                break;
            }
            folders.push((other.clone(), false));
        }
    }
    let mut edits = Vec::new();
    while let Some((folder, local)) = folders.pop() {
        let entries = match list_entries(&folder) {
            Ok(entries) => entries,
            Err(_) if !local => {
                attachments.keep_originals();
                continue;
            }
            Err(err) => return Err(format!("无法扫描 {}：{err}", folder.display())),
        };
        for entry in entries {
            let before_path = entry.path;
            if entry.directory {
                folders.push((before_path, local));
                continue;
            }
            if !entry.markdown {
                continue;
            }
            let after_path = moved_path(&before_path, moves).unwrap_or_else(|| before_path.clone());
            let travelling = before_path != after_path;
            let before = match vault::read_text(&before_path) {
                Ok(text) => text,
                Err(err)
                    if !local
                        || vault::needs_password(&err)
                        || err.kind() == io::ErrorKind::InvalidData =>
                {
                    // An unreadable note may still need every original.
                    attachments.keep_originals();
                    continue;
                }
                Err(err) => return Err(format!("无法读取 {}：{err}", before_path.display())),
            };
            let references = if before.contains('[') {
                links(&before)
            } else {
                Vec::new()
            };
            if !travelling {
                attachments.observe(&folder, &before, &references);
            }
            if !local || references.is_empty() {
                continue;
            }
            let after = rewrite(&before, &references, |href| {
                rebased_link(href, &folder, after_path.parent().unwrap(), |path| {
                    // Stationary notes keep their attachment URLs. Backlinks to
                    // explicitly moved documents and folders still follow them.
                    if !travelling && attachments.contains(path) {
                        return None;
                    }
                    moved_path(path, moves)
                })
            })?;
            if let Some(after) = after {
                edits.push(Edit {
                    before_path,
                    after_path,
                    before,
                    after,
                });
            }
        }
    }
    verify_edits(&edits)?;
    Ok(edits)
}

fn ensure_absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "目标已存在同名文件或文件夹",
        )),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn case_only_rename(from: &Path, to: &Path) -> io::Result<bool> {
    let (Some(parent), Some(from_name), Some(to_name)) =
        (from.parent(), from.file_name(), to.file_name())
    else {
        return Ok(false);
    };
    if to.parent() != Some(parent)
        || from_name == to_name
        || from_name.to_string_lossy().to_lowercase() != to_name.to_string_lossy().to_lowercase()
        || !fs::symlink_metadata(to).is_ok_and(|meta| !meta.file_type().is_symlink())
    {
        return Ok(false);
    }
    let mut actual_source = false;
    for entry in fs::read_dir(parent)? {
        let name = entry?.file_name();
        if name == to_name {
            return Ok(false);
        }
        actual_source |= name == from_name;
    }
    Ok(actual_source)
}

fn rename_noclobber(from: &Path, to: &Path) -> io::Result<()> {
    match rename_exclusive(from, to) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && case_only_rename(from, to)? => {}
        Err(error) => return Err(error),
    }
    // A case-insensitive volume sees both names as the same entry. Stage the
    // move so a newly created destination can still never be overwritten.
    let staging = tempfile::tempdir_in(from.parent().unwrap())?;
    let staged = staging.path().join("entry");
    rename_exclusive(from, &staged)?;
    if let Err(error) = rename_exclusive(&staged, to) {
        if let Err(rollback) = rename_exclusive(&staged, from) {
            let retained = staging.keep();
            return Err(io::Error::other(format!(
                "{error}；无法恢复原文件名：{rollback}。文件保存在 {}",
                retained.join("entry").display()
            )));
        }
        return Err(error);
    }
    Ok(())
}

fn rename_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(Into::into)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        ensure_absent(to)?;
        fs::rename(from, to)
    }
}

#[derive(PartialEq, Eq)]
enum TreeEntry {
    Directory,
    File(String),
    Link(PathBuf),
}

fn copy_link(target: &Path, link: &Path, _kind: fs::FileType) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if _kind.is_symlink_dir() {
            std::os::windows::fs::symlink_dir(target, link)
        } else {
            std::os::windows::fs::symlink_file(target, link)
        }
    }
}

fn snapshot_tree(
    root: &Path,
    copy_to: Option<&Path>,
) -> Result<BTreeMap<PathBuf, TreeEntry>, String> {
    let mut entries = BTreeMap::new();
    let mut pending = vec![PathBuf::new()];
    let mut copied_folders = Vec::new();
    while let Some(relative) = pending.pop() {
        let resolve = |base: &Path| {
            if relative.as_os_str().is_empty() {
                base.to_owned()
            } else {
                base.join(&relative)
            }
        };
        let from = resolve(root);
        let metadata = fs::symlink_metadata(&from).map_err(|err| err.to_string())?;
        let kind = metadata.file_type();
        let to = copy_to.map(resolve);
        let entry = if kind.is_dir() {
            if let Some(to) = to {
                fs::create_dir(&to).map_err(|err| err.to_string())?;
                copied_folders.push((to, metadata.permissions()));
            }
            for entry in fs::read_dir(&from).map_err(|err| err.to_string())? {
                pending.push(relative.join(entry.map_err(|err| err.to_string())?.file_name()));
            }
            TreeEntry::Directory
        } else if kind.is_symlink() {
            let target = fs::read_link(&from).map_err(|err| err.to_string())?;
            if let Some(to) = to {
                copy_link(&target, &to, kind).map_err(|err| err.to_string())?;
            }
            TreeEntry::Link(target)
        } else if kind.is_file() {
            let file = File::open(&from).map_err(|err| err.to_string())?;
            let hash = if let Some(to) = to {
                let copy = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&to)
                    .map_err(|err| err.to_string())?;
                let hash = copy_with_hash(file, &copy)?;
                copy.set_permissions(metadata.permissions())
                    .map_err(|err| err.to_string())?;
                copy.sync_all().map_err(|err| err.to_string())?;
                hash
            } else {
                copy_with_hash(file, io::sink())?
            };
            TreeEntry::File(hash)
        } else {
            return Err(format!("不支持复制此文件类型：{}", from.display()));
        };
        entries.insert(relative, entry);
    }
    for (dir, permissions) in copied_folders.into_iter().rev() {
        fs::set_permissions(dir, permissions).map_err(|err| err.to_string())?;
    }
    Ok(entries)
}

fn cross_volume_move(source: &Path, destination: &Path, edits: &[Edit]) -> Result<(), String> {
    let staging = tempfile::Builder::new()
        .prefix(".onebox-move-")
        .tempdir_in(destination.parent().unwrap())
        .map_err(|err| err.to_string())?;
    let retirement = tempfile::Builder::new()
        .prefix(".onebox-move-")
        .tempdir_in(source.parent().unwrap())
        .map_err(|err| err.to_string())?;
    let staged = staging.path().join("folder");
    let snapshot = snapshot_tree(source, Some(&staged))?;
    if snapshot_tree(source, None)? != snapshot {
        return Err("源文件夹在复制时发生变化，请重试".into());
    }
    verify_edits(edits)?;
    rename_noclobber(&staged, destination).map_err(|err| err.to_string())?;
    let result = apply_edits(edits).and_then(|()| {
        let retire = (|| {
            if snapshot_tree(source, None)? != snapshot {
                return Err("源文件夹在提交前发生变化，请重试".into());
            }
            rename_noclobber(source, &retirement.path().join("original"))
                .map_err(|err| err.to_string())
        })();
        retire.map_err(|err| report_rollback(err, undo_edits(edits)))
    });
    result.map_err(|err| {
        report_rollback(
            err,
            rename_noclobber(destination, &staged).map_err(|err| err.to_string()),
        )
    })
}

fn move_directory(source: &Path, destination: &Path, edits: &[Edit]) -> Result<(), String> {
    match rename_noclobber(source, destination) {
        Ok(()) => apply_edits(edits).map_err(|err| {
            report_rollback(
                err,
                rename_noclobber(destination, source).map_err(|err| err.to_string()),
            )
        }),
        Err(err) if err.kind() == io::ErrorKind::CrossesDevices => {
            cross_volume_move(source, destination, edits)
        }
        Err(err) => Err(format!("无法移动文件夹：{err}")),
    }
}

fn prepare_parent(root: &Path, parent: &Path, created: &mut Vec<PathBuf>) -> Result<(), String> {
    match fs::symlink_metadata(parent) {
        Ok(meta) if meta.is_dir() => workspace_path(root, root, parent).map(drop),
        Ok(_) => Err(format!("目标路径不是普通文件夹：{}", parent.display())),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            prepare_parent(root, parent.parent().ok_or("无效的目标路径")?, created)?;
            fs::create_dir(parent).map_err(|err| err.to_string())?;
            created.push(parent.to_owned());
            Ok(())
        }
        Err(err) => Err(err.to_string()),
    }
}

fn move_paths(
    root: &Path,
    moves: &BTreeMap<PathBuf, PathBuf>,
    copies: &BTreeSet<PathBuf>,
    edits: &[Edit],
) -> Result<(), String> {
    let mut completed = Vec::new();
    let mut copied = Vec::new();
    let mut created = Vec::new();
    let result = (|| {
        // Finish potentially slow shared video copies before relocating notes.
        for source in copies {
            let destination = &moves[source];
            workspace_path(root, root, source)?;
            prepare_parent(root, destination.parent().unwrap(), &mut created)?;
            let stamp =
                companions::copy_file(source, destination).map_err(|err| err.to_string())?;
            copied.push((destination, stamp));
        }
        for (source, destination) in moves {
            if copies.contains(source) {
                continue;
            }
            workspace_path(root, root, source)?;
            prepare_parent(root, destination.parent().unwrap(), &mut created)?;
            move_directory(source, destination, &[])?;
            completed.push((source, destination));
        }
        apply_edits(edits)
    })();
    result.map_err(|mut err| {
        for (source, destination) in completed.into_iter().rev() {
            err = report_rollback(err, move_directory(destination, source, &[]));
        }
        for (path, stamp) in copied.into_iter().rev() {
            if path
                .symlink_metadata()
                .and_then(|meta| asset_check::stamp(&meta))
                .is_ok_and(|now| now == stamp)
            {
                err = report_rollback(err, fs::remove_file(path).map_err(|e| e.to_string()));
            }
        }
        for parent in created.into_iter().rev() {
            err = report_rollback(err, fs::remove_dir(parent).map_err(|err| err.to_string()));
        }
        err
    })
}

#[derive(Clone, Copy)]
enum DestinationName<'a> {
    Original,
    Markdown(&'a str),
    Rename(&'a str),
}

fn rename_leaf(source: &Path, stem: &str, directory: bool) -> Result<PathBuf, String> {
    if stem.is_empty()
        || stem == "."
        || stem == ".."
        || stem.ends_with([' ', '.'])
        || stem.contains(['/', '\\', '\0'])
        || stem.chars().any(char::is_control)
    {
        return Err("请输入有效的文件名".into());
    }
    let mut leaf = std::ffi::OsString::from(stem);
    if !directory {
        let (_, extension) = vault::split_name(source);
        if !extension.is_empty() {
            leaf.push(extension);
        } else if Path::new(stem).extension().is_some() {
            return Err("文件扩展名不能修改".into());
        }
    }
    let path = PathBuf::from(leaf);
    if path.file_name() != Some(path.as_os_str()) {
        return Err("请输入有效的文件名".into());
    }
    Ok(path)
}

#[cfg(test)]
fn move_entry(
    root: &Path,
    real_root: &Path,
    source: &Path,
    target: &Path,
    name: Option<&str>,
    active_document: Option<&Path>,
) -> Result<WorkspaceMove, String> {
    relocate_entry(
        root,
        real_root,
        source,
        target,
        name.map_or(DestinationName::Original, DestinationName::Markdown),
        active_document,
    )
}

fn relocate_entry(
    root: &Path,
    real_root: &Path,
    source: &Path,
    target: &Path,
    name: DestinationName<'_>,
    active_document: Option<&Path>,
) -> Result<WorkspaceMove, String> {
    relocate_entries(
        root,
        real_root,
        &[source.to_owned()],
        target,
        name,
        active_document,
        &[],
    )
}

fn relocate_entries(
    root: &Path,
    real_root: &Path,
    sources: &[PathBuf],
    target: &Path,
    name: DestinationName<'_>,
    active_document: Option<&Path>,
    other_roots: &[PathBuf],
) -> Result<WorkspaceMove, String> {
    let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
    let target = workspace_path(root, real_root, target)?;
    if !target.is_dir() || sources.is_empty() {
        return Err("请选择工作区内的目标文件夹".into());
    }
    let display = |path: &Path| root.join(path.strip_prefix(real_root).unwrap());
    let mut moves = BTreeMap::new();
    let mut destinations = Vec::new();
    let mut reserved = BTreeSet::new();
    for path in sources {
        let source = workspace_path(root, real_root, path)?;
        let kind = source
            .symlink_metadata()
            .map_err(|err| err.to_string())?
            .file_type();
        if source == real_root || !(kind.is_file() || (kind.is_dir() && sources.len() == 1)) {
            return Err("只能移动文件夹或普通文件".into());
        }
        if target.starts_with(&source) {
            return Err("不能将文件夹移动到自身或其子目录".into());
        }
        let destination = match name {
            DestinationName::Original => target.join(source.file_name().unwrap()),
            DestinationName::Markdown(name) => {
                let leaf = Path::new(name);
                if kind.is_dir()
                    || leaf.file_name() != Some(leaf.as_os_str())
                    || !document_name(leaf)
                {
                    return Err("请选择有效的 Markdown 文件名".into());
                }
                target.join(leaf)
            }
            DestinationName::Rename(stem) => {
                target.join(rename_leaf(&source, stem, kind.is_dir())?)
            }
        };
        if !reserved.insert(destination.clone()) {
            return Err("目标已存在同名文件或文件夹".into());
        }
        destinations.push(display(&destination));
        if source != destination {
            if !case_only_rename(&source, &destination).map_err(|err| err.to_string())? {
                ensure_absent(&destination).map_err(|err| err.to_string())?;
            }
            moves.insert(source, destination);
        }
    }
    let destination = destinations[0].clone();
    if moves.is_empty() {
        return Ok(WorkspaceMove {
            destination,
            destinations,
            active_document: None,
            active_document_changed: false,
        });
    }
    let active = active_document.and_then(|path| path.canonicalize().ok());
    let mut attachments = companions::Attachments::default();
    let mut originals = Vec::new();
    // Reserve every explicit destination before allocating names for attachments.
    for (source, destination) in moves.clone() {
        if !source.is_file() {
            continue;
        }
        if vault::note(&source) && source.parent() != destination.parent() {
            let text = vault::read_text(&source).map_err(|err| {
                if vault::needs_password(&err) {
                    "请先解锁这篇加密笔记，再移动它".into()
                } else {
                    format!("无法读取 Markdown：{err}")
                }
            })?;
            attachments.plan(real_root, &source, &destination, &text, &mut moves)?;
            originals.push((source, text));
        } else {
            companions::include_captions(&source, &destination, &mut moves)?;
        }
    }
    let edits = related_edits(real_root, other_roots, &moves, &mut attachments)?;
    let copies = attachments.prepare_files(&mut moves)?;
    for (source, text) in originals {
        if vault::read_text(&source).map_err(|err| err.to_string())? != text {
            return Err("源文档已被其他程序修改，请重试".into());
        }
    }
    let active_document_changed = active
        .as_ref()
        .is_some_and(|path| edits.iter().any(|edit| &edit.before_path == path));
    let active_document = active
        .as_deref()
        .and_then(|path| {
            moved_path(path, &moves).or_else(|| {
                edits
                    .iter()
                    .find(|edit| edit.before_path == path)
                    .map(|edit| edit.after_path.clone())
            })
        })
        .as_deref()
        .map(display);

    move_paths(real_root, &moves, &copies, &edits)?;
    Ok(WorkspaceMove {
        destination,
        destinations,
        active_document,
        active_document_changed,
    })
}

#[tauri::command]
pub(crate) async fn move_workspace_entry(
    app: AppHandle,
    root: String,
    sources: Vec<String>,
    target: String,
    name: Option<String>,
    active_document: Option<String>,
) -> Result<WorkspaceMove, String> {
    let root = selected_path(&app, root)?;
    let sources = sources
        .into_iter()
        .map(|source| selected_path(&app, source))
        .collect::<Result<Vec<_>, _>>()?;
    let target = selected_path(&app, target)?;
    let active = active_document.and_then(|path| selected_path(&app, path).ok());
    tokio::task::spawn_blocking(move || {
        let real_root = root.canonicalize().map_err(|err| err.to_string())?;
        let others = roots(&app)?
            .into_iter()
            .filter(|path| path != &root)
            .collect::<Vec<_>>();
        relocate_entries(
            &root,
            &real_root,
            &sources,
            &target,
            name.as_deref()
                .map_or(DestinationName::Original, DestinationName::Markdown),
            active.as_deref(),
            &others,
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn rename_workspace_entry(
    app: AppHandle,
    root: Option<String>,
    source: String,
    stem: String,
    active_document: Option<String>,
) -> Result<WorkspaceMove, String> {
    let root = root.map(|path| selected_path(&app, path)).transpose()?;
    let source = selected_path(&app, source)?;
    let active = active_document.and_then(|path| selected_path(&app, path).ok());
    tokio::task::spawn_blocking(move || {
        let parent = source.parent().ok_or("找不到上级目录")?;
        if let Some(root) = root {
            let real_root = root.canonicalize().map_err(|err| err.to_string())?;
            return relocate_entry(
                &root, &real_root, &source, parent, DestinationName::Rename(&stem), active.as_deref(),
            );
        }

        let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
        if !fs::symlink_metadata(&source).is_ok_and(|meta| meta.is_file()) {
            return Err("只能重命名普通文件".into());
        }
        let destination = parent.join(rename_leaf(&source, &stem, false)?);
        if source != destination {
            if !case_only_rename(&source, &destination).map_err(|err| err.to_string())? {
                ensure_absent(&destination).map_err(|err| err.to_string())?;
            }
            rename_noclobber(&source, &destination).map_err(|err| err.to_string())?;
            if let Err(error) = app.fs_scope().allow_file(&destination) {
                return Err(report_rollback(error.to_string(), rename_noclobber(&destination, &source).map_err(|err| err.to_string())));
            }
        }
        let active_document = (active.as_ref() == Some(&source)).then(|| destination.clone());
        Ok(WorkspaceMove { destinations: vec![destination.clone()], destination, active_document, active_document_changed: false })
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweeps_system_leftovers_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let make = |path: &str| {
            let path = tmp.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "x").unwrap();
            path
        };
        let gone = [make(".DS_Store"), make("a/b/.DS_Store"), make("a/Thumbs.db")];
        let kept = [make("a/note.md"), make("a/.hidden"), make(".git/.DS_Store"), make("a/my.DS_Store")];
        #[cfg(unix)]
        std::os::unix::fs::symlink(tmp.path().join(".git"), tmp.path().join("a/link")).unwrap();
        fs::create_dir(tmp.path().join("empty")).unwrap();
        sweep(tmp.path());
        assert!(gone.iter().all(|path| !path.exists()));
        assert!(kept.iter().all(|path| path.exists()));
        assert!(tmp.path().join("empty").exists());
    }

    #[test]
    fn renames_a_root_folder_in_place_among_the_roots() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (first, vault, other) = (base.join("Notes"), base.join("Vault"), base.join("Taken"));
        for folder in [&first, &vault, &other] { fs::create_dir(folder).unwrap() }
        fs::write(vault.join("a.md"), "# A").unwrap();
        let mut roots = vec![first.clone(), vault.clone()];

        assert_eq!(rename_root(&mut roots, &vault, "Taken").unwrap_err(), "同一位置已有同名文件夹");
        assert!(rename_root(&mut roots, &vault, "a/b").is_err());
        assert!(rename_root(&mut roots, &base.join("Elsewhere"), "X").is_err());
        assert_eq!(roots, vec![first.clone(), vault.clone()]);

        let renamed = rename_root(&mut roots, &vault, "笔记库").unwrap();
        assert_eq!(renamed, base.join("笔记库"));
        assert_eq!(roots, vec![first, renamed.clone()]);
        assert!(!vault.exists());
        assert_eq!(fs::read_to_string(renamed.join("a.md")).unwrap(), "# A");
    }


    #[test]
    fn encrypted_notes_are_renamed_moved_and_copied_with_their_links() {
        let _one = vault::tests::unlocked();
        let dir = tempfile::tempdir().unwrap();
        let root = &dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("a/assets")).unwrap();
        fs::create_dir(root.join("b")).unwrap();
        vault::write_text(&root.join("a/账号.md.age"), "![p](assets/p.png) [公开](公开.md)").unwrap();
        fs::write(root.join("a/assets/p.png.age"), vault::encode(Path::new("p.age"), "picture").unwrap()).unwrap();
        fs::write(root.join("a/公开.md"), "公开").unwrap();
        let entries = list_entries(&root.join("a")).unwrap();
        assert!(entries.iter().any(|entry| entry.name == "账号.md.age" && entry.markdown));
        let name = |source: &str, stem: &str| relocate_entry(root, root, &root.join(source), root.join(source).parent().unwrap(), DestinationName::Rename(stem), None);
        let copy = copy_entry(&root.join("a/账号.md.age"), &root.join("b")).unwrap();
        assert_eq!(vault::read_text(&copy).unwrap(), "![p](../a/assets/p.png) [公开](../a/%E5%85%AC%E5%BC%80.md)");
        assert_eq!(copy_entry(&root.join("a/账号.md.age"), &root.join("a")).unwrap(), root.join("a/账号 (2).md.age"));
        // A link to a note that is renamed changes inside the encrypted one, too.
        name("a/公开.md", "新名").unwrap();
        assert!(vault::read_text(&root.join("a/账号.md.age")).unwrap().contains("[公开](%E6%96%B0%E5%90%8D.md)"));
        vault::lock();
        assert_eq!(name("a/账号.md.age", "密码").unwrap().destination, root.join("a/密码.md.age"));
        assert!(relocate_entry(root, root, &root.join("a/密码.md.age"), &root.join("b"), DestinationName::Original, None).err().unwrap().contains("先解锁"));
        assert!(root.join("a/密码.md.age").exists());
    }

    #[test]
    fn renaming_keeps_the_extension_and_rewrites_workspace_links() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        let attachment = root.join("table.XLSX");
        let note = root.join("note.md");
        fs::write(&attachment, "attachment").unwrap();
        fs::write(&note, "[统计](table.XLSX)").unwrap();
        let renamed = relocate_entry(
            &root, &root, &attachment, &root, DestinationName::Rename("新统计.v2"), Some(&note),
        ).unwrap();
        assert_eq!(renamed.destination, root.join("新统计.v2.XLSX"));
        assert_eq!(renamed.active_document, Some(note.clone()));
        assert_eq!(fs::read_to_string(&renamed.destination).unwrap(), "attachment");
        assert!(fs::read_to_string(note).unwrap().ends_with(".v2.XLSX)"));
        assert!(!attachment.exists());
        assert!(rename_leaf(Path::new("README"), "read.me", false).is_err());
        assert!(rename_leaf(Path::new("file.md"), "../outside", false).is_err());

        let conflict = root.join("existing.XLSX");
        fs::write(&conflict, "existing").unwrap();
        assert!(relocate_entry(
            &root, &root, &renamed.destination, &root, DestinationName::Rename("existing"), None,
        ).is_err());
        assert_eq!(fs::read_to_string(conflict).unwrap(), "existing");

        let renamed_case = relocate_entry(
            &root, &root, &renamed.destination, &root, DestinationName::Rename("新统计.V2"), None,
        ).unwrap();
        assert_eq!(renamed_case.destination, root.join("新统计.V2.XLSX"));
        assert!(fs::read_dir(root).unwrap().any(|entry| entry.unwrap().file_name() == "新统计.V2.XLSX"));
    }

    #[test]
    fn wps_formats_can_be_opened_externally_but_not_previewed() {
        let directory = tempfile::tempdir().unwrap();
        for extension in ["wps", "ET", "dps", "wpt", "ett", "dpt"] {
            let file = directory.path().join(format!("示例.{extension}"));
            fs::write(&file, "sample").unwrap();
            assert!(internal_preview_file(None, &file).is_err(), "{extension}");
            assert_eq!(preview_file(None, &file).unwrap(), file.canonicalize().unwrap());
        }
        for extension in ["doc", "docx", "xls", "xlsx", "ppt", "pptx"] {
            let file = directory.path().join(format!("示例.{extension}"));
            fs::write(&file, "sample").unwrap();
            assert_eq!(internal_preview_file(None, &file).unwrap(), file.canonicalize().unwrap());
        }
    }

    #[test]
    fn importing_a_dropped_file_keeps_the_source_and_existing_copies() {
        let source_dir = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let source = source_dir.path().join("文档.wps");
        fs::write(&source, "dropped").unwrap();
        fs::write(destination.path().join("文档.wps"), "existing").unwrap();
        fs::write(destination.path().join("文档 (2).wps"), "another").unwrap();
        let copied = copy_into_workspace(&source, destination.path()).unwrap();
        assert_eq!(copied, destination.path().join("文档 (3).wps"));
        assert_eq!(fs::read_to_string(&copied).unwrap(), "dropped");
        assert_eq!(fs::read_to_string(&source).unwrap(), "dropped");
        assert_eq!(
            fs::read_to_string(destination.path().join("文档.wps")).unwrap(),
            "existing"
        );
        assert_eq!(fs::read_dir(destination.path()).unwrap().count(), 3);
    }

    #[test]
    fn copying_one_file_uses_a_free_name_and_preserves_markdown_links() {
        let workspace = tempfile::tempdir().unwrap();
        let source = workspace.path().join("Note.md");
        let target = workspace.path().join("target");
        let original = "[图](assets/image.png#detail)\r\n";
        fs::create_dir(&target).unwrap();
        fs::write(&source, original).unwrap();
        fs::write(workspace.path().join("Note (2).md"), "existing").unwrap();

        let backup = copy_entry(&source, workspace.path()).unwrap();
        assert_eq!(backup, workspace.path().join("Note (3).md"));
        assert_eq!(fs::read_to_string(backup).unwrap(), original);

        let copy = copy_entry(&source, &target).unwrap();
        assert_eq!(copy, target.join("Note.md"));
        assert_eq!(fs::read_to_string(copy).unwrap(), "[图](../assets/image.png#detail)\r\n");
        assert_eq!(fs::read_to_string(source).unwrap(), original);
    }

    #[test]
    fn copying_a_folder_keeps_its_name_tree_and_existing_destinations() {
        let workspace = tempfile::tempdir().unwrap();
        let source = workspace.path().join("资料.v2");
        let target = workspace.path().join("target");
        let note = "[附件](附件/数据.BIN)\r\n";
        fs::create_dir_all(source.join("附件/空文件夹")).unwrap();
        fs::write(source.join("笔记.md"), note).unwrap();
        fs::write(source.join("附件/数据.BIN"), [0, 1, 255]).unwrap();
        fs::create_dir(&target).unwrap();

        let first = copy_entry(&source, &target).unwrap();
        assert_eq!(first, target.join("资料.v2"));
        assert_eq!(fs::read_to_string(first.join("笔记.md")).unwrap(), note);
        assert_eq!(fs::read(first.join("附件/数据.BIN")).unwrap(), [0, 1, 255]);
        assert!(first.join("附件/空文件夹").is_dir());

        fs::write(target.join("资料.v2 (2)"), "same name").unwrap();
        let next = copy_entry(&source, &target).unwrap();
        assert_eq!(next, target.join("资料.v2 (3)"));
        assert_eq!(
            fs::read_to_string(target.join("资料.v2 (2)")).unwrap(),
            "same name"
        );
        assert_eq!(fs::read_to_string(source.join("笔记.md")).unwrap(), note);
        assert_eq!(fs::read_dir(&target).unwrap().count(), 3);
        assert!(copy_entry(&source, &source).is_err());
        assert!(copy_entry(&source, &source.join("附件")).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn copy_puts_original_file_and_folder_urls_on_the_pasteboard() {
        use objc2::ClassType;
        use objc2_app_kit::NSPasteboard;
        use objc2_foundation::{NSArray, NSURL};

        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("中文 #备份.TAR.GZ");
        let folder = directory.path().join("第二份.PDF");
        fs::write(&file, [0, 1, 255]).unwrap();
        fs::create_dir(&folder).unwrap();
        let sources = [file, folder];
        objc2::rc::autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            write_files_to_pasteboard(&board, &sources).unwrap();
            let classes = NSArray::from_slice(&[NSURL::class()]);
            // NSURL conforms to NSPasteboardReading. No reading options are supplied.
            let objects = unsafe { board.readObjectsForClasses_options(&classes, None) }.unwrap();
            assert_eq!(objects.count(), sources.len());
            for (object, source) in objects.to_vec().into_iter().zip(sources) {
                let url = object.downcast::<NSURL>().unwrap();
                assert!(url.isFileURL());
                let pasted_path = PathBuf::from(url.path().unwrap().to_string());
                assert_eq!(pasted_path, source);
                assert_eq!(url.hasDirectoryPath(), source.is_dir());
            }
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pasting_a_finder_folder_uses_the_current_clipboard_without_moving_the_source() {
        use objc2_app_kit::NSPasteboard;

        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("old.txt");
        let source = directory.path().join("资料.v2");
        let target = directory.path().join("workspace");
        fs::write(&old, "old clipboard").unwrap();
        fs::create_dir_all(source.join("子目录/空目录")).unwrap();
        fs::write(source.join("子目录/笔记.txt"), "keep the original").unwrap();
        fs::create_dir(&target).unwrap();
        let target = target.canonicalize().unwrap();

        objc2::rc::autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            let local = write_files_to_pasteboard(&board, &[old]).unwrap();
            assert_eq!(read_clipboard_paths(&board, Some(local)).unwrap(), None);

            write_files_to_pasteboard(&board, std::slice::from_ref(&source)).unwrap();
            let paths = read_clipboard_paths(&board, Some(local)).unwrap().unwrap();
            assert_eq!(paths, std::slice::from_ref(&source));
            let pasted = copy_import_entry(&paths[0], &target).unwrap();
            assert_eq!(pasted, target.join("资料.v2"));
            assert!(pasted.join("子目录/空目录").is_dir());
            assert_eq!(
                fs::read_to_string(pasted.join("子目录/笔记.txt")).unwrap(),
                "keep the original"
            );
            assert!(source.join("子目录/笔记.txt").is_file());
            assert_eq!(
                copy_import_entry(&paths[0], &target).unwrap(),
                target.join("资料.v2 (2)")
            );
            assert!(copy_import_entry(&source, &source.join("子目录").canonicalize().unwrap()).is_err());
            board.clearContents();
            assert_eq!(read_clipboard_paths(&board, Some(local)).unwrap(), Some(vec![]));
        });
    }

    #[test]
    fn moving_a_regular_file_across_volumes_stages_the_file_before_removing_the_source() {
        let workspace = tempfile::tempdir().unwrap();
        let source = workspace.path().join("source.pdf");
        let destination = workspace.path().join("target.pdf");
        fs::write(&source, b"%PDF").unwrap();

        cross_volume_move(&source, &destination, &[]).unwrap();

        assert!(!source.exists());
        assert_eq!(fs::read(destination).unwrap(), b"%PDF");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn open_with_supplies_a_drawn_application_icon() {
        objc2::rc::autoreleasepool(|_| {
            let png = file_application_icon("/System/Applications/TextEdit.app").unwrap();
            let image = image::load_from_memory(&png).unwrap().into_rgba8();
            assert_eq!((image.width(), image.height()), (36, 36));
            assert!(image.pixels().any(|pixel| pixel[3] > 64));
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn open_with_keeps_the_default_and_one_representative_of_each_app() {
        let app = |identity: &str, path: &str, name: &str, default| {
            (
                Some(identity.into()),
                FileApplication {
                    path: path.into(),
                    name: name.into(),
                    default,
                },
            )
        };
        let applications = unique_file_applications(vec![
            app(
                "com.example.work.helper",
                "/tmp/WorkBuddy.app",
                "WorkBuddy",
                false,
            ),
            app(
                "com.example.work",
                "/Applications/WorkBuddy.app",
                "WorkBuddy",
                false,
            ),
            app(
                "com.example.work",
                "/tmp/WorkBuddy Beta.app",
                "WorkBuddy Beta",
                false,
            ),
            app(
                "com.example.editor",
                "/System/Applications/Editor.app",
                "Editor",
                true,
            ),
            app(
                "com.example.editor",
                "/Applications/Editor.app",
                "Editor",
                false,
            ),
        ]);
        assert_eq!(
            applications
                .iter()
                .map(|app| app.path.as_str())
                .collect::<Vec<_>>(),
            vec![
                "/System/Applications/Editor.app",
                "/Applications/WorkBuddy.app",
            ]
        );
    }

    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("起点/assets")).unwrap();
        fs::create_dir_all(dir.path().join("目标/子目录/assets")).unwrap();
        dir
    }

    fn move_at(
        root: &Path,
        source: &str,
        target: &str,
        active: Option<&str>,
    ) -> Result<WorkspaceMove, String> {
        let real_root = root.canonicalize().unwrap();
        move_entry(
            root,
            &real_root,
            &root.join(source),
            &root.join(target),
            None,
            active.map(|path| root.join(path)).as_deref(),
        )
    }

    #[test]
    fn a_directory_query_is_shallow_and_includes_assets_and_dotfiles() {
        let dir = fixture();
        let root = dir.path();
        fs::write(root.join("首页.markdown"), "Home").unwrap();
        fs::write(root.join("附件.pdf"), b"PDF").unwrap();
        fs::write(root.join("起点/Note.md"), "Nested").unwrap();
        fs::create_dir(root.join(".hidden")).unwrap();
        fs::write(root.join(".hidden/.note.md"), "Hidden note").unwrap();
        let root_entries = list_entries(root).unwrap();
        assert_eq!(root_entries.len(), 5);
        assert!(root_entries[..3].iter().all(|entry| entry.directory));
        assert!(root_entries.iter().any(|entry| entry.name == ".hidden"));
        assert!(list_entries(&root.join(".hidden")).unwrap()[0].markdown);
        assert!(root_entries
            .iter()
            .any(|entry| entry.name == "首页.markdown" && entry.markdown));
        assert!(root_entries
            .iter()
            .any(|entry| entry.name == "附件.pdf" && !entry.markdown && !entry.directory));
        let source = list_entries(&root.join("起点")).unwrap();
        assert_eq!(source.len(), 2);
        assert_eq!(source[0].name, "assets");
        assert_eq!(source[1].name, "Note.md");
    }

    #[test]
    fn folder_references_survive_reopening_and_removal_leaves_original_files() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let settings = base.join("prefs/workspace.json");
        let primary = base.join("work");
        let cloud = base.join("cloud");
        let other = base.join("other");
        for dir in [&primary, &cloud, &other] {
            fs::create_dir(dir).unwrap();
        }
        fs::write(cloud.join("note.md"), "original").unwrap();
        fs::create_dir_all(settings.parent().unwrap()).unwrap();
        fs::write(&settings, serde_json::to_vec(&primary).unwrap()).unwrap();
        fs::write(
            settings.with_file_name("workspace-folders.json"),
            serde_json::to_vec(&BTreeMap::from([(primary.clone(), vec![cloud.clone()])])).unwrap(),
        )
        .unwrap();
        let mut roots = active_roots(&settings).unwrap();
        assert_eq!(roots, vec![primary.clone(), cloud.clone()]);
        add_root(&mut roots, other.clone()).unwrap();
        add_root(&mut roots, other.clone()).unwrap();
        assert!(add_root(&mut roots, base).is_err());
        roots.retain(|p| p != &primary);
        save_roots(&settings, &roots).unwrap();
        assert_eq!(active_roots(&settings).unwrap(), vec![cloud.clone(), other]);
        assert_eq!(
            fs::read_to_string(cloud.join("note.md")).unwrap(),
            "original"
        );
        assert_eq!(fs::read_dir(primary).unwrap().count(), 0);
    }

    #[test]
    fn starts_without_a_root_and_only_restores_the_last_saved_choice() {
        let temp = tempfile::tempdir().unwrap();
        let settings = temp.path().join("settings/workspace.json");
        assert!(active_roots(&settings).unwrap().is_empty());
        save_roots(&settings, &[]).unwrap();
        assert!(active_roots(&settings).unwrap().is_empty());
    }

    #[test]
    fn creates_entries_only_under_the_selected_root_without_overwriting() {
        let dir = fixture();
        let root = dir.path().canonicalize().unwrap();
        let nested = root.join("起点");
        let parent = root.parent().unwrap();
        assert!(create_entry(None, &root, &root, "新笔记", false).is_err());
        assert!(create_entry(Some(&root), &root, parent, "新笔记", false).is_err());
        assert!(create_entry(Some(&root), &root, &nested, ".dotted", true).is_ok());
        assert!(create_entry(Some(&root), &root, &nested, "../旁路", false).is_err());

        let folder = create_entry(Some(&root), &root, &nested, "子项目", true).unwrap();
        assert!(folder.directory && folder.path.is_dir());
        let note = create_entry(Some(&root), &root, &folder.path, "新笔记", false).unwrap();
        assert!(note.markdown);
        assert_eq!(note.name, "新笔记.md");
        fs::write(&note.path, "first edit").unwrap();
        assert!(create_entry(Some(&root), &root, &folder.path, "新笔记.md", false).is_err());
        assert_eq!(fs::read_to_string(note.path).unwrap(), "first edit");
        let text = create_entry(Some(&root), &root, &folder.path, "notes.txt", false).unwrap();
        assert!(!text.markdown);
        assert_eq!(text.name, "notes.txt");
    }

    #[test]
    fn moves_exclusive_files_and_copies_shared_ones_without_redirecting_other_notes() {
        let dir = fixture();
        let root = dir.path();
        fs::write(root.join("起点/assets/图 一.png"), b"same picture").unwrap();
        fs::write(root.join("起点/assets/also.png"), b"same picture").unwrap();
        fs::write(root.join("起点/assets/report.pdf"), b"source report").unwrap();
        fs::write(root.join("起点/assets/unrelated.pdf"), b"unrelated").unwrap();
        fs::write(
            root.join("目标/子目录/assets/existing image.png"),
            b"same picture",
        )
        .unwrap();
        fs::write(
            root.join("目标/子目录/assets/report.pdf"),
            b"different report",
        )
        .unwrap();
        fs::write(root.join("起点/Guide.md"), "# Guide").unwrap();
        let before = concat!(
            "#  Note\r\n\r\n",
            "![Reference][image] and ![Other](./assets/also.png)\r\n\r\n",
            "[image]: <assets/%E5%9B%BE%20%E4%B8%80.png> \"title\"\r\n\r\n",
            "[PDF](assets/report.pdf?mode=open#page=2) and [Guide](./Guide.md#intro).\r\n",
            "`![Example](assets/also.png)`\r\n",
        );
        fs::write(root.join("起点/Note.md"), before).unwrap();
        fs::write(
            root.join("Home.md"),
            "[go](起点/Note.md#h) [image](起点/assets/also.png)",
        )
        .unwrap();

        let result = move_at(root, "起点/Note.md", "目标/子目录", Some("Home.md")).unwrap();
        assert_eq!(result.destination, root.join("目标/子目录/Note.md"));
        assert_eq!(result.active_document, Some(root.join("Home.md")));
        assert!(!root.join("起点/Note.md").exists());
        let actual = fs::read_to_string(result.destination).unwrap();
        let expected = before
            .replace("assets/report.pdf?", "assets/report-2.pdf?")
            .replace("./Guide.md", "../../%E8%B5%B7%E7%82%B9/Guide.md");
        assert_eq!(actual, expected);
        assert_eq!(
            fs::read_dir(root.join("目标/子目录/assets"))
                .unwrap()
                .count(),
            5
        );
        assert_eq!(
            fs::read(root.join("目标/子目录/assets/report-2.pdf")).unwrap(),
            b"source report"
        );
        assert_eq!(
            fs::read(root.join("目标/子目录/assets/report.pdf")).unwrap(),
            b"different report"
        );
        assert_eq!(
            fs::read(root.join("目标/子目录/assets/also.png")).unwrap(),
            b"same picture"
        );
        assert_eq!(
            fs::read(root.join("起点/assets/also.png")).unwrap(),
            b"same picture"
        );
        assert!(!root.join("起点/assets/图 一.png").exists());
        assert!(!root.join("起点/assets/report.pdf").exists());
        assert!(root.join("起点/assets/unrelated.pdf").exists());
        assert_eq!(fs::read_to_string(root.join("Home.md")).unwrap(),
            "[go](%E7%9B%AE%E6%A0%87/%E5%AD%90%E7%9B%AE%E5%BD%95/Note.md#h) [image](起点/assets/also.png)");
    }

    #[test]
    fn moves_a_selection_as_one_reference_set_and_preserves_shared_video_pairs() {
        let dir = fixture();
        let root = dir.path().canonicalize().unwrap();
        let from = root.join("起点");
        let to = root.join("目标/子目录");
        let a = from.join("a.md");
        let b = from.join("b.md");
        let video = r#"[![cover](assets/poster.jpg)](assets/clip.mp4#t=3 "onebox-video")"#;
        let both = format!("![photo](assets/photo.png) {video}");
        fs::write(&a, &both).unwrap();
        fs::write(&b, &both).unwrap();
        fs::write(from.join("stay.md"), video).unwrap();
        let captions = "assets/clip.mp4.onebox-subtitles.json";
        for path in [
            "assets/photo.png",
            "assets/poster.jpg",
            "assets/clip.mp4",
            captions,
        ] {
            fs::write(from.join(path), path).unwrap();
        }
        fs::write(to.join(captions), "unrelated").unwrap();

        let result = relocate_entries(
            &root,
            &root,
            &[b.clone(), a.clone()],
            &to,
            DestinationName::Original,
            Some(&b),
            &[],
        )
        .unwrap();
        assert_eq!(result.destinations, [to.join("b.md"), to.join("a.md")]);
        assert_eq!(result.active_document, Some(to.join("b.md")));
        assert!(result.active_document_changed);
        assert!(!a.exists() && !b.exists() && !from.join("assets/photo.png").exists());
        assert_eq!(
            fs::read_to_string(to.join("assets/photo.png")).unwrap(),
            "assets/photo.png"
        );
        assert_eq!(fs::read_to_string(from.join("stay.md")).unwrap(), video);
        for name in ["a.md", "b.md"] {
            assert_eq!(
                fs::read_to_string(to.join(name)).unwrap(),
                both.replace("clip.mp4", "clip-2.mp4")
            );
        }
        for path in ["assets/poster.jpg", "assets/clip.mp4", captions] {
            assert_eq!(fs::read_to_string(from.join(path)).unwrap(), path);
            let target = to.join(path.replace("clip.mp4", "clip-2.mp4"));
            assert_eq!(fs::read_to_string(target).unwrap(), path);
        }
        assert_eq!(fs::read_to_string(to.join(captions)).unwrap(), "unrelated");
        assert_eq!(fs::read_dir(to.join("assets")).unwrap().count(), 5);
    }

    #[test]
    fn moves_exclusive_video_subtitles_with_the_note_and_then_the_video() {
        let dir = fixture();
        let root = dir.path();
        let video = "assets/demo.mp4";
        let captions = "assets/demo.mp4.onebox-subtitles.json";
        fs::write(root.join("起点/Note.md"), "[movie](assets/demo.mp4)").unwrap();
        for path in [video, captions] {
            fs::write(root.join("起点").join(path), path).unwrap();
        }
        move_at(root, "起点/Note.md", "目标", None).unwrap();
        for path in [video, captions] {
            assert!(!root.join("起点").join(path).exists());
            assert_eq!(
                fs::read_to_string(root.join("目标").join(path)).unwrap(),
                path
            );
        }
        move_at(root, "目标/assets/demo.mp4", "起点/assets", None).unwrap();
        for path in [video, captions] {
            assert!(!root.join("目标").join(path).exists());
            assert_eq!(
                fs::read_to_string(root.join("起点").join(path)).unwrap(),
                path
            );
        }
    }

    #[test]
    fn preserves_an_asset_used_by_another_workspace_root() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("notes");
        let peer = base.join("peer");
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::create_dir(root.join("to")).unwrap();
        fs::create_dir(&peer).unwrap();
        fs::write(root.join("assets/a.png"), "photo").unwrap();
        fs::write(root.join("a.md"), "![a](assets/a.png)").unwrap();
        let other = "![a](../notes/assets/a.png)";
        fs::write(peer.join("stay.md"), other).unwrap();
        relocate_entries(
            &root,
            &root,
            &[root.join("a.md")],
            &root.join("to"),
            DestinationName::Original,
            None,
            std::slice::from_ref(&peer),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(peer.join("stay.md")).unwrap(), other);
        assert!(root.join("assets/a.png").exists() && root.join("to/assets/a.png").exists());
    }

    #[test]
    fn collects_only_linked_files_across_folders_and_resolves_duplicate_attachment_names() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let to = root.join("to");
        fs::create_dir(&to).unwrap();
        let sources = ["a", "b"].map(|name| {
            let from = root.join(name);
            fs::create_dir_all(from.join("assets")).unwrap();
            fs::write(from.join("assets/photo.png"), name).unwrap();
            fs::write(from.join("assets/unused.png"), "unused").unwrap();
            let note = from.join(format!("{name}.md"));
            fs::write(&note, "[folder](assets/) ![a](assets/photo.png)").unwrap();
            note
        });
        fs::write(root.join("stay.md"), "![b](b/assets/photo.png)").unwrap();
        relocate_entries(
            &root,
            &root,
            &sources,
            &to,
            DestinationName::Original,
            None,
            &[],
        )
        .unwrap();
        for (name, file) in [("a", "photo.png"), ("b", "photo-2.png")] {
            assert!(root.join(name).join("assets/unused.png").exists());
            assert_eq!(
                fs::read_to_string(to.join("assets").join(file)).unwrap(),
                name
            );
            let text = fs::read_to_string(to.join(format!("{name}.md"))).unwrap();
            assert_eq!(
                text,
                format!("[folder](../{name}/assets/) ![a](assets/{file})")
            );
        }
        assert!(!root.join("a/assets/photo.png").exists());
        assert!(root.join("b/assets/photo.png").exists());
        assert_eq!(fs::read_dir(to.join("assets")).unwrap().count(), 2);
    }

    #[test]
    fn moves_private_images_as_ciphertext_without_exposing_the_suffix_in_markdown() {
        let _one = vault::tests::unlocked();
        let dir = fixture();
        let root = dir.path();
        let to = root.join("目标/子目录");
        let photo = "assets/p.png.age";
        let bytes = vault::encode(Path::new("p.age"), "private").unwrap();
        fs::write(root.join("起点").join(photo), &bytes).unwrap();
        vault::write_text(&root.join("起点/n.md.age"), "![photo](assets/p.png)").unwrap();
        fs::write(to.join("assets/p.png"), "public").unwrap();
        move_at(root, "起点/n.md.age", "目标/子目录", None).unwrap();
        assert!(!root.join("起点").join(photo).exists());
        assert_eq!(fs::read(to.join("assets/p-2.png.age")).unwrap(), bytes);
        assert_eq!(fs::read_to_string(to.join("assets/p.png")).unwrap(), "public");
        assert!(!to.join("assets/p-2.png").exists());
        assert_eq!(vault::read_text(&to.join("n.md.age")).unwrap(), "![photo](assets/p-2.png)");
    }

    #[test]
    fn keeps_originals_if_a_note_cannot_be_checked() {
        let dir = fixture();
        let root = dir.path();
        fs::write(root.join("起点/Note.md"), "![photo](assets/photo.png)").unwrap();
        fs::write(root.join("起点/assets/photo.png"), "photo").unwrap();
        fs::write(root.join("unreadable.md"), [0xff]).unwrap();
        move_at(root, "起点/Note.md", "目标", None).unwrap();
        assert!(root.join("起点/assets/photo.png").is_file());
        assert!(root.join("目标/assets/photo.png").is_file());
    }

    #[test]
    fn rejects_batch_name_collisions_before_moving_any_files() {
        let dir = fixture();
        let root = dir.path().canonicalize().unwrap();
        let sources = [root.join("起点/a.md"), root.join("a.md")];
        for path in &sources {
            fs::write(path, "![a](assets/a.png)").unwrap();
        }
        fs::write(root.join("起点/assets/a.png"), "photo").unwrap();
        let to = root.join("目标");
        assert!(relocate_entries(
            &root,
            &root,
            &sources,
            &to,
            DestinationName::Original,
            None,
            &[],
        )
        .is_err());
        assert!(sources.iter().all(|path| path.exists()));
        assert!(root.join("起点/assets/a.png").exists());
        assert!(!to.join("a.md").exists() && !to.join("assets").exists());
    }

    #[test]
    fn moves_linked_folders_with_their_contents_and_rebases_nested_markdown() {
        let dir = fixture();
        let root = dir.path();
        fs::create_dir(root.join("起点/.materials")).unwrap();
        fs::write(root.join("起点/Note.md"), "[folder](.materials/)\n").unwrap();
        fs::write(root.join("起点/.materials/raw.txt"), "unlisted content").unwrap();
        fs::write(
            root.join("起点/.materials/Child.md"),
            "[home](../../Home.md)",
        )
        .unwrap();
        fs::write(root.join("Home.md"), "[raw](起点/.materials/raw.txt#part)").unwrap();

        let result = move_at(
            root,
            "起点/Note.md",
            "目标/子目录",
            Some("起点/.materials/Child.md"),
        )
        .unwrap();
        let target = root.join("目标/子目录");
        let child = target.join(".materials/Child.md");
        assert_eq!(result.active_document, Some(child.clone()));
        assert!(!root.join("起点/.materials").exists());
        assert_eq!(
            fs::read_to_string(child).unwrap(),
            "[home](../../../Home.md)"
        );
        assert_eq!(
            fs::read_to_string(target.join("Note.md")).unwrap(),
            "[folder](.materials/)\n"
        );
        assert_eq!(
            fs::read_to_string(target.join(".materials/raw.txt")).unwrap(),
            "unlisted content"
        );
        assert_eq!(
            fs::read_to_string(root.join("Home.md")).unwrap(),
            "[raw](%E7%9B%AE%E6%A0%87/%E5%AD%90%E7%9B%AE%E5%BD%95/.materials/raw.txt#part)"
        );
    }

    #[test]
    fn rolls_back_the_document_and_companion_when_a_link_cannot_be_written() {
        let dir = fixture();
        let root = dir.path().canonicalize().unwrap();
        let note = root.join("起点/Note.md");
        let asset = root.join("起点/assets/raw.txt");
        let target_note = root.join("目标/Note.md");
        let target_asset = root.join("目标/assets/raw.txt");
        fs::write(&note, "[asset](assets/raw.txt)").unwrap();
        fs::write(&asset, "content").unwrap();
        let shared = root.join("起点/assets/shared.jpg");
        fs::write(&shared, "original").unwrap();
        let moves = BTreeMap::from([
            (note.clone(), target_note.clone()),
            (asset.clone(), target_asset),
            (shared.clone(), root.join("目标/assets/shared.jpg")),
        ]);
        let edits = [Edit {
            before_path: note.clone(),
            after_path: target_note.clone(),
            before: "stale text".into(),
            after: "new text".into(),
        }];
        assert!(move_paths(&root, &moves, &BTreeSet::from([shared.clone()]), &edits).is_err());
        assert_eq!(fs::read_to_string(shared).unwrap(), "original");
        assert!(note.is_file() && asset.is_file());
        assert!(!target_note.exists() && !root.join("目标/assets").exists());
    }

    #[test]
    fn moving_a_folder_keeps_internal_links_and_rebases_links_on_both_sides() {
        let dir = fixture();
        let root = dir.path();
        fs::create_dir(root.join("起点/empty")).unwrap();
        fs::write(root.join("起点/assets/icon.png"), b"image").unwrap();
        fs::write(root.join("起点/Child.md"), "Child").unwrap();
        fs::write(root.join("根文档.md"), "[note](起点/Note.md#hi)\n").unwrap();
        fs::write(
            root.join("起点/Note.md"),
            "![icon](./assets/icon.png) [Child](./Child.md) [Root](../根文档.md?mode=edit#title)\n",
        )
        .unwrap();
        let result = move_at(root, "起点", "目标/子目录", Some("起点/Note.md")).unwrap();
        assert_eq!(
            result.active_document,
            Some(root.join("目标/子目录/起点/Note.md"))
        );
        assert!(!root.join("起点").exists());
        assert!(result.destination.join("empty").is_dir());
        assert_eq!(
            fs::read(result.destination.join("assets/icon.png")).unwrap(),
            b"image"
        );
        assert_eq!(fs::read_to_string(result.destination.join("Note.md")).unwrap(),
            "![icon](./assets/icon.png) [Child](./Child.md) [Root](../../../%E6%A0%B9%E6%96%87%E6%A1%A3.md?mode=edit#title)\n");
        assert_eq!(fs::read_to_string(root.join("根文档.md")).unwrap(),
            "[note](%E7%9B%AE%E6%A0%87/%E5%AD%90%E7%9B%AE%E5%BD%95/%E8%B5%B7%E7%82%B9/Note.md#hi)\n");
    }

    #[test]
    fn conflicts_and_descendants_preserve_the_originals() {
        let dir = fixture();
        let root = dir.path();
        fs::create_dir(root.join("起点/nested")).unwrap();
        fs::write(root.join("起点/Note.md"), "source").unwrap();
        fs::write(root.join("目标/子目录/Note.md"), "destination").unwrap();
        assert!(move_at(root, "起点", "起点/nested", None).is_err());
        assert!(move_at(root, "起点/Note.md", "目标/子目录", None).is_err());
        assert_eq!(
            fs::read_to_string(root.join("起点/Note.md")).unwrap(),
            "source"
        );
        assert_eq!(
            fs::read_to_string(root.join("目标/子目录/Note.md")).unwrap(),
            "destination"
        );
    }

    #[test]
    fn moving_to_a_new_name_in_the_same_directory_rewrites_self_links_and_backlinks() {
        let dir = fixture();
        let root = dir.path();
        let source = root.join("起点/Note.md");
        let target = root.join("起点");
        fs::write(&source, "[self](Note.md#title)").unwrap();
        fs::write(target.join("Other.md"), "[note](./Note.md)").unwrap();
        let result = move_entry(
            root,
            &root.canonicalize().unwrap(),
            &source,
            &target,
            Some("New.md"),
            Some(&source),
        )
        .unwrap();
        assert_eq!(result.active_document, Some(target.join("New.md")));
        assert_eq!(
            fs::read_to_string(&result.destination).unwrap(),
            "[self](New.md#title)"
        );
        assert_eq!(
            fs::read_to_string(target.join("Other.md")).unwrap(),
            "[note](New.md)"
        );
        assert!(!source.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_backlink_leaves_the_source_and_destination_intact() {
        use std::os::unix::fs::PermissionsExt;
        let dir = fixture();
        let root = dir.path();
        let source = root.join("起点/Note.md");
        let backlink = root.join("Home.md");
        fs::write(&source, "# Note").unwrap();
        fs::write(&backlink, "[note](起点/Note.md)").unwrap();
        fs::set_permissions(&backlink, fs::Permissions::from_mode(0o444)).unwrap();
        // Run this check under an account subject to the directory's permissions.
        if OpenOptions::new().write(true).open(&backlink).is_err() {
            assert!(move_at(root, "起点/Note.md", "目标/子目录", None).is_err());
            assert_eq!(fs::read_to_string(source).unwrap(), "# Note");
            assert!(!root.join("目标/子目录/Note.md").exists());
            assert_eq!(
                fs::read_to_string(&backlink).unwrap(),
                "[note](起点/Note.md)"
            );
        }
    }

    #[test]
    fn a_cross_volume_copy_can_commit_and_can_roll_back_published_files() {
        let dir = fixture();
        let root = dir.path();
        let source = root.join("起点");
        let dest = root.join("目标/子目录/起点");
        fs::write(source.join("Note.md"), "content").unwrap();
        fs::write(source.join("assets/proof.pdf"), b"asset").unwrap();
        let other = root.join("Other.md");
        fs::write(&other, "unchanged").unwrap();
        let edits = [
            Edit {
                before_path: other.clone(),
                after_path: other.clone(),
                before: "unchanged".into(),
                after: "changed".into(),
            },
            Edit {
                before_path: source.join("Note.md"),
                after_path: dest.join("missing.md"),
                before: "content".into(),
                after: "different".into(),
            },
        ];
        assert!(cross_volume_move(&source, &dest, &edits).is_err());
        assert_eq!(fs::read_to_string(&other).unwrap(), "unchanged");
        assert!(source.exists());
        assert!(!dest.exists());

        cross_volume_move(&source, &dest, &[]).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(dest.join("assets/proof.pdf")).unwrap(), b"asset");
        assert_eq!(fs::read_to_string(dest.join("Note.md")).unwrap(), "content");
    }
}
