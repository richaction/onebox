//! Notes that only the reader can read. A note `a.md` becomes `a.md.age` and its pictures `b.png.age`, in the public
//! age format. They are encrypted to a key made at random; the key itself is encrypted twice, with the password and
//! with a recovery code, and lies as a text file in every workspace folder, so that it is wherever the notes are.
//! Nothing decrypted is ever written to the disk. A search index over these notes exists in memory only, and what
//! answers questions with AI does not know it.
use crate::{
    attachments::{document_name, normalize, relative_href},
    fs::write_bytes,
    knowledge, workspace,
    workspace_links::links,
};
use age::{secrecy::{ExposeSecret, SecretString}, pq::{Identity, Recipient}};
use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};
use tauri::{AppHandle, Manager};

/// The page asks for the password when it sees this.
pub(crate) const LOCKED: &str = "vault-locked";
const KEY_NAME: &str = "Onebox 密码箱钥匙";
const BEGIN: &str = "-----BEGIN AGE ENCRYPTED FILE-----";
const END: &str = "-----END AGE ENCRYPTED FILE-----";
const SHORTEST: usize = 8;
#[cfg(not(test))]
const WORK: u8 = 18;
#[cfg(test)]
const WORK: u8 = 4;

#[derive(Default)]
struct State {
    open: Vec<Identity>,
    /// Stays after locking: what is still to be saved can be encrypted without the key.
    recipient: Option<Recipient>,
    index: Option<Connection>,
    /// Counts the times it was opened, so that a watcher of an earlier time ends.
    turn: u64,
}

static STATE: Mutex<State> = Mutex::new(State { open: Vec::new(), recipient: None, index: None, turn: 0 });

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn locked() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, LOCKED)
}

/// Whether an error means that the password is needed.
pub(crate) fn needs_password(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied && error.to_string() == LOCKED
}

pub(crate) fn sealed(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("age"))
}

pub(crate) fn sealed_note(path: &Path) -> bool {
    sealed(path) && document_name(&plain(path))
}

/// A Markdown note, whether it is encrypted or not.
pub(crate) fn note(path: &Path) -> bool {
    document_name(path) || sealed_note(path)
}

/// The name without `.age`.
pub(crate) fn plain(path: &Path) -> PathBuf {
    if sealed(path) { path.with_extension("") } else { path.to_owned() }
}

pub(crate) fn with_seal(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".age");
    name.into()
}

/// Stem and extension, where `.md.age` is one extension.
pub(crate) fn split_name(path: &Path) -> (String, String) {
    let inner = if sealed_note(path) { plain(path) } else { path.to_owned() };
    let stem = inner.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    let mut ext = inner.extension().map(|ext| format!(".{}", ext.to_string_lossy())).unwrap_or_default();
    if inner != path {
        ext.push_str(".age");
    }
    (stem, ext)
}

pub(crate) fn key_file(name: &str) -> bool {
    name.starts_with(KEY_NAME) && name.ends_with(".txt")
}

fn seal(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let state = state();
    let recipient = state.recipient.as_ref().ok_or_else(locked)?;
    age::encrypt(recipient, bytes).map_err(io::Error::other)
}

fn unseal(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let open = state().open.clone();
    for identity in &open {
        match age::decrypt(identity, bytes) {
            Ok(plain) => return Ok(plain),
            Err(age::DecryptError::NoMatchingKeys) => {}
            Err(error) => return Err(io::Error::new(io::ErrorKind::InvalidData, format!("加密文件已损坏：{error}"))),
        }
    }
    // Closed, or encrypted with another key whose password was not given yet.
    Err(locked())
}

/// The content of a file, decrypted if it has to be.
pub(crate) fn read(path: &Path) -> io::Result<Vec<u8>> {
    let bytes = fs::read(path)?;
    if sealed(path) { unseal(&bytes) } else { Ok(bytes) }
}

pub(crate) fn read_text(path: &Path) -> io::Result<String> {
    String::from_utf8(read(path)?).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// The text of a note, and the bytes it lies in, which tell one version from another.
pub(crate) fn open_text(path: &Path) -> io::Result<(String, Vec<u8>)> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "expected a file"));
    }
    let bytes = fs::read(path)?;
    let text = if sealed(path) { unseal(&bytes)? } else { bytes.clone() };
    Ok((String::from_utf8(text).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?, bytes))
}

/// What has to be written for a text to be in this file.
pub(crate) fn encode(path: &Path, text: &str) -> io::Result<Vec<u8>> {
    if sealed(path) { seal(text.as_bytes()) } else { Ok(text.as_bytes().to_vec()) }
}

pub(crate) fn write_text(path: &Path, text: &str) -> io::Result<()> {
    write_bytes(path, &encode(path, text)?)
}

thread_local!(static SEALING: Cell<bool> = const { Cell::new(false) });

