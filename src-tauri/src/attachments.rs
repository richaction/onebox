use crate::fs::selected_path;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle,
};
use tauri_plugin_fs::FsExt;

pub(crate) static FILE_OPERATION: Mutex<()> = Mutex::new(());

pub(crate) fn parent(file: &Path) -> Result<PathBuf, String> {
    file.parent()
        .ok_or("missing parent directory")?
        .canonicalize()
        .map_err(|err| err.to_string())
}

pub(crate) fn relative_href(href: &str) -> Option<(String, &str)> {
    let end = href.find(['#', '?']).unwrap_or(href.len());
    let path = percent_decode_str(&href[..end]).decode_utf8().ok()?;
    if path.is_empty()
        || path.starts_with('/')
        || path.contains([':', '\\'])
        || path.chars().any(char::is_control)
    {
        return None;
    }
    Some((path.into_owned(), &href[end..]))
}

pub(crate) fn document_name(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ["md", "markdown"]
                .iter()
                .any(|md| ext.eq_ignore_ascii_case(md))
        })
}

fn checked_file(path: &Path) -> Result<File, String> {
    if !path.metadata().map_err(|err| err.to_string())?.is_file() {
        return Err("expected a regular file".into());
    }
    File::open(path).map_err(|err| err.to_string())
}

fn attachment_path(app: &AppHandle, base: &Path, path: &Path) -> Result<PathBuf, String> {
    // Links keep the name without `.age`, so that they are right again when the note is decrypted.
    let actual = base
        .join(path)
        .canonicalize()
        .or_else(|error| crate::vault::with_seal(&base.join(path)).canonicalize().map_err(|_| error))
        .map_err(|err| err.to_string())?;
    if !actual.starts_with(base) && !app.fs_scope().is_allowed(&actual) {
        return Err("attachment is outside the document or selected workspace".into());
    }
    Ok(actual)
}

fn attachment_file(app: &AppHandle, base: &Path, path: &Path) -> Result<PathBuf, String> {
    let actual = attachment_path(app, base, path)?;
    if !actual.is_file() {
        return Err("expected a regular attachment file".into());
    }
    Ok(actual)
}

fn asset_directory(base: &Path) -> Result<(PathBuf, bool), String> {
    let path = base.join("assets");
    let created = match fs::create_dir(&path) {
        Ok(()) => true,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => false,
        Err(err) => return Err(err.to_string()),
    };
    if !fs::symlink_metadata(&path)
        .map_err(|err| err.to_string())?
        .is_dir()
    {
        return Err("assets must be a directory beside the document".into());
    }
    Ok((path, created))
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .filter(|value| value.len() <= 16 && value.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .unwrap_or_default()
        .to_ascii_lowercase()
}

pub(crate) fn image_extension(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "apng" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "svg" | "ico"
    )
}

pub(crate) fn native_video_extension(ext: &str) -> bool {
    matches!(ext, "mp4" | "m4v" | "mov" | "webm")
}

pub(crate) fn copy_with_hash(
    mut reader: impl Read,
    mut writer: impl Write,
) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = reader.read(&mut buffer).map_err(|err| err.to_string())?;
        if count == 0 {
            break;
        }
        writer
            .write_all(&buffer[..count])
            .map_err(|err| err.to_string())?;
        hash.update(&buffer[..count]);
    }
    Ok(hex::encode(hash.finalize()))
}

pub(crate) const ASSET_HASH_LEN: usize = 12;

/// Asset file name: a short prefix of the content hash. The full hash is still
/// used to verify content, so a prefix collision fails instead of overwriting.
fn hash_name(hash: &str, ext: &str) -> String {
    let hash = &hash[..hash.len().min(ASSET_HASH_LEN)];
    if ext.is_empty() {
        hash.to_owned()
    } else {
        format!("{hash}.{ext}")
    }
}

fn persist_asset(
    staged: tempfile::NamedTempFile,
    target: &Path,
    expected_hash: &str,
) -> Result<bool, String> {
    staged.as_file().sync_all().map_err(|err| err.to_string())?;
    match staged.persist_noclobber(target) {
        Ok(_) => Ok(true),
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
            let metadata = fs::symlink_metadata(target).map_err(|err| err.to_string())?;
            if !metadata.is_file()
                || copy_with_hash(checked_file(target)?, io::sink())? != expected_hash
            {
                return Err("an attachment at the destination has different content".into());
            }
            Ok(false)
        }
        Err(err) => Err(err.to_string()),
    }
}

#[derive(Serialize)]
pub(crate) struct Attachment {
    href: String,
    name: String,
    image: bool,
}

