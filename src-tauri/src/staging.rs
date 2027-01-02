//! The image picking tray: download every candidate image into a private temporary
//! folder, let the user choose, then move only the chosen ones into `assets/`.
//! Nothing touches the document folder until `commit_staged`.
use crate::attachments::{
    parent, stage_attachment, Attachment, ImageBudget, ImageReferences, MediaJobs, FILE_OPERATION,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime},
};
use onebox_video::Url;
use tauri::{AppHandle, Manager};

/// Staging folders older than this are left over from a crash and get removed.
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

struct Stage {
    dir: tempfile::TempDir,
    urls: Vec<Url>,
    /// Downloaded file and its display name, per source index.
    files: Vec<Option<(PathBuf, String)>>,
}

#[derive(Default)]
pub(crate) struct Staging(Mutex<HashMap<String, Stage>>);

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum StageEvent {
    /// How many images the link resolved to.
    Total { count: usize },
    /// One image is ready; `path` is readable through the asset protocol.
    Item { index: usize, path: PathBuf, bytes: u64 },
    Failed { index: usize, error: String },
}

struct StageTask<'a> {
    source: Option<(&'a AppHandle, &'a str)>,
    cancelled: Arc<AtomicBool>,
    network: OnceLock<crate::ai_network::Network>,
}

impl onebox_video::Task for StageTask<'_> {
    fn x_fallback(&self, id: &str) -> Result<Option<serde_json::Value>, String> {
        let Some((app, link)) = self.source else { return Ok(None) };
        crate::attachments::download_x_fallback(app, link, id, false, &self.cancelled)
    }
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }
    fn x_proxy(&self) -> Option<(&str, &str)> {
        self.network
            .get_or_init(crate::ai_network::Network::resolve)
            .https_proxy()
    }
    fn progress(&self, _: u64, _: Option<u64>) {}
}

fn staging_root() -> PathBuf {
    std::env::temp_dir().join("onebox-staging")
}

/// Removes staging folders a crashed session left behind.
fn remove_stale(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| SystemTime::now().duration_since(time).ok())
            .is_some_and(|age| age > STALE_AFTER);
        if old && entry.path().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn lock(app: &AppHandle) -> std::sync::MutexGuard<'_, HashMap<String, Stage>> {
    app.state::<Staging>()
        .inner()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Downloads one source into the stage. Returns `None` when the stage was discarded meanwhile.
fn download_one(app: &AppHandle, id: &str, index: usize, task: &StageTask) -> Option<StageEvent> {
    let (url, dir) = {
        let stages = lock(app);
        let stage = stages.get(id)?;
        (stage.urls.get(index)?.clone(), stage.dir.path().to_owned())
    };
    let result = onebox_video::images::fetch_image(url, &dir, task).and_then(|image| {
        let ext = Path::new(&image.name)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("img")
            .to_owned();
        let path = dir.join(format!("{:03}.{ext}", index + 1));
        let bytes = image.file.as_file().metadata().map_err(|e| e.to_string())?.len();
        image.file.persist(&path).map_err(|e| e.error.to_string())?;
        Ok((path, image.name, bytes))
    });
    let mut stages = lock(app);
    let stage = stages.get_mut(id)?;
    Some(match result {
        Ok((path, name, bytes)) => {
            stage.files[index] = Some((path.clone(), name));
            StageEvent::Item { index, path, bytes }
        }
        Err(error) => StageEvent::Failed { index, error },
    })
}

fn register(app: &AppHandle, id: &str) -> Result<Arc<AtomicBool>, String> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut jobs = app.state::<MediaJobs>().inner().0.lock().map_err(|e| e.to_string())?;
    if jobs.contains_key(id) {
        return Err("任务已存在".into());
    }
    jobs.insert(id.to_owned(), cancelled.clone());
    Ok(cancelled)
}

fn unregister(app: &AppHandle, id: &str) {
    if let Ok(mut jobs) = app.state::<MediaJobs>().inner().0.lock() {
        jobs.remove(id);
    }
}