/// While it lives, pictures stored by this thread are encrypted, because they are for an encrypted note.
pub(crate) struct Sealing(bool);

pub(crate) fn sealing_for(document: &Path) -> Sealing {
    Sealing(SEALING.replace(sealed_note(document)))
}

impl Drop for Sealing {
    fn drop(&mut self) {
        SEALING.set(self.0);
    }
}

pub(crate) fn sealing() -> bool {
    SEALING.get()
}

pub(crate) fn seal_picture(bytes: &[u8]) -> Result<Vec<u8>, String> {
    seal(bytes).map_err(|error| error.to_string())
}

// ---- The key ----

struct KeyFile {
    id: String,
    password: String,
    recovery: String,
}

impl KeyFile {
    fn parse(text: &str) -> Option<Self> {
        let id = text.lines().find_map(|line| line.trim().strip_prefix("age1").map(|rest| format!("age1{rest}")))?;
        let mut blocks = text.split(BEGIN).skip(1).filter_map(|part| Some(format!("{BEGIN}{}{END}\n", part.split_once(END)?.0)));
        Some(Self { id, password: blocks.next()?, recovery: blocks.next()? })
    }

    fn name(&self) -> String {
        format!("{KEY_NAME} {}.txt", &self.id[self.id.len() - 6..])
    }

    fn text(&self) -> String {
        format!("请不要删除或改动这个文件。没有它，加密的笔记就再也打不开。
它可以随网盘同步：不知道密码的人拿到它也没有用。

不用 Onebox 时，可以用免费的 age 工具（https://age-encryption.org）打开加密的笔记：
1. 把下面任意一段存成 key.age，连同 BEGIN 和 END 两行。
2. age -d -o key.txt key.age，第一段输入密码，第二段输入恢复码（大写，带横线）。
3. age -d -i key.txt -o 笔记.md 笔记.md.age
4. 用完后删除 key.txt。

{}

用密码打开：
{}
用恢复码打开：
{}", self.id, self.password, self.recovery)
    }
}

fn wrap(identity: &Identity, secret: &str) -> io::Result<String> {
    let mut recipient = age::scrypt::Recipient::new(SecretString::from(secret.to_owned()));
    recipient.set_work_factor(WORK);
    age::encrypt_and_armor(&recipient, identity.to_string().expose_secret().as_bytes()).map_err(io::Error::other)
}

fn unwrap_key(block: &str, secret: &str) -> Option<Identity> {
    let mut identity = age::scrypt::Identity::new(SecretString::from(secret.to_owned()));
    // It may have been made on a faster computer.
    identity.set_max_work_factor(22);
    let text = age::decrypt(&identity, block.as_bytes()).ok()?;
    std::str::from_utf8(&text).ok()?.trim().parse().ok()
}

/// As it is written on paper, whatever way it was typed.
fn recovery_code(typed: &str) -> Option<String> {
    let letters: Vec<char> = typed.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect();
    (letters.len() == 24).then(|| letters.chunks(4).map(|part| part.iter().collect::<String>()).collect::<Vec<_>>().join("-"))
}

fn new_recovery_code() -> String {
    // No I, O, 0 or 1, which look alike on paper.
    const LETTERS: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    // Another key made at random is as good a source as any.
    let random = Sha256::digest(Identity::generate().to_string().expose_secret().as_bytes());
    let typed: String = random.iter().take(24).map(|byte| LETTERS[usize::from(*byte & 31)] as char).collect();
    recovery_code(&typed).unwrap()
}

/// Where the keys lie: the data of the app, and every workspace folder.
struct Places {
    data: PathBuf,
    roots: Vec<PathBuf>,
}

impl Places {
    fn of(app: &AppHandle) -> Result<Self, String> {
        Ok(Self { data: app.path().app_data_dir().map_err(|e| e.to_string())?.join("vault"), roots: workspace::roots(app)? })
    }

    fn all(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.data).chain(&self.roots)
    }

    /// All keys. The same one can lie in several places, with an older password in one that was not synced yet.
    fn keys(&self) -> Vec<KeyFile> {
        let mut found: Vec<KeyFile> = Vec::new();
        for folder in self.all() {
            let mut names: Vec<_> = fs::read_dir(folder).into_iter().flatten().flatten()
                .filter(|entry| entry.file_name().to_str().is_some_and(key_file)).map(|entry| entry.path()).collect();
            names.sort();
            for path in names {
                if let Some(key) = fs::read_to_string(path).ok().as_deref().and_then(KeyFile::parse) {
                    if !found.iter().any(|known| known.id == key.id && known.password == key.password) { found.push(key) }
                }
            }
        }
        found
    }

    // Only trust a key after creating it here or verifying its private half. A synced
    // workspace alone must never be able to select the recipient of a new note.
    fn remember(&self, key: &KeyFile) {
        let _ = write_bytes(&self.data.join("verified-recipient"), &Sha256::digest(key.text().as_bytes()));
    }