fn import(base: &Path, reader: impl Read, name: &str) -> Result<Attachment, String> {
    store(base, reader, name, None)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImageReferences {
    hrefs: Vec<String>,
    inline_bytes: u64,
}

/// The per-document total for local images is paused for now; usage is still
/// tracked, so turning this back on restores the check everywhere.
const ENFORCE_DOCUMENT_LIMIT: bool = false;

pub(crate) struct ImageBudget {
    paths: BTreeSet<PathBuf>,
    bytes: u64,
}

impl ImageBudget {
    pub(crate) fn load(app: &AppHandle, base: &Path, refs: ImageReferences) -> Self {
        let mut usage = Self {
            paths: BTreeSet::new(),
            bytes: refs.inline_bytes,
        };
        for href in refs.hrefs {
            let Some((relative, _)) = relative_href(&href) else {
                continue;
            };
            let Ok(path) = attachment_file(app, base, Path::new(&relative)) else {
                continue;
            };
            if usage.paths.insert(path.clone()) {
                if let Ok(stat) = fs::metadata(path) {
                    usage.bytes = usage.bytes.saturating_add(stat.len());
                }
            }
        }
        usage
    }

    fn include(&mut self, path: &Path, size: u64) -> Result<(), String> {
        if !self.paths.contains(path) {
            let total = self.bytes.saturating_add(size);
            if ENFORCE_DOCUMENT_LIMIT && total > crate::md_images::DOCUMENT_LIMIT {
                return Err("本文引用的本地图片将超过 32 MiB，请减少配图后再插入".into());
            }
            self.bytes = total;
            self.paths.insert(path.to_owned());
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn check_image_budget(
    app: AppHandle,
    document: String,
    references: ImageReferences,
    additional: Vec<String>,
) -> Result<(), String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let base = parent(&document)?;
        let mut budget = ImageBudget::load(&app, &base, references);
        for href in additional {
            let Ok(path) = image_path(&app, &document, &href) else {
                continue;
            };
            budget.include(&path, fs::metadata(&path).map_err(|e| e.to_string())?.len())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn store(
    base: &Path,
    reader: impl Read,
    name: &str,
    budget: Option<&mut ImageBudget>,
) -> Result<Attachment, String> {
    let staged = stage_attachment(base, reader, name, budget)?;
    let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
    staged.persist()
}

pub(crate) struct StagedAttachment {
    file: tempfile::NamedTempFile,
    target: PathBuf,
    hash: String,
    attachment: Attachment,
}

impl StagedAttachment {
    pub(crate) fn persist(self) -> Result<Attachment, String> {
        if crate::vault::sealed(&self.target) {
            // The same picture looks different each time it is encrypted. The name tells it from others.
            self.file.as_file().sync_all().map_err(|err| err.to_string())?;
            self.file.persist(&self.target).map_err(|err| err.to_string())?;
            return Ok(self.attachment);
        }
        persist_asset(self.file, &self.target, &self.hash)?;
        Ok(self.attachment)
    }
}

pub(crate) fn stage_attachment(
    base: &Path,
    reader: impl Read,
    name: &str,
    budget: Option<&mut ImageBudget>,
) -> Result<StagedAttachment, String> {
    let (assets, _) = asset_directory(base)?;
    let ext = extension(Path::new(name));
    let mut staged = tempfile::NamedTempFile::new_in(&assets).map_err(|err| err.to_string())?;
    let image = image_extension(&ext);
    if image && crate::vault::sealing() {
        // For an encrypted note. The readable picture never reaches the folder.
        let bytes = match &budget {
            Some(_) => crate::md_images::prepare(reader)?,
            None => { let mut bytes = Vec::new(); let mut reader = reader; reader.read_to_end(&mut bytes).map_err(|e| e.to_string())?; bytes }
        };
        let hash = copy_with_hash(bytes.as_slice(), io::sink())?;
        let filename = hash_name(&hash, &ext);
        staged.write_all(&crate::vault::seal_picture(&bytes)?).map_err(|e| e.to_string())?;
        return Ok(StagedAttachment {
            file: staged,
            target: crate::vault::with_seal(&assets.join(&filename)),
            hash,
            attachment: Attachment { href: format!("assets/{filename}"), name: name.to_owned(), image },
        });
    }
    let hash = if image && budget.is_some() {
        let bytes = crate::md_images::prepare(reader)?;
        copy_with_hash(bytes.as_slice(), &mut staged)?
    } else {
        copy_with_hash(reader, &mut staged)?
    };
    let filename = hash_name(&hash, &ext);
    let target = assets.join(&filename);
    if let Some(budget) = budget.filter(|_| image) {
        budget.include(
            &target,
            staged
                .as_file()
                .metadata()
                .map_err(|e| e.to_string())?
                .len(),
        )?;
    }
    Ok(StagedAttachment {
        file: staged,
        target,
        hash,
        attachment: Attachment {
            href: format!("assets/{filename}"),
            name: name.to_owned(),
            image,
        },
    })
}

#[tauri::command]
pub(crate) async fn import_attachment(
    app: AppHandle,
    document: String,
    source: String,
    references: ImageReferences,
) -> Result<Attachment, String> {
    let document = selected_path(&app, document)?;
    let source = selected_path(&app, source)?;
    tokio::task::spawn_blocking(move || {
        let name = source
            .file_name()
            .ok_or("attachment has no name")?
            .to_string_lossy();
        let _sealing = crate::vault::sealing_for(&document);
        let base = parent(&document)?;
        let mut budget = ImageBudget::load(&app, &base, references);
        store(&base, checked_file(&source)?, &name, Some(&mut budget))
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn import_inline_attachment(
    app: AppHandle,
    request: Request<'_>,
) -> Result<Attachment, String> {
    fn header(request: &Request<'_>, key: &str) -> Result<String, String> {
        let value = request
            .headers()
            .get(key)
            .ok_or_else(|| format!("missing {key}"))?
            .to_str()
            .map_err(|err| err.to_string())?;
        percent_decode_str(value)
            .decode_utf8()
            .map(|value| value.into_owned())
            .map_err(|err| err.to_string())
    }
    let document = selected_path(&app, header(&request, "x-onebox-document")?)?;
    let name = header(&request, "x-onebox-filename")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected attachment bytes".into());
    };
    let metadata_len: usize = header(&request, "x-onebox-references-length")?
        .parse()
        .map_err(|_| "无效的图片引用")?;
    let (metadata, payload) = bytes
        .split_at_checked(metadata_len)
        .ok_or("无效的图片引用")?;
    let references = serde_json::from_slice(metadata).map_err(|_| "无效的图片引用")?;
    if image_extension(&extension(Path::new(&name)))
        && payload.len() > crate::md_images::INPUT_LIMIT
    {
        return Err("单张原图超过 32 MiB，请先缩小再插入".into());
    }
    let bytes = payload.to_vec();
    tokio::task::spawn_blocking(move || {
        let _sealing = crate::vault::sealing_for(&document);
        let base = parent(&document)?;
        let mut budget = ImageBudget::load(&app, &base, references);
        store(&base, bytes.as_slice(), &name, Some(&mut budget))
    })
    .await
    .map_err(|err| err.to_string())?
}

fn image_path(app: &AppHandle, document: &Path, href: &str) -> Result<PathBuf, String> {
    let (relative, _) = relative_href(href).ok_or("expected a relative path")?;
    let actual = attachment_file(app, &parent(document)?, Path::new(&relative))?;
    if !image_extension(&extension(&crate::vault::plain(&actual))) {
        return Err("unsupported image extension".into());
    }
    Ok(actual)
}

#[tauri::command]
pub(crate) async fn read_image(
    app: AppHandle,
    document: String,
    href: String,
) -> Result<Response, String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let actual = image_path(&app, &document, &href)?;
        crate::vault::read(&actual)
            .map(Response::new)
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// The image for a gallery tile: a smaller version of a large photo, or the file itself. `still` is for the list of notes.
#[tauri::command]
pub(crate) async fn read_image_thumbnail(
    app: AppHandle,
    document: String,
    href: String,
    still: Option<bool>,
) -> Result<Response, String> {
    // Opening a gallery asks for all of its photos. A few at a time leave room for the rest of the app.
    static TURNS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _turn = TURNS.acquire().await.map_err(|err| err.to_string())?;
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let bytes = crate::vault::read(&image_path(&app, &document, &href)?).map_err(|err| err.to_string())?;
        Ok(Response::new((if still == Some(true) { crate::thumbnail::still(&bytes) } else { crate::thumbnail::thumbnail(&bytes) }).unwrap_or(bytes)))
    })
    .await
    .map_err(|err| err.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MediaKind {
    Image,
    Video,
}

#[tauri::command]
pub(crate) async fn copy_image_to_clipboard(
    app: AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("缺少 PNG 图片数据".into());
    };
    if bytes.len() > 68 * 1024 * 1024 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("无法读取 PNG 图片".into());
    }
    let bytes = bytes.clone();
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = app;
            objc2::rc::autoreleasepool(|_| {
                let board = objc2_app_kit::NSPasteboard::generalPasteboard();
                crate::clipboard::write_image_to_pasteboard(&board, &bytes, board.changeCount()).map(|_| ())
            })
        }
        #[cfg(any(windows, target_os = "linux"))]
        {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            let image = tauri::image::Image::from_bytes(&bytes).map_err(|err| err.to_string())?;
            app.clipboard()
                .write_image(&image)
                .map_err(|err| err.to_string())
        }
        #[cfg(not(desktop))]
        {
            let _ = (app, bytes);
            Err("当前平台不支持通过原生剪贴板复制图片".into())
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn copy_media_to_clipboard(
    app: AppHandle,
    document: String,
    href: String,
    kind: MediaKind,
) -> Result<isize, String> {
    #[cfg(target_os = "macos")]
    {
        use crate::clipboard::{write_files_to_pasteboard, write_image_to_pasteboard};
        use objc2_app_kit::NSPasteboard;

        let document = selected_path(&app, document)?;
        tokio::task::spawn_blocking(move || {
            objc2::rc::autoreleasepool(|_| {
                let board = NSPasteboard::generalPasteboard();
                match kind {
                    MediaKind::Image => {
                        let change_count = board.changeCount();
                        let bytes = match tauri::Url::parse(&href)
                            .ok()
                            .filter(crate::web_preview::web_url)
                        {
                            Some(url) => read_remote_image(&url)?,
                            None => crate::vault::read(&image_path(&app, &document, &href)?)
                                .map_err(|err| err.to_string())?,
                        };
                        write_image_to_pasteboard(&board, &bytes, change_count)
                    }
                    MediaKind::Video => {
                        let (relative, _) = relative_href(&href).ok_or("无效的视频附件地址")?;
                        let file =
                            attachment_file(&app, &parent(&document)?, Path::new(&relative))?;
                        if !native_video_extension(&extension(&file)) {
                            return Err("视频文件不可用".into());
                        }
                        write_files_to_pasteboard(&board, &[file])
                    }
                }
            })
        })
        .await
        .map_err(|err| err.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, document, href, kind);
        Err("当前平台不支持复制媒体到系统剪贴板".into())
    }
}

#[derive(Serialize)]
pub(crate) struct MediaDetails {
    name: String,
    path: PathBuf,
    bytes: u64,
    /// Milliseconds since 1970.
    created: Option<u64>,
    #[serde(flatten)]
    content: crate::convert::Details,
}

/// The size, format and place of an image or video in a document.
#[tauri::command]
pub(crate) async fn media_details(
    app: AppHandle,
    document: String,
    href: String,
    kind: MediaKind,
) -> Result<MediaDetails, String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let (path, content) = match kind {
            MediaKind::Image => {
                let path = image_path(&app, &document, &href)?;
                let size = crate::thumbnail::dimensions(&crate::vault::read(&path).map_err(|err| err.to_string())?);
                let content = crate::convert::Details { width: size.map(|size| size.0), height: size.map(|size| size.1), ..Default::default() };
                (path, content)
            }
            MediaKind::Video => {
                let (relative, _) = relative_href(&href).ok_or("无效的视频附件地址")?;
                let path = attachment_file(&app, &parent(&document)?, Path::new(&relative))?;
                if !native_video_extension(&extension(&path)) {
                    return Err("视频文件不可用".into());
                }
                let content = crate::convert::details(&path).unwrap_or_default();
                (path, content)
            }
        };
        let file = fs::metadata(&path).map_err(|err| err.to_string())?;
        let created = file.created().or_else(|_| file.modified()).ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_millis() as u64);
        Ok(MediaDetails {
            name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            bytes: file.len(),
            created,
            path,
            content,
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(target_os = "macos")]
fn read_remote_image(url: &tauri::Url) -> Result<Vec<u8>, String> {
    use std::process::{Command, Stdio};

    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut request = Command::new("curl")
        .args([
            "--disable",
            "--globoff",
            "--silent",
            "--fail",
            "--location",
            "--proto",
            "=http,https",
            "--proto-redir",
            "=http,https",
            "--max-redirs",
            "3",
            "--connect-timeout",
            "3",
            "--max-time",
            "12",
            "--max-filesize",
            &LIMIT.to_string(),
            "--header",
            "Accept: image/*",
            "--url",
            url.as_str(),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|err| err.to_string())?;
    let mut bytes = Vec::new();
    let read = request
        .stdout
        .take()
        .unwrap()
        .take(LIMIT + 1)
        .read_to_end(&mut bytes);
    if read.is_err() || bytes.len() as u64 > LIMIT {
        let _ = request.kill();
    }
    let status = request.wait().map_err(|err| err.to_string())?;
    read.map_err(|err| err.to_string())?;
    if !status.success() || bytes.len() as u64 > LIMIT {
        return Err("无法读取网络图片".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn image_version(
    app: AppHandle,
    document: String,
    href: String,
) -> Result<String, String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let actual = image_path(&app, &document, &href)?;
        let meta = actual.metadata().map_err(|err| err.to_string())?;
        let modified = meta.modified().map_err(|err| err.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(format!(
                "{:?}:{:?}:{}:{}:{}:{}:{}",
                actual,
                modified,
                meta.len(),
                meta.dev(),
                meta.ino(),
                meta.ctime(),
                meta.ctime_nsec()
            ))
        }
        #[cfg(not(unix))]
        Ok(format!(
            "{:?}:{:?}:{}:{:?}",
            actual,
            modified,
            meta.len(),
            meta.created().ok()
        ))
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn open_web_link(href: String) -> Result<(), String> {
    let url = tauri::Url::parse(&href).map_err(|err| err.to_string())?;
    if !matches!(url.scheme(), "https" | "http") || url.host().is_none() {
        return Err("expected an HTTP or HTTPS link".into());
    }
    tokio::task::spawn_blocking(move || open::that(url.as_str()).map_err(|err| err.to_string()))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn resolve_relative_preview(
    app: AppHandle,
    document: String,
    href: String,
) -> Result<PathBuf, String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let (relative, _) = relative_href(&href).ok_or("expected a relative path")?;
        let actual = attachment_file(&app, &parent(&document)?, Path::new(&relative))?;
        crate::workspace::prepare_preview_asset(&app, None, &actual)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub(crate) async fn open_relative_attachment(
    app: AppHandle,
    document: String,
    href: String,
) -> Result<Option<PathBuf>, String> {
    let document = selected_path(&app, document)?;
    tokio::task::spawn_blocking(move || {
        let (relative, _) = relative_href(&href).ok_or("expected a relative path")?;
        let actual = attachment_path(&app, &parent(&document)?, Path::new(&relative))?;
        if !actual.is_file() && !actual.is_dir() {
            return Err("expected a regular file or directory".into());
        }
        if actual.is_file() && app.fs_scope().is_allowed(&actual) {
            return Ok(Some(actual));
        }
        open::that(actual).map_err(|err| err.to_string())?;
        Ok(None)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[derive(Deserialize)]
pub(crate) struct Reference {
    pub(crate) href: String,
    pub(crate) image: bool,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct AssetCopy {
    source: String,
    name: String,
    hash: String,
}

#[derive(Serialize, Default)]
pub(crate) struct TransferPlan {
    pub(crate) rewrites: BTreeMap<String, String>,
    assets: Vec<AssetCopy>,
    pub(crate) source_hash: String,
}

pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(part),
        }
    }
    result
}

pub(crate) fn relative_link(base: &Path, target: &Path) -> Result<String, String> {
    let base: Vec<_> = base.components().collect();
    let target: Vec<_> = target.components().collect();
    let common = base.iter().zip(&target).take_while(|(a, b)| a == b).count();
    if common == 0 {
        return Err("a relative link cannot span these filesystem roots".into());
    }
    let mut parts = vec!["..".to_owned(); base.len() - common];
    for part in &target[common..] {
        let value = part.as_os_str().to_str().ok_or("invalid UTF-8 link path")?;
        parts.push(
            utf8_percent_encode(value, NON_ALPHANUMERIC)
                .to_string()
                .replace("%2D", "-")
                .replace("%2E", ".")
                .replace("%5F", "_"),
        );
    }
    Ok(if parts.is_empty() {
        "./".into()
    } else {
        parts.join("/")
    })
}

fn asset_type(ext: &str) -> &str {
    match ext {
        "jpeg" => "jpg",
        _ => ext,
    }
}

fn existing_assets(dir: &Path) -> Result<BTreeMap<(String, String), String>, String> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if !meta.is_dir() => return Err("目标 assets 不是普通目录".into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(err) => return Err(err.to_string()),
        _ => {}
    }
    let mut files = fs::read_dir(dir)
        .and_then(|entries| entries.collect::<io::Result<Vec<_>>>())
        .map_err(|err| err.to_string())?;
    files.sort_by_key(|entry| entry.file_name());
    let mut hashes = BTreeMap::new();
    for file in files {
        let Ok(name) = file.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') || !file.file_type().map_err(|err| err.to_string())?.is_file() {
            continue;
        }
        let path = file.path();
        let hash = copy_with_hash(checked_file(&path)?, io::sink())?;
        hashes
            .entry((hash, asset_type(&extension(&path)).to_owned()))
            .or_insert(name);
    }
    Ok(hashes)
}

pub(crate) fn plan_transfer(
    source: &Path,
    destination: &Path,
    refs: Vec<Reference>,
    find_attachment: impl Fn(&Path, &Path) -> Result<PathBuf, String>,
) -> Result<TransferPlan, String> {
    let from = parent(source)?;
    let to = parent(destination)?;
    let mut plan = TransferPlan {
        source_hash: copy_with_hash(checked_file(source)?, io::sink())?,
        ..TransferPlan::default()
    };
    let source_here = from.join(source.file_name().ok_or("missing source name")?);
    let destination_here = to.join(destination.file_name().ok_or("missing destination name")?);
    let mut copies = BTreeSet::new();
    let asset_dir = to.join("assets");
    let mut destination_assets = None;
    for reference in refs {
        let Some((relative, suffix)) = relative_href(&reference.href) else {
            continue;
        };
        let relative = Path::new(&relative);
        let candidate = normalize(&from.join(relative));
        if candidate == source_here {
            let rewritten = format!("{}{suffix}", relative_link(&to, &destination_here)?);
            if rewritten != reference.href {
                plan.rewrites.insert(reference.href, rewritten);
            }
            continue;
        }
        if from == to {
            continue;
        }
        let is_asset = reference.image
            || (!candidate.is_dir()
                && (candidate
                    .strip_prefix(&from)
                    .is_ok_and(|path| path.starts_with("assets"))
                    || (!document_name(relative) && candidate.is_file())));
        let rewritten = if is_asset {
            let actual = find_attachment(&from, relative)?;
            let hash = copy_with_hash(checked_file(&actual)?, io::sink())?;
            let ext = extension(relative);
            if destination_assets.is_none() {
                destination_assets = Some(existing_assets(&asset_dir)?);
            }
            let index = destination_assets.as_mut().unwrap();
            let name = index
                .entry((hash.clone(), asset_type(&ext).to_owned()))
                .or_insert_with(|| hash_name(&hash, &ext))
                .clone();
            if copies.insert(name.clone()) {
                plan.assets.push(AssetCopy {
                    source: relative
                        .to_str()
                        .ok_or("invalid attachment path")?
                        .to_owned(),
                    name: name.clone(),
                    hash,
                });
            }
            format!("{}{suffix}", relative_link(&to, &asset_dir.join(name))?)
        } else {
            format!("{}{suffix}", relative_link(&to, &candidate)?)
        };
        if rewritten != reference.href {
            plan.rewrites.insert(reference.href, rewritten);
        }
    }
    Ok(plan)
}

#[tauri::command]
pub(crate) async fn plan_document_transfer(
    app: AppHandle,
    source: String,
    destination: String,
    refs: Vec<Reference>,
) -> Result<TransferPlan, String> {
    let source = selected_path(&app, source)?;
    let destination = selected_path(&app, destination)?;
    tokio::task::spawn_blocking(move || {
        plan_transfer(&source, &destination, refs, |base, path| {
            attachment_file(&app, base, path)
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

fn commit_transfer(
    source: &Path,
    destination: &Path,
    content: &str,
    plan: TransferPlan,
    move_original: bool,
    find_attachment: impl Fn(&Path, &Path) -> Result<PathBuf, String>,
) -> Result<(), String> {
    let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
    commit_transfer_locked(
        source,
        destination,
        content,
        plan,
        move_original,
        find_attachment,
    )
}

pub(crate) fn commit_transfer_locked(
    source: &Path,
    destination: &Path,
    content: &str,
    plan: TransferPlan,
    move_original: bool,
    find_attachment: impl Fn(&Path, &Path) -> Result<PathBuf, String>,
) -> Result<(), String> {
    if !document_name(destination) {
        return Err("choose a Markdown destination".into());
    }
    if fs::symlink_metadata(destination).is_ok() {
        return Err("a document already exists at the destination".into());
    }
    let source_parent = parent(source)?;
    let destination_parent = parent(destination)?;
    let mut created = Vec::new();
    let mut created_assets = None;
    let result = (|| {
        if !plan.assets.is_empty() {
            let (assets, new) = asset_directory(&destination_parent)?;
            if new {
                created_assets = Some(assets.clone());
            }
            for copy in plan.assets {
                let path = Path::new(&copy.source);
                let mut name = Path::new(&copy.name).components();
                if copy.hash.len() != 64
                    || !copy.hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                    || !matches!(
                        (name.next(), name.next()),
                        (Some(Component::Normal(_)), None)
                    )
                    || path.is_absolute()
                {
                    return Err("invalid attachment transfer".into());
                }
                let actual = find_attachment(&source_parent, path)?;
                let ext = extension(path);
                let target = assets.join(&copy.name);
                if copy.name != hash_name(&copy.hash, &ext) {
                    if !fs::symlink_metadata(&target).is_ok_and(|meta| meta.is_file())
                        || asset_type(&extension(&target)) != asset_type(&ext)
                        || copy_with_hash(checked_file(&target)?, io::sink())? != copy.hash
                        || copy_with_hash(checked_file(&actual)?, io::sink())? != copy.hash
                    {
                        return Err("目标附件已变化，请重试移动".into());
                    }
                    continue;
                }
                let mut staged =
                    tempfile::NamedTempFile::new_in(&assets).map_err(|err| err.to_string())?;
                if copy_with_hash(checked_file(&actual)?, &mut staged)? != copy.hash {
                    return Err(
                        "the attachment changed while the document was being transferred".into(),
                    );
                }
                if persist_asset(staged, &target, &copy.hash)? {
                    created.push(target);
                }
            }
        }
        let mut staged =
            tempfile::NamedTempFile::new_in(&destination_parent).map_err(|err| err.to_string())?;
        staged
            .write_all(content.as_bytes())
            .map_err(|err| err.to_string())?;
        staged
            .as_file()
            .set_permissions(
                fs::metadata(source)
                    .map_err(|err| err.to_string())?
                    .permissions(),
            )
            .map_err(|err| err.to_string())?;
        staged.as_file().sync_all().map_err(|err| err.to_string())?;
        staged
            .persist_noclobber(destination)
            .map_err(|err| err.to_string())?;
        created.push(destination.to_owned());
        if move_original {
            if copy_with_hash(checked_file(source)?, io::sink())? != plan.source_hash {
                return Err("the source document changed while it was being moved".into());
            }
            fs::remove_file(source).map_err(|err| err.to_string())?;
        }
        Ok(())
    })();
    if result.is_err() {
        for path in created.into_iter().rev() {
            let _ = fs::remove_file(path);
        }
        if let Some(assets) = created_assets {
            let _ = fs::remove_dir(assets);
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn transfer_document(
    app: AppHandle,
    source: String,
    destination: String,
    content: String,
    assets: Vec<AssetCopy>,
    source_hash: String,
    move_original: bool,
) -> Result<(), String> {
    let source = selected_path(&app, source)?;
    let destination = selected_path(&app, destination)?;
    let plan = TransferPlan {
        assets,
        source_hash,
        ..TransferPlan::default()
    };
    tokio::task::spawn_blocking(move || {
        commit_transfer(
            &source,
            &destination,
            &content,
            plan,
            move_original,
            |base, path| attachment_file(&app, base, path),
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find_asset(base: &Path, path: &Path) -> Result<PathBuf, String> {
        base.join(path)
            .canonicalize()
            .map_err(|err| err.to_string())
    }

    #[test]
    #[ignore = "the per-document image limit is paused (ENFORCE_DOCUMENT_LIMIT)"]
    fn budget_counts_only_new_images_and_rejects_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        let first = import(dir.path(), b"same".as_slice(), "pic.png").unwrap();
        let mut budget = ImageBudget {
            paths: [dir.path().join(&first.href)].into_iter().collect(),
            bytes: crate::md_images::DOCUMENT_LIMIT,
        };
        assert_eq!(
            store(
                dir.path(),
                b"same".as_slice(),
                "copy.png",
                Some(&mut budget)
            )
            .unwrap()
            .href,
            first.href
        );
        assert!(store(dir.path(), b"new".as_slice(), "new.png", Some(&mut budget)).is_err());
        assert_eq!(fs::read_dir(dir.path().join("assets")).unwrap().count(), 1);
    }

    #[test]
    fn document_image_total_is_not_limited_while_paused() {
        let dir = tempfile::tempdir().unwrap();
        let mut budget = ImageBudget {
            paths: Default::default(),
            bytes: crate::md_images::DOCUMENT_LIMIT,
        };
        assert!(store(dir.path(), b"new".as_slice(), "new.png", Some(&mut budget)).is_ok());
    }

    #[test]
    fn deduplicates_imported_assets() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let first = import(base, b"one".as_slice(), "foo.PNG").unwrap();
        let same = import(base, b"one".as_slice(), "another.png").unwrap();
        let second = import(base, b"two".as_slice(), "foo.png").unwrap();
        assert_eq!(first.href, same.href);
        assert_ne!(first.href, second.href);
        assert_eq!(first.href.len(), "assets/".len() + 12 + ".png".len());
        assert!(first.image);
    }

    #[test]
    fn keeps_animated_images_as_inline_assets() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"original image bytes";
        for ext in ["GIF", "WebP", "APNG"] {
            let asset = import(dir.path(), bytes.as_slice(), &format!("animation.{ext}")).unwrap();
            assert!(asset.image);
            assert!(asset
                .href
                .ends_with(&format!(".{}", ext.to_ascii_lowercase())));
            assert_eq!(fs::read(dir.path().join(&asset.href)).unwrap(), bytes);
        }
    }

    #[test]
    fn move_copies_the_bytes_and_rebases_document_links() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("from");
        let to = dir.path().join("to");
        fs::create_dir(&from).unwrap();
        fs::create_dir(&to).unwrap();
        let source = from.join("Note.md");
        let dest = to.join("Renamed.md");
        fs::write(&source, "original").unwrap();
        let asset = import(&from, b"attachment".as_slice(), "data.pdf").unwrap();
        let refs = vec![
            Reference {
                href: asset.href.clone(),
                image: false,
            },
            Reference {
                href: "Other%20doc.md#heading".into(),
                image: false,
            },
        ];
        let plan = plan_transfer(&source, &dest, refs, find_asset).unwrap();
        assert_eq!(
            plan.rewrites["Other%20doc.md#heading"],
            "../from/Other%20doc.md#heading"
        );
        commit_transfer(
            &source,
            &dest,
            &format!("[Data]({})", asset.href),
            plan,
            true,
            find_asset,
        )
        .unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(to.join(&asset.href)).unwrap(), b"attachment");
        assert!(from.join(&asset.href).exists());
    }

    #[test]
    fn document_conflict_leaves_the_source_and_destination_intact() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Source.md");
        let dest = dir.path().join("Existing.md");
        fs::write(&source, "source").unwrap();
        fs::write(&dest, "existing").unwrap();
        let plan = plan_transfer(&source, &dest, Vec::new(), find_asset).unwrap();
        assert!(commit_transfer(&source, &dest, "new", plan, true, find_asset).is_err());
        assert_eq!(fs::read_to_string(source).unwrap(), "source");
        assert_eq!(fs::read_to_string(dest).unwrap(), "existing");
    }

    #[test]
    fn rolls_back_a_move_if_the_source_changes_after_planning() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("from");
        let to = dir.path().join("to");
        fs::create_dir(&from).unwrap();
        fs::create_dir(&to).unwrap();
        let source = from.join("Original.md");
        let dest = to.join("Moved.md");
        fs::write(&source, "first version").unwrap();
        let asset = import(&from, b"keep me".as_slice(), "photo.png").unwrap();
        let plan = plan_transfer(
            &source,
            &dest,
            vec![Reference {
                href: asset.href.clone(),
                image: true,
            }],
            find_asset,
        )
        .unwrap();
        fs::write(&source, "external edit").unwrap();

        assert!(commit_transfer(&source, &dest, "stale", plan, true, find_asset).is_err());
        assert_eq!(fs::read_to_string(source).unwrap(), "external edit");
        assert!(from.join(&asset.href).exists());
        assert!(!to.join(&asset.href).exists());
        assert!(!dest.exists());
        assert!(!to.join("assets").exists());
    }
}

#[derive(Serialize)]
pub(crate) struct VideoAttachment {
    animated: bool,
    href: String,
    name: String,
    poster: Option<String>,
}

#[derive(Default)]
pub(crate) struct MediaJobs(pub(crate) Mutex<BTreeMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>>);

#[derive(Clone, Serialize)]
pub(crate) struct DownloadProgress {
    bytes: u64,
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<(usize, usize)>,
}

struct DownloadTask {
    network: std::sync::OnceLock<crate::ai_network::Network>,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    updates: tauri::ipc::Channel<DownloadProgress>,
    parts: Option<PathBuf>,
}

/// Unfinished downloads. They are in the cache, where the system may remove them, too.
fn unfinished(app: &AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    Some(app.path().app_cache_dir().ok()?.join("unfinished-videos"))
}

/// Lets go of downloads that were not taken up again for three days.
pub(crate) fn tidy_unfinished(app: &AppHandle) {
    if let Some(parts) = unfinished(app) {
        std::thread::spawn(move || onebox_video::tidy_parts(&parts, std::time::Duration::from_secs(3 * 86400)));
    }
}

impl DownloadTask {
    fn destination(&self, document: &Path) -> Result<PathBuf, String> {
        if self.cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("已取消".into());
        }
        if !document.is_file() {
            return Err("原文档已移动或删除，请在目标文档重试".into());
        }
        parent(document)
    }
}

impl onebox_video::Task for DownloadTask {
    fn parts(&self) -> Option<&Path> {
        self.parts.as_deref()
    }
    fn x_proxy(&self) -> Option<(&str, &str)> {
        self.network
            .get_or_init(crate::ai_network::Network::resolve)
            .https_proxy()
    }
    fn cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn progress(&self, bytes: u64, total: Option<u64>) {
        let _ = self.updates.send(DownloadProgress {
            bytes,
            total,
            step: None,
        });
    }
    fn step(&self, done: usize, total: usize) {
        let _ = self.updates.send(DownloadProgress {
            bytes: 0,
            total: None,
            step: Some((done, total)),
        });
    }
}

fn video_thumbnail(base: &Path, video: &Path) -> Option<Attachment> {
    #[cfg(target_os = "macos")]
    {
        let dir = tempfile::tempdir().ok()?;
        let status = std::process::Command::new("/usr/bin/qlmanage")
            .args(["-t", "-s", "640", "-o"])
            .arg(dir.path())
            .arg(video)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .ok()?;
        if !status.success() {
            return None;
        }
        let png = fs::read_dir(dir.path())
            .ok()?
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|ext| ext == "png"))?;
        import(base, checked_file(&png).ok()?, "cover.png").ok()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (base, video);
        None
    }
}

pub(crate) struct ConvertTask {
    pub(crate) cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub(crate) updates: tauri::ipc::Channel<f64>,
}

impl crate::convert::Job for ConvertTask {
    fn cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn progress(&self, fraction: f64) {
        let _ = self.updates.send(fraction);
    }
}

/// Imports a local video. MP4, MOV and WebM are stored as they are; other formats (MKV, AVI,
/// FLV, WMV, ...) are converted to MP4 first, reporting progress as a 0–1 fraction.
#[tauri::command]
pub(crate) async fn import_video(
    app: AppHandle,
    document: String,
    source: String,
    id: String,
    updates: tauri::ipc::Channel<f64>,
) -> Result<VideoAttachment, String> {
    use tauri::Manager;
    let document = selected_path(&app, document)?;
    let source = selected_path(&app, source)?;
    let jobs = app.state::<MediaJobs>();
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut active = jobs.0.lock().map_err(|e| e.to_string())?;
        if active.contains_key(&id) {
            return Err("任务已存在".into());
        }
        active.insert(id.clone(), cancelled.clone());
    }
    let result = tokio::task::spawn_blocking(move || {
        let _sealing = crate::vault::sealing_for(&document);
        let base = parent(&document)?;
        let mut input = checked_file(&source)?;
        let mut prefix = Vec::new();
        (&mut input)
            .take(512)
            .read_to_end(&mut prefix)
            .map_err(|e| e.to_string())?;
        let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
        let attachment = if let Some(ext) = onebox_video::video_extension(&prefix) {
            std::io::Seek::rewind(&mut input).map_err(|e| e.to_string())?;
            import(&base, input, &format!("video.{ext}"))?
        } else {
            drop(input);
            let converted = scratch.path().join("video.mp4");
            crate::convert::to_mp4(&source, &converted, &ConvertTask { cancelled, updates })?;
            if !document.is_file() {
                return Err("原文档已移动或删除，请在目标文档重试".into());
            }
            import(&base, checked_file(&converted)?, "video.mp4")?
        };
        let poster = video_thumbnail(&base, &base.join(&attachment.href)).map(|v| v.href);
        Ok(VideoAttachment {
            animated: false,
            href: attachment.href,
            name: source
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            poster,
        })
    })
    .await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_media_import(app: AppHandle, id: String) {
    use tauri::Manager;
    if let Ok(jobs) = app.state::<MediaJobs>().0.lock() {
        if let Some(cancel) = jobs.get(&id) {
            cancel.store(true, std::sync::atomic::Ordering::Relaxed)
        }
    };
}

#[tauri::command]
pub(crate) async fn download_video(
    app: AppHandle,
    document: String,
    text: String,
    side: Option<u64>,
    id: String,
    updates: tauri::ipc::Channel<DownloadProgress>,
) -> Result<VideoAttachment, String> {
    let session = app.clone();
    download_media(
        app,
        document,
        id,
        updates,
        move |document, scratch, task| {
            let media = with_x_session(&session, &text, task, || onebox_video::download_sized(&text, side, scratch, task))?;
            let joined = match &media.audio {
                Some(audio) => {
                    let path = scratch.join("joined.mp4");
                    crate::convert::join(media.video.path(), audio.path(), &path)?;
                    Some(checked_file(&path)?)
                }
                None => None,
            };
            let base = task.destination(document)?;
            let attachment = match joined {
                Some(file) => import(&base, file, "video.mp4")?,
                None => import(&base, media.video, &format!("video.{}", media.extension))?,
            };
            let poster = media
                .cover
                .and_then(|(file, ext)| {
                    let cut = scratch.join("cover.jpg");
                    if media.cover_padded && crate::convert::unpad(file.path(), &cut) {
                        return import(&base, checked_file(&cut).ok()?, "cover.jpg").ok();
                    }
                    import(&base, file, &format!("cover.{ext}")).ok()
                })
                .or_else(|| {
                    let picture = scratch.join("frame.jpg");
                    crate::convert::frame(&base.join(&attachment.href), &picture).then_some(())?;
                    import(&base, checked_file(&picture).ok()?, "cover.jpg").ok()
                })
                .or_else(|| video_thumbnail(&base, &base.join(&attachment.href)))
                .map(|v| v.href);
            Ok(VideoAttachment {
                animated: media.animated_gif,
                href: attachment.href,
                name: media.title,
                poster,
            })
        },
    )
    .await
}

#[tauri::command]
pub(crate) async fn download_images(
    app: AppHandle,
    document: String,
    text: String,
    id: String,
    references: ImageReferences,
    updates: tauri::ipc::Channel<DownloadProgress>,
) -> Result<Vec<Attachment>, String> {
    let scoped_app = app.clone();
    download_media(
        app,
        document,
        id,
        updates,
        move |document, scratch, task| {
            let images = with_x_session(&scoped_app, &text, task, || onebox_video::images::download(&text, scratch, task))?;
            let base = task.destination(document)?;
            let mut budget = ImageBudget::load(&scoped_app, &base, references);
            let staged = images
                .into_iter()
                .map(|image| stage_attachment(&base, image.file, &image.name, Some(&mut budget)))
                .collect::<Result<Vec<_>, _>>()?;
            let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
            staged.into_iter().map(StagedAttachment::persist).collect()
        },
    )
    .await
}

#[derive(Default)]
struct MediaProbe(std::sync::OnceLock<crate::ai_network::Network>);

impl onebox_video::Task for MediaProbe {
    fn x_proxy(&self) -> Option<(&str, &str)> {
        self.0.get_or_init(crate::ai_network::Network::resolve).https_proxy()
    }
    fn cancelled(&self) -> bool {
        false
    }
    fn progress(&self, _: u64, _: Option<u64>) {}
}

#[tauri::command]
pub(crate) async fn public_x_post(app: AppHandle, link: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let task = MediaProbe::default();
        with_x_session(&app, &link, &task, || onebox_video::public_x_post(&link, &task))
    })
        .await.map_err(|e| e.to_string())?
}

/// Who wrote a post on X. FxTwitter is asked first. Only with `session`, and only if FxTwitter
/// does not know, the post is opened in the reader's own session.
#[tauri::command]
pub(crate) async fn x_author(app: AppHandle, id: String, article: bool, session: bool) -> Result<String, String> {
    // The number becomes part of an address.
    let number: u64 = id.parse().map_err(|_| "x-author")?;
    if article {
        return crate::browser::x_article_author(&app, number).await;
    }
    tokio::task::spawn_blocking(move || {
        let id = number.to_string();
        let post = if session {
            let public = { let id = id.clone(); move |lookup: &Lookup| onebox_video::x_lookup(&id, lookup) };
            find_x(&app, &format!("https://x.com/i/status/{id}"), &id, false, &MediaProbe::default(), public, Ok)?
        } else {
            onebox_video::x_lookup(&id, &MediaProbe::default())?
        };
        post["user"]["screen_name"].as_str().filter(|name| *name != "i" && !name.is_empty()).map(str::to_owned).ok_or_else(|| "x-author".into())
    })
        .await.map_err(|e| e.to_string())?
}

struct Lookup {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    probe: MediaProbe,
}

impl onebox_video::Task for Lookup {
    fn x_proxy(&self) -> Option<(&str, &str)> {
        self.probe.x_proxy()
    }
    fn cancelled(&self) -> bool {
        self.stop.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn progress(&self, _: u64, _: Option<u64>) {}
}

/// A public post answers in a fraction of this. One that X hides from signed-out
/// visitors, such as a sensitive one, takes FxTwitter several seconds to refuse.
const PUBLIC_HEAD_START: std::time::Duration = std::time::Duration::from_millis(200);

/// Ask FxTwitter first. If it has no quick answer, also open that one post in the
/// reader's own session, and take whichever finds it.
fn find_x<T: Send + 'static>(app: &AppHandle, link: &str, id: &str, article: bool, task: &dyn onebox_video::Task,
    public: impl FnOnce(&Lookup) -> Result<T, String> + Send + 'static,
    session: impl FnOnce(serde_json::Value) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    use std::sync::{atomic::{AtomicBool, Ordering::Relaxed}, mpsc, Arc};
    use std::time::{Duration, Instant};
    let stop = Arc::new(AtomicBool::new(false));
    let missed = Arc::new(AtomicBool::new(false));
    let (send, results) = mpsc::channel();
    {
        let (send, missed) = (send.clone(), missed.clone());
        let lookup = Lookup { stop: stop.clone(), probe: MediaProbe::default() };
        std::thread::spawn(move || {
            let result = public(&lookup);
            missed.store(result.is_err(), Relaxed);
            let _ = send.send((false, result.map(Some)));
        });
    }
    {
        let (app, page, stop) = (app.clone(), onebox_video::x_post_page(link, id), stop.clone());
        tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            while started.elapsed() < PUBLIC_HEAD_START && !missed.load(Relaxed) && !stop.load(Relaxed) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            if !stop.load(Relaxed) {
                let post = crate::browser::x_post(&app, &page, article, &stop).await;
                let _ = send.send((true, post.and_then(|post| post.map(session).transpose())));
            }
        });
    }
    let (mut public_error, mut session_error) = (None, None);
    let mut patience = None;
    let found = loop {
        if task.cancelled() { break Err("已取消".into()) }
        match results.recv_timeout(Duration::from_millis(50)) {
            Ok((_, Ok(Some(found)))) => break Ok(found),
            Ok((false, result)) => public_error = result.err(),
            Ok((true, result)) => {
                session_error = result.err();
                // FxTwitter may still know a post that this account cannot open.
                patience = Some(Instant::now() + Duration::from_secs(4));
            }
            Err(mpsc::RecvTimeoutError::Timeout) if patience.is_none_or(|end| Instant::now() < end) => {}
            Err(_) => break Err(session_error.or(public_error).unwrap_or_else(|| "无法读取这条公开 X 帖子".into())),
        }
    };
    stop.store(true, Relaxed);
    found
}

/// Runs an operation on a link, reading the post first when it is one on X.
pub(crate) fn with_x_session<T>(app: &AppHandle, link: &str, task: &dyn onebox_video::Task,
    run: impl Fn() -> Result<T, String>) -> Result<T, String> {
    let Some(id) = onebox_video::x_post_id(link) else { return run() };
    if !onebox_video::x_post_supplied(&id) {
        let public = { let id = id.clone(); move |lookup: &Lookup| onebox_video::x_lookup(&id, lookup) };
        onebox_video::supply_x_post(&id, find_x(app, link, &id, false, task, public, Ok)?)?;
    }
    // Reading the post again does not help when its media server cannot be reached.
    run().inspect_err(|error| if !onebox_video::unreachable(error) { onebox_video::forget_x_post(&id) })
}

#[tauri::command]
pub(crate) async fn x_playback(app: AppHandle, link: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let task = MediaProbe::default();
        with_x_session(&app, &link, &task, || onebox_video::x_playback(&link, &task))
    })
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn video_cover(app: AppHandle, text: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let task = MediaProbe::default();
        with_x_session(&app, &text, &task, || onebox_video::video_cover(&text, &task))
    })
        .await
        .map_err(|e| e.to_string())?
}

/// The sizes a YouTube video can be downloaded in.
#[tauri::command]
pub(crate) async fn video_choices(text: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || onebox_video::video_choices(&text, &MediaProbe::default()))
        .await
        .map_err(|e| e.to_string())?
}

/// Counts the photos of an X post so the picker can offer "this one" or "all of them".
#[tauri::command]
pub(crate) async fn x_post_photos(app: AppHandle, text: String) -> Result<Option<serde_json::Value>, String> {
    tokio::task::spawn_blocking(move || {
        let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
        let task = MediaProbe::default();
        let info = with_x_session(&app, &text, &task, || onebox_video::images::post_photo_count(&text, scratch.path(), &task))?;
        Ok(info.map(|p| serde_json::json!({"total": p.total, "selected": p.selected, "thumbnail": p.thumbnail, "initialIndex": p.initial_index})))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reads a public X Article and saves its images beside the document.
/// Images are staged first and persisted together, so a failure leaves no files.
#[tauri::command]
pub(crate) async fn download_x_article(
    app: AppHandle,
    document: String,
    text: String,
    id: String,
    references: ImageReferences,
    updates: tauri::ipc::Channel<DownloadProgress>,
) -> Result<serde_json::Value, String> {
    let scoped_app = app.clone();
    download_media(
        app,
        document,
        id,
        updates,
        move |document, scratch, task| {
            let id = onebox_video::article::post_id(&text)?;
            let (public, session) = (text.clone(), text.clone());
            let source = find_x(&scoped_app, &text, &id, true, task,
                move |lookup| onebox_video::article::public_source(&public, lookup),
                move |post| onebox_video::article::session_source(&session, &post),
            ).map_err(|error| if error.trim_start_matches("X ") == "未返回文章正文" {
                "未能读取公开 X 文章或长帖，请检查链接或插入原始链接".into()
            } else { error })?;
            let mut article = onebox_video::article::download(&text, source, scratch, task)?;
            let base = task.destination(document)?;
            let mut budget = ImageBudget::load(&scoped_app, &base, references);
            let staged = std::mem::take(&mut article.images)
                .into_iter()
                .map(|image| stage_attachment(&base, image.file, &image.name, Some(&mut budget)))
                .collect::<Result<Vec<_>, _>>()?;
            let _locked = FILE_OPERATION.lock().map_err(|err| err.to_string())?;
            let hrefs = staged
                .into_iter()
                .map(|staged| staged.persist().map(|saved| saved.href))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(article.to_json(&hrefs))
        },
    )
    .await
}

async fn download_media<T: Send + 'static>(
    app: AppHandle,
    document: String,
    id: String,
    updates: tauri::ipc::Channel<DownloadProgress>,
    download: impl FnOnce(&Path, &Path, &DownloadTask) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    use tauri::Manager;
    let document = selected_path(&app, document)?;
    let jobs = app.state::<MediaJobs>();
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut active = jobs.0.lock().map_err(|e| e.to_string())?;
        if active.contains_key(&id) {
            return Err("任务已存在".into());
        }
        active.insert(id.clone(), cancelled.clone());
    }
    let parts = unfinished(&app);
    let result = tokio::task::spawn_blocking(move || {
        let task = DownloadTask {
            parts,
            cancelled,
            updates,
            network: Default::default(),
        };
        let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
        let _sealing = crate::vault::sealing_for(&document);
        download(&document, scratch.path(), &task)
    })
    .await;
    jobs.0.lock().map_err(|e| e.to_string())?.remove(&id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn video_asset_path(
    app: AppHandle,
    document: String,
    href: String,
) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = parent(&selected_path(&app, document)?)?;
    let (relative, _) = relative_href(&href).ok_or("无效的视频附件地址")?;
    let actual = attachment_path(&app, &base, Path::new(&relative))?;
    let ext = extension(&actual);
    if !actual.is_file()
        || !(native_video_extension(&ext) || matches!(ext.as_str(), "jpg" | "jpeg" | "png"))
    {
        return Err("视频或封面文件不可用".into());
    }
    app.asset_protocol_scope()
        .allow_file(&actual)
        .map_err(|e| e.to_string())?;
    Ok(actual)
}