/// Resolves `text` to its images (every photo of an X post when `all`) and downloads
/// them into a new stage, reporting each one as it lands. Returns the image count.
#[tauri::command]
pub(crate) async fn stage_images(
    app: AppHandle,
    text: String,
    id: String,
    all: bool,
    updates: tauri::ipc::Channel<StageEvent>,
) -> Result<usize, String> {
    let cancelled = register(&app, &id)?;
    let worker = app.clone();
    let job = id.clone();
    let result = tokio::task::spawn_blocking(move || {
        let app = worker;
        let root = staging_root();
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        remove_stale(&root);
        let dir = tempfile::Builder::new()
            .prefix("pick-")
            .tempdir_in(&root)
            .map_err(|e| e.to_string())?;
        app.asset_protocol_scope()
            .allow_directory(dir.path(), true)
            .map_err(|e| e.to_string())?;
        // Only the explicit multi-photo picker downloads the entire post. A single
        // temporary preview must never open the user's X session.
        let task = StageTask {
            source: all.then_some((&app, text.as_str())),
            cancelled,
            network: OnceLock::new(),
        };
        let scope = if all { onebox_video::images::Scope::All } else { onebox_video::images::Scope::Linked };
        let urls = onebox_video::images::sources(&text, dir.path(), &task, scope)?;
        let count = urls.len();
        lock(&app).insert(job.clone(), Stage { dir, files: vec![None; count], urls });
        let _ = updates.send(StageEvent::Total { count });
        for index in 0..count {
            if onebox_video::Task::cancelled(&task) {
                break;
            }
            match download_one(&app, &job, index, &task) {
                Some(event) => { let _ = updates.send(event); }
                None => break,
            }
        }
        Ok(count)
    })
    .await
    .map_err(|e| e.to_string())?;
    unregister(&app, &id);
    result
}

/// Downloads one failed image of a stage again.
#[tauri::command]
pub(crate) async fn retry_staged(app: AppHandle, id: String, index: usize) -> Result<StageEvent, String> {
    let cancelled = register(&app, &format!("{id}#{index}"))?;
    let worker = app.clone();
    let job = id.clone();
    let result = tokio::task::spawn_blocking(move || {
        let task = StageTask { source: None, cancelled, network: OnceLock::new() };
        download_one(&worker, &job, index, &task).ok_or_else(|| "挑选已结束".to_owned())
    })
    .await
    .map_err(|e| e.to_string())?;
    unregister(&app, &format!("{id}#{index}"));
    result
}

/// Moves the picked images, in the given order, into the document's `assets/` and
/// drops the rest of the stage.
#[tauri::command]
pub(crate) async fn commit_staged(
    app: AppHandle,
    document: String,
    id: String,
    picks: Vec<usize>,
    references: ImageReferences,
) -> Result<Vec<Attachment>, String> {
    let document = crate::fs::selected_path(&app, document)?;
    // Stop downloads still running for images the user did not wait for.
    crate::attachments::cancel_media_import(app.clone(), id.clone());
    let stage = lock(&app).remove(&id).ok_or("挑选已结束，请重新下载")?;
    tokio::task::spawn_blocking(move || {
        if !document.is_file() {
            return Err("原文档已移动或删除，请在目标文档重试".to_owned());
        }
        let _sealing = crate::vault::sealing_for(&document);
        let base = parent(&document)?;
        let mut budget = ImageBudget::load(&app, &base, references);
        let staged = picks
            .iter()
            .map(|&index| {
                let (path, name) = stage
                    .files
                    .get(index)
                    .and_then(Option::as_ref)
                    .ok_or("所选图片尚未下载完成")?;
                let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
                stage_attachment(&base, file, name, Some(&mut budget))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let _locked = FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        let saved = staged.into_iter().map(|item| item.persist()).collect();
        drop(stage); // Removes the staging folder with every unpicked image.
        saved
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Cancels a stage and deletes everything it downloaded.
#[tauri::command]
pub(crate) fn discard_staged(app: AppHandle, id: String) {
    crate::attachments::cancel_media_import(app.clone(), id.clone());
    let stage = lock(&app).remove(&id);
    drop(stage);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_stale_staging_folders() {
        let root = tempfile::tempdir().unwrap();
        let fresh = root.path().join("pick-fresh");
        let stale = root.path().join("pick-stale");
        std::fs::create_dir(&fresh).unwrap();
        std::fs::create_dir(&stale).unwrap();
        let old = SystemTime::now() - STALE_AFTER - Duration::from_secs(60);
        std::fs::File::open(&stale).unwrap().set_modified(old).unwrap();
        remove_stale(root.path());
        assert!(fresh.exists());
        assert!(!stale.exists());
    }
}