    fn verified_recipient(&self, keys: &[KeyFile]) -> Option<Recipient> {
        let [key] = keys else { return None };
        let fingerprint = fs::read(self.data.join("verified-recipient")).ok()?;
        let text = key.text();
        if fingerprint != Sha256::digest(text.as_bytes()).as_slice() { return None }
        let recipient = key.id.parse().ok()?;
        if fs::read_to_string(self.data.join(key.name())).ok()? != text { return None }
        Some(recipient)
    }

    fn keep(&self, key: &KeyFile) -> io::Result<()> {
        fs::create_dir_all(&self.data)?;
        // The own copy first. A folder on a disk that is not connected gets it later.
        write_bytes(&self.data.join(key.name()), key.text().as_bytes())?;
        self.remember(key);
        for root in self.roots.iter().filter(|root| root.is_dir()) {
            write_bytes(&root.join(key.name()), key.text().as_bytes())?;
        }
        Ok(())
    }

    /// Puts the keys in use where they are missing, such as in a folder that was added later.
    fn spread(&self) {
        let open: BTreeSet<String> = state().open.iter().map(|identity| identity.to_public().to_string()).collect();
        for key in self.keys().iter().filter(|key| open.contains(&key.id)) {
            for folder in self.all().filter(|folder| **folder == self.data || folder.is_dir()) {
                let path = folder.join(key.name());
                if !path.exists() {
                    let _ = fs::create_dir_all(folder);
                    let _ = write_bytes(&path, key.text().as_bytes());
                }
            }
        }
    }
}

fn admit(identity: Identity) {
    let mut state = state();
    let id = identity.to_public().to_string();
    if !state.open.iter().any(|known| known.to_public().to_string() == id) {
        state.open.push(identity);
    }
    // With two keys, every computer encrypts with the same one.
    let first = state.open.iter().map(Identity::to_public).min_by_key(|key| key.to_string());
    state.recipient = first;
    state.index = None;
    state.turn += 1;
}

fn check_password(password: &str) -> Result<(), String> {
    if password.chars().count() < SHORTEST { return Err(format!("密码至少 {SHORTEST} 个字符")) }
    Ok(())
}

fn create(places: &Places, password: &str) -> Result<String, String> {
    check_password(password)?;
    if !places.keys().is_empty() { return Err("已经设过密码，请用原来的密码解锁".into()) }
    let identity = Identity::generate();
    let recovery = new_recovery_code();
    let text = |error: io::Error| error.to_string();
    let key = KeyFile { id: identity.to_public().to_string(), password: wrap(&identity, password).map_err(text)?, recovery: wrap(&identity, &recovery).map_err(text)? };
    places.keep(&key).map_err(text)?;
    admit(identity);
    Ok(recovery)
}

fn unlock(places: &Places, secret: &str) -> Result<(), String> {
    let keys = places.keys();
    if keys.is_empty() { return Err("找不到密码箱钥匙。如果笔记刚同步过来，请等网盘同步完成".into()) }
    let code = recovery_code(secret);
    let mut verified = None;
    for key in &keys {
        let found = unwrap_key(&key.password, secret).or_else(|| unwrap_key(&key.recovery, code.as_deref()?));
        if let Some(identity) = found.filter(|identity| identity.to_public().to_string() == key.id) {
            admit(identity);
            verified = Some(key);
        }
    }
    let Some(key) = verified else { return Err("密码不对".into()) };
    places.spread();
    places.remember(key);
    Ok(())
}

/// Asks for the present password, or for the recovery code when that is forgotten, even while the notes are open: who
/// finds them open must not be able to shut out their owner.
fn change_password(places: &Places, secret: &str, recovery: bool, password: &str) -> Result<(), String> {
    check_password(password)?;
    let keys = places.keys();
    if keys.is_empty() { return Err("找不到密码箱钥匙。如果笔记刚同步过来，请等网盘同步完成".into()) }
    let code = recovery_code(secret);
    let known = |key: &KeyFile, identity: &Identity| identity.to_public().to_string() == key.id;
    let mut found: Vec<Option<Identity>> = keys.iter().map(|key| {
        let opened = if recovery { code.as_deref().and_then(|code| unwrap_key(&key.recovery, code)) } else { unwrap_key(&key.password, secret) };
        opened.filter(|identity| known(key, identity))
    }).collect();
    if found.iter().all(Option::is_none) { return Err(if recovery { "恢复码不对" } else { "原密码不对" }.into()) }
    // Keys that are open with another password get the new one, too, so that one opens them all from now on.
    let open = state().open.clone();
    for (key, found) in keys.iter().zip(&mut found) {
        if found.is_none() { *found = open.iter().find(|identity| known(key, identity)).cloned() }
        let Some(identity) = found else { continue };
        let text = |error: io::Error| error.to_string();
        places.keep(&KeyFile { id: key.id.clone(), password: wrap(identity, password).map_err(text)?, recovery: key.recovery.clone() }).map_err(text)?;
    }
    Ok(())
}

pub(crate) fn lock() {
    let mut state = state();
    state.open.clear();
    state.index = None;
    state.turn += 1;
}

// ---- Encrypting a note with its pictures ----

fn picture(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| crate::attachments::image_extension(&ext.to_ascii_lowercase()))
}

fn film(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| crate::attachments::native_video_extension(&ext.to_ascii_lowercase()))
}

/// The files in the workspace that a note refers to, by their names without `.age`.
fn targets(document: &Path, text: &str, roots: &[PathBuf]) -> BTreeSet<PathBuf> {
    let folder = document.parent().unwrap_or(Path::new(""));
    links(text).iter().filter_map(|link| Some(normalize(&folder.join(relative_href(&link.href)?.0))))
        .filter(|path| roots.iter().any(|root| path.starts_with(root)))
        .filter(|path| [path.clone(), with_seal(path)].iter().any(|file| file.symlink_metadata().is_ok_and(|meta| meta.is_file())))
        .collect()
}

fn notes(roots: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let (mut folders, mut found) = (roots.to_vec(), Vec::new());
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(&folder).map_err(|e| format!("无法扫描 {}：{e}", folder.display()))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let path = entry.path();
            if kind.is_dir() {
                if entry.file_name() != ".git" && entry.file_name() != "node_modules" { folders.push(path) }
            } else if kind.is_file() && note(&path) {
                found.push(path);
            }
        }
    }
    Ok(found)
}

/// Which of these files other notes use. An encrypted note that cannot be read counts as using them all: nothing is
/// removed that may still be needed.
fn used_elsewhere(document: &Path, files: &BTreeSet<PathBuf>, roots: &[PathBuf], encrypted: bool) -> Result<BTreeSet<PathBuf>, String> {
    let mut used = BTreeSet::new();
    for other in notes(roots)?.iter().filter(|other| *other != document && sealed_note(other) == encrypted) {
        match read_text(other) {
            Ok(text) => used.extend(targets(other, &text, roots).into_iter().filter(|file| files.contains(file))),
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
            Err(error) if needs_password(&error) => return Ok(files.clone()),
            Err(error) => return Err(format!("无法读取 {}：{error}", other.display())),
        }
    }
    Ok(used)
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub(crate) struct Contents {
    images: usize,
    /// Pictures that other notes use as well, so that they stay readable, too.
    shared: usize,
    videos: usize,
    /// Reusing an existing encrypted file requires checking its plaintext first.
    existing: bool,
}

fn inspect(document: &Path, roots: &[PathBuf]) -> Result<Contents, String> {
    let text = read_text(document).map_err(|e| e.to_string())?;
    let files = targets(document, &text, roots);
    let images: BTreeSet<_> = files.iter().filter(|path| picture(path)).cloned().collect();
    let shared = used_elsewhere(document, &images, roots, false)?.len();
    let existing = with_seal(document).exists() || images.iter().any(|path| path.is_file() && with_seal(path).exists());
    Ok(Contents { images: images.len(), shared, existing, videos: files.iter().filter(|path| film(path)).count() })
}

/// Writes a new file and reads it back, so that the only copy is never removed for one that cannot be read.
fn write_new(path: &Path, bytes: &[u8], content: Option<&[u8]>) -> Result<(), String> {
    if path.symlink_metadata().is_ok() {
        // Left from an attempt that was interrupted. It is the same or somebody else's.
        if let Some(content) = content {
            if read(path).is_ok_and(|there| there == content) { return Ok(()) }
        }
        return Err(format!("已经有同名文件：{}", path.display()));
    }
    write_bytes(path, bytes).map_err(|e| format!("无法写入 {}：{e}", path.display()))?;
    // A locked vault can verify the exact ciphertext written without accessing any private key.
    let verified = match content {
        Some(plain) => read(path).map(|saved| saved == plain),
        None => fs::read(path).map(|saved| saved == bytes),
    };
    if !verified.map_err(|e| e.to_string())? {
        let _ = fs::remove_file(path);
        return Err(format!("写入后校验失败：{}", path.display()));
    }
    Ok(())
}

fn seal_note(document: &Path, places: &Places) -> Result<PathBuf, String> {
    let roots = &places.roots;
    let text = fs::read_to_string(document).map_err(|e| e.to_string())?;
    let current = {
        let state = state();
        state.recipient.clone().filter(|_| !state.open.is_empty())
    };
    let open = current.is_some();
    let recipient = current.or_else(|| places.verified_recipient(&places.keys())).ok_or_else(|| LOCKED.to_string())?;
    let encrypt = |path: &Path, content: &[u8]| {
        let bytes = age::encrypt(&recipient, content).map_err(|e| e.to_string())?;
        write_new(path, &bytes, open.then_some(content))
    };
    let images: BTreeSet<_> = targets(document, &text, roots).into_iter().filter(|path| picture(path)).collect();
    let shared = used_elsewhere(document, &images, roots, false)?;
    for path in images.iter().filter(|path| path.is_file()) {
        let bytes = fs::read(path).map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
        encrypt(&with_seal(path), &bytes)?;
    }
    let target = with_seal(document);
    encrypt(&target, text.as_bytes())?;
    // Everything is there twice now. The note goes first: without it nobody is led to the pictures.
    if fs::read_to_string(document).map_err(|e| e.to_string())? != text { return Err("文档已被其他程序修改，请重试".into()) }
    fs::remove_file(document).map_err(|e| e.to_string())?;
    for path in images.iter().filter(|path| !shared.contains(*path) && path.is_file()) {
        fs::remove_file(path).map_err(|e| format!("无法删除 {}：{e}", path.display()))?;
    }
    Ok(target)
}

fn unseal_note(document: &Path, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let text = read_text(document).map_err(|e| e.to_string())?;
    let images: BTreeSet<_> = targets(document, &text, roots).into_iter().filter(|path| picture(path) && with_seal(path).is_file()).collect();
    let shared = used_elsewhere(document, &images, roots, true)?;
    for path in &images {
        let bytes = read(&with_seal(path)).map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
        write_new(path, &bytes, Some(&bytes))?;
    }
    let target = plain(document);
    write_new(&target, text.as_bytes(), Some(text.as_bytes()))?;
    fs::remove_file(document).map_err(|e| e.to_string())?;
    for path in images.iter().filter(|path| !shared.contains(*path)) {
        fs::remove_file(with_seal(path)).map_err(|e| format!("无法删除 {}：{e}", path.display()))?;
    }
    Ok(target)
}

// ---- Searching ----

/// Runs a search over the encrypted notes: their names always, their text while they are open.
pub(crate) fn with_index<T>(job: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    // Taken out meanwhile, because reading the notes needs the state as well.
    let (index, turn) = { let mut state = state(); (state.index.take(), state.turn) };
    let mut index = match index { Some(index) => index, None => knowledge::in_memory()? };
    let result = job(&mut index);
    let mut state = state();
    if state.turn == turn { state.index = Some(index) }
    result
}

// ---- Locking by itself ----

/// Whether the screen of this Mac is locked.
#[cfg(target_os = "macos")]
fn screen_locked() -> bool {
    use objc2_core_foundation::{CFDictionary, CFRetained, CFString, CFType};
    unsafe extern "C" { fn CGSessionCopyCurrentDictionary() -> *mut CFDictionary; }
    // The key is there only while the screen is locked.
    unsafe {
        let Some(session) = std::ptr::NonNull::new(CGSessionCopyCurrentDictionary()) else { return false };
        let session = CFRetained::from_raw(session);
        session.cast_unchecked::<CFString, CFType>().get(&CFString::from_static_str("CGSSessionScreenIsLocked")).is_some()
    }
}

#[cfg(not(target_os = "macos"))]
fn screen_locked() -> bool { false }

/// Closes the vault when the screen is locked or the computer was asleep. Idling is watched by the page.
fn watch(app: AppHandle) {
    let turn = state().turn;
    std::thread::spawn(move || {
        const PAUSE: std::time::Duration = std::time::Duration::from_secs(2);
        loop {
            let before = std::time::SystemTime::now();
            std::thread::sleep(PAUSE);
            if state().turn != turn { return }
            let asleep = before.elapsed().is_ok_and(|past| past > PAUSE * 8);
            if asleep || screen_locked() {
                use tauri::Emitter;
                lock();
                let _ = app.emit_to("main", LOCKED, ());
                return;
            }
        }
    });
}

// ---- Commands ----

async fn run<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(job).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status { exists: bool, open: bool, can_seal: bool }

#[tauri::command]
pub(crate) async fn vault_status(app: AppHandle) -> Result<Status, String> {
    run(move || {
        let places = Places::of(&app)?;
        let keys = places.keys();
        let open = !state().open.is_empty();
        Ok(Status { exists: !keys.is_empty(), open, can_seal: open || places.verified_recipient(&keys).is_some() })
    }).await
}

#[tauri::command]
pub(crate) async fn vault_create(app: AppHandle, password: String) -> Result<String, String> {
    run(move || { let code = create(&Places::of(&app)?, &password)?; watch(app); Ok(code) }).await
}

#[tauri::command]
pub(crate) async fn vault_unlock(app: AppHandle, password: String) -> Result<(), String> {
    run(move || { unlock(&Places::of(&app)?, &password)?; watch(app); Ok(()) }).await
}

#[tauri::command]
pub(crate) fn vault_lock() { lock() }

#[tauri::command]
pub(crate) async fn vault_change_password(app: AppHandle, secret: String, recovery: bool, password: String) -> Result<(), String> {
    run(move || change_password(&Places::of(&app)?, &secret, recovery, &password)).await
}

fn checked(app: &AppHandle, path: String) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let path = crate::fs::selected_path(app, path)?;
    let roots = workspace::roots(app)?;
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    if real != path || !path.is_file() || !note(&path) || !roots.iter().any(|root| path.starts_with(root)) {
        return Err("只能加密工作区里的 Markdown 笔记".into());
    }
    Ok((path, roots.into_iter().filter(|root| root.is_dir()).collect()))
}

#[tauri::command]
pub(crate) async fn vault_inspect(app: AppHandle, path: String) -> Result<Contents, String> {
    run(move || { let (path, roots) = checked(&app, path)?; inspect(&path, &roots) }).await
}

#[tauri::command]
pub(crate) async fn vault_seal(app: AppHandle, path: String, seal: bool) -> Result<PathBuf, String> {
    run(move || {
        let (path, roots) = checked(&app, path)?;
        let _locked = crate::attachments::FILE_OPERATION.lock().map_err(|e| e.to_string())?;
        if sealed_note(&path) == seal { return Ok(path) }
        if !seal { return unseal_note(&path, &roots) }
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let target = seal_note(&path, &Places { data: data.join("vault"), roots })?;
        // What Onebox itself kept of the text. The note is safe already, so a failure here does not undo it.
        if let Err(error) = knowledge::forget(&app, &path) { eprintln!("search index: {error}") }
        if let Err(error) = crate::document_updates::forget(&data, &path) { eprintln!("update history: {error}") }
        Ok(target)
    }).await
}

#[cfg(test)]
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    struct Home { _dir: tempfile::TempDir, root: PathBuf, places: Places, _one: MutexGuard<'static, ()> }

    fn home() -> Home {
        let one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *state() = State::default();
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("notes");
        fs::create_dir_all(root.join("assets")).unwrap();
        Home { _dir: dir, places: Places { data: base.join("data"), roots: vec![root.clone()] }, root, _one: one }
    }

    /// An open vault for the tests of others.
    pub(crate) fn unlocked() -> MutexGuard<'static, ()> {
        let one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *state() = State::default();
        admit(Identity::generate());
        one
    }

    /// Whether the words can be found anywhere below a folder.
    fn leaks(folder: &Path, words: &[u8]) -> bool {
        fs::read_dir(folder).unwrap().flatten().any(|entry| if entry.path().is_dir() { leaks(&entry.path(), words) }
            else { fs::read(entry.path()).unwrap().windows(words.len()).any(|part| part == words) })
    }

    #[test]
    fn a_note_goes_in_with_its_own_pictures_and_comes_back_byte_for_byte() {
        let home = home();
        let file = |name: &str, content: &[u8]| { let path = home.root.join(name); fs::write(&path, content).unwrap(); path };
        let text = "---\ntitle: x\n---\n\n<!--onebox:gallery-->\r\n![一](assets/own.png) ![二](assets/both.jpg)\n\n[片](assets/clip.mp4 \"onebox-video\")\n账号 secret-word\n";
        let (note, own) = (file("账号.md", text.as_bytes()), file("assets/own.png", b"own-picture"));
        let (both, other) = (file("assets/both.jpg", b"both-picture"), file("assets/else.png", b"else-picture"));
        file("assets/clip.mp4", b"clip");
        file("公开.md", "![二](assets/both.jpg) ![三](assets/else.png)".as_bytes());
        let roots = &home.places.roots;
        assert_eq!(inspect(&note, roots).unwrap(), Contents { images: 2, shared: 1, videos: 1, existing: false });
        // Not without a password.
        assert_eq!(seal_note(&note, &home.places), Err(LOCKED.into()));
        assert!(create(&home.places, "short").is_err());
        create(&home.places, "correct horse").unwrap();
        let sealed = seal_note(&note, &home.places).unwrap();
        assert_eq!(sealed, home.root.join("账号.md.age"));
        assert!(!note.exists() && !own.exists() && both.exists() && other.exists());
        assert!(!leaks(home._dir.path(), b"secret-word") && !leaks(home._dir.path(), b"own-picture"));
        assert_eq!(read(&with_seal(&own)).unwrap(), b"own-picture");
        assert_eq!(read_text(&sealed).unwrap(), text);
        // Closed, nothing can be read, but what is open in the editor can still be saved.
        lock();
        assert!(needs_password(&read_text(&sealed).unwrap_err()));
        write_text(&sealed, &text.replace("secret-word", "later-word")).unwrap();
        write_text(&sealed, text).unwrap();
        assert_eq!(unseal_note(&sealed, roots), Err(LOCKED.into()));
        assert_eq!(unlock(&home.places, "wrong horse"), Err("密码不对".into()));
        unlock(&home.places, "correct horse").unwrap();
        assert_eq!(unseal_note(&sealed, roots).unwrap(), note);
        assert_eq!((fs::read(&note).unwrap(), fs::read(&own).unwrap()), (text.as_bytes().to_vec(), b"own-picture".to_vec()));
        assert!(!sealed.exists() && !with_seal(&own).exists() && !with_seal(&both).exists());
    }

    #[test]
    fn encrypts_while_locked_after_restart_without_opening_other_notes() {
        let home = home();
        let places = &home.places;
        create(places, "same password").unwrap();
        let first = home.root.join("first.md.age");
        write_text(&first, "first").unwrap();
        *state() = State::default();
        let second = home.root.join("second.md");
        let picture = home.root.join("assets/second.png");
        fs::write(&second, "![p](assets/second.png)").unwrap();
        fs::write(&picture, b"second picture").unwrap();
        let target = seal_note(&second, places).unwrap();
        assert!(!second.exists() && !picture.exists());
        assert!(state().open.is_empty());
        for path in [&first, &target, &with_seal(&picture)] {
            assert!(needs_password(&read(path).unwrap_err()));
        }
        unlock(places, "same password").unwrap();
        assert_eq!(read_text(&first).unwrap(), "first");
        assert_eq!(read_text(&target).unwrap(), "![p](assets/second.png)");
        assert_eq!(read(&with_seal(&picture)).unwrap(), b"second picture");
    }

    #[test]
    fn a_synced_key_needs_local_verification_and_existing_files_are_never_overwritten() {
        let home = home();
        let places = &home.places;
        create(places, "same password").unwrap();
        lock();
        fs::remove_dir_all(&places.data).unwrap();
        let note = home.root.join("new.md");
        fs::write(&note, "original").unwrap();
        assert_eq!(seal_note(&note, places), Err(LOCKED.into()));
        assert_eq!(fs::read_to_string(&note).unwrap(), "original");
        unlock(places, "same password").unwrap();
        lock();
        assert!(places.verified_recipient(&places.keys()).is_some());
        let target = with_seal(&note);
        fs::write(&target, "do not replace").unwrap();
        assert!(inspect(&note, &places.roots).unwrap().existing);
        assert!(seal_note(&note, places).unwrap_err().contains("已经有同名文件"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "do not replace");
        assert_eq!(fs::read_to_string(&note).unwrap(), "original");
        let key = places.keys().remove(0);
        fs::write(places.data.join(key.name()), "damaged").unwrap();
        assert!(places.verified_recipient(&places.keys()).is_none());
    }

    #[test]
    fn an_interrupted_attempt_can_be_made_again_but_never_overwrites() {
        let home = home();
        let note = home.root.join("a.md");
        fs::write(&note, "text ![p](assets/p.png)").unwrap();
        fs::write(home.root.join("assets/p.png"), "picture").unwrap();
        create(&home.places, "correct horse").unwrap();
        // The picture was encrypted before the power went out.
        fs::write(home.root.join("assets/p.png.age"), seal(b"picture").unwrap()).unwrap();
        let foreign = home.root.join("a.md.age");
        fs::write(&foreign, seal(b"another note").unwrap()).unwrap();
        assert!(seal_note(&note, &home.places).unwrap_err().contains("已经有同名文件"));
        assert!(note.exists() && home.root.join("assets/p.png").exists());
        fs::remove_file(&foreign).unwrap();
        seal_note(&note, &home.places).unwrap();
        assert!(!note.exists());
        // A damaged file says so instead of asking for the password again.
        let mut bytes = fs::read(&foreign).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        fs::write(&foreign, bytes).unwrap();
        assert!(read_text(&foreign).unwrap_err().to_string().contains("损坏"));
    }

    #[test]
    fn a_picture_added_to_an_encrypted_note_is_never_readable_on_the_disk() {
        let home = home();
        create(&home.places, "correct horse").unwrap();
        let note = home.root.join("a.md.age");
        let add = |document: &Path| {
            let _sealing = sealing_for(document);
            let staged = crate::attachments::stage_attachment(&home.root, &b"new-picture"[..], "photo.png", None).unwrap();
            assert_eq!(leaks(&home.root, b"new-picture"), !sealed_note(document));
            staged.persist().unwrap();
        };
        // Twice, as when the same one is pasted again.
        add(&note);
        add(&note);
        let files: Vec<_> = fs::read_dir(home.root.join("assets")).unwrap().flatten().map(|entry| entry.path()).collect();
        assert_eq!(files.len(), 1);
        assert_eq!(read(&files[0]).unwrap(), b"new-picture");
        assert!(!leaks(home._dir.path(), b"new-picture") && !sealing());
        add(&home.root.join("b.md"));
        assert!(leaks(&home.root, b"new-picture"));
    }

    #[test]
    fn password_recovery_code_and_keys_of_two_computers() {
        let home = home();
        let code = create(&home.places, "correct horse").unwrap();
        assert_eq!(code.len(), 29);
        assert!(create(&home.places, "another one").is_err());
        let sealed = home.root.join("a.md.age");
        write_text(&sealed, "from here").unwrap();
        lock();
        // The code opens it as well, however it is typed, and then a new password can be set.
        unlock(&home.places, &code.to_lowercase().replace('-', " ")).unwrap();
        // Not by someone who merely finds the notes open.
        assert_eq!(change_password(&home.places, "a guess", false, "new password"), Err("原密码不对".into()));
        assert_eq!(change_password(&home.places, "correct horse", true, "new password"), Err("恢复码不对".into()));
        assert!(change_password(&home.places, "correct horse", false, "short").is_err());
        change_password(&home.places, "correct horse", false, "next password").unwrap();
        lock();
        // Nor do they have to be open for it. The code does when the password is forgotten.
        change_password(&home.places, &code.to_lowercase(), true, "new password").unwrap();
        assert!(home.places.verified_recipient(&home.places.keys()).is_some());
        assert!(state().open.is_empty() && unlock(&home.places, "next password").is_err());
        assert!(unlock(&home.places, "correct horse").is_err());
        unlock(&home.places, "new password").unwrap();
        assert_eq!(read_text(&sealed).unwrap(), "from here");
        lock();
        // The other computer had made a key of its own before both were synced. Neither is lost.
        let elsewhere = tempfile::tempdir().unwrap();
        let root = elsewhere.path().join("notes");
        fs::create_dir(&root).unwrap();
        let other = Places { data: elsewhere.path().join("data"), roots: vec![root.clone()] };
        create(&other, "other password").unwrap();
        write_text(&root.join("b.md.age"), "from there").unwrap();
        for entry in fs::read_dir(&root).unwrap().flatten() { fs::copy(entry.path(), home.root.join(entry.file_name())).unwrap(); }
        lock();
        assert!(home.places.verified_recipient(&home.places.keys()).is_none());
        unlock(&home.places, "new password").unwrap();
        assert!(needs_password(&read_text(&home.root.join("b.md.age")).unwrap_err()));
        unlock(&home.places, "other password").unwrap();
        assert_eq!(read_text(&home.root.join("b.md.age")).unwrap(), "from there");
        assert_eq!(read_text(&sealed).unwrap(), "from here");
        // One password for both from now on.
        change_password(&home.places, "other password", false, "one for both").unwrap();
        lock();
        unlock(&home.places, "one for both").unwrap();
        assert_eq!(state().open.len(), 2);
    }

    /// Leaves a key file and a note for the age tool to open: `ONEBOX_AGE_SAMPLE=<folder>`.
    #[test]
    #[ignore = "writes a sample for another program"]
    fn sample_for_the_age_tool() {
        let home = home();
        let folder = PathBuf::from(std::env::var("ONEBOX_AGE_SAMPLE").unwrap());
        let code = create(&home.places, "correct horse").unwrap();
        write_text(&folder.join("note.md.age"), "opened by another program\n").unwrap();
        for entry in fs::read_dir(&home.root).unwrap().flatten().filter(|entry| entry.path().is_file()) {
            fs::copy(entry.path(), folder.join("key.txt")).unwrap();
        }
        fs::write(folder.join("code.txt"), code).unwrap();
    }

    /// Run by hand in a session with a screen.
    #[test]
    #[ignore = "asks the system, and takes as long as unlocking does"]
    fn asks_about_the_screen_and_takes_a_password() {
        println!("screen locked: {}", screen_locked());
        let start = std::time::Instant::now();
        let mut recipient = age::scrypt::Recipient::new(SecretString::from("correct horse".to_owned()));
        recipient.set_work_factor(18);
        let block = age::encrypt_and_armor(&recipient, Identity::generate().to_string().expose_secret().as_bytes()).unwrap();
        println!("set: {:?}", start.elapsed());
        let start = std::time::Instant::now();
        assert!(unwrap_key(&block, "correct horse").is_some());
        println!("unlock: {:?}", start.elapsed());
    }

    #[test]
    fn names_of_encrypted_notes() {
        assert!(sealed_note(Path::new("a.md.age")) && !sealed_note(Path::new("a.png.age")) && !sealed_note(Path::new("a.md")));
        assert_eq!(split_name(Path::new("/x/账号.v2.md.age")), ("账号.v2".into(), ".md.age".into()));
        assert_eq!(split_name(Path::new("/x/a.tar.gz")), ("a.tar".into(), ".gz".into()));
        assert!(key_file("Onebox 密码箱钥匙 abc123.txt") && !key_file("钥匙.txt"));
    }
}
