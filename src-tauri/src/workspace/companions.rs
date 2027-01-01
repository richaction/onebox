//! Automatically included files follow the selected notes. If a note outside
//! the selection still uses one, only the selected notes get a new copy.
use super::{
    asset_check, case_only_rename, ensure_absent, links, moved_path, normalize, relative_href,
};
use crate::{
    attachments::native_video_extension, subtitles::cache_path, vault, workspace_links::Link,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io,
    path::{Path, PathBuf},
};

type Moves = BTreeMap<PathBuf, PathBuf>;

#[derive(Default)]
pub(super) struct Attachments {
    files: BTreeSet<PathBuf>,
    sealed_images: BTreeSet<PathBuf>,
    shared: BTreeSet<PathBuf>,
    videos: Vec<(PathBuf, PathBuf)>,
    uncertain: bool,
}

fn video(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| native_video_extension(&s.to_ascii_lowercase()))
}

fn image(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| crate::attachments::image_extension(&s.to_ascii_lowercase()))
}

fn available(candidate: &Path, moves: &Moves) -> Result<bool, String> {
    match ensure_absent(candidate) {
        Ok(()) => Ok(!moves.values().any(|path| path == candidate)),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(format!("{}：{err}", candidate.display())),
    }
}

fn destination(desired: PathBuf, directory: bool, moves: &Moves) -> Result<PathBuf, String> {
    let mut candidate = desired.clone();
    let mut index = 2;
    loop {
        if available(&candidate, moves)?
            && (directory || !image(&candidate) || available(&vault::with_seal(&candidate), moves)?)
            && (directory || !video(&candidate) || available(&cache_path(&candidate), moves)?)
        {
            return Ok(candidate);
        }
        if directory {
            return Err("目标已存在同名文件或文件夹".into());
        }
        let mut name = format!("{}-{index}", desired.file_stem().unwrap().to_string_lossy());
        if let Some(ext) = desired.extension() {
            name.push('.');
            name.push_str(&ext.to_string_lossy());
        }
        candidate = desired.with_file_name(name);
        index += 1;
    }
}

// Sidecars are addressed by the full video filename, including its extension.
// Never pair a moved video with another movie's pre-existing subtitles.
pub(super) fn include_captions(
    source: &Path,
    target: &Path,
    moves: &mut Moves,
) -> Result<Option<PathBuf>, String> {
    if !video(source) {
        return Ok(None);
    }
    let old = cache_path(source);
    let new = cache_path(target);
    if moves.get(&old) == Some(&new) {
        return Ok(Some(old));
    }
    if !available(&new, moves)? && !case_only_rename(&old, &new).map_err(|err| err.to_string())? {
        return Err("目标已存在同名文件或文件夹".into());
    }
    match old.symlink_metadata() {
        Ok(meta) if meta.is_file() => {
            moves.insert(old.clone(), new);
            Ok(Some(old))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err("字幕文件过大或路径无效".into()),
    }
}

impl Attachments {
    pub(super) fn plan(
        &mut self,
        root: &Path,
        source: &Path,
        target: &Path,
        text: &str,
        moves: &mut Moves,
    ) -> Result<(), String> {
        let from = source.parent().unwrap();
        let to = target.parent().unwrap();
        let companions: BTreeSet<_> = links(text)
            .into_iter()
            .filter_map(|link| {
                let (path, _) = relative_href(&link.href)?;
                Some(normalize(&from.join(path)))
            })
            .collect();
        for path in companions {
            if path == from
                || !path.starts_with(root)
                || to.starts_with(&path)
                || moved_path(&path, moves).is_some()
                || vault::note(&path)
            {
                continue;
            }
            // Markdown uses the plain name even when only the .age file exists.
            let sealed = image(&path) && !path.try_exists().map_err(|err| err.to_string())?;
            let physical = if sealed {
                vault::with_seal(&path)
            } else {
                path.clone()
            };
            let kind = match physical.symlink_metadata() {
                Ok(meta) => meta.file_type(),
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(format!("无法读取 {}：{err}", physical.display())),
            };
            if !(kind.is_dir() || kind.is_file())
                || !physical.canonicalize().is_ok_and(|real| real == physical)
                || (sealed && (!kind.is_file() || moves.contains_key(&physical)))
            {
                continue;
            }
            // Linking to the assets folder must not move unrelated files. A
            // folder containing an explicit selection also stays in place.
            if kind.is_dir()
                && (path
                    .file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case("assets"))
                    || moves.keys().any(|source| source.starts_with(&path)))
            {
                continue;
            }
            // A shared asset can also be reached via ../another/assets/file.
            // Do not collect arbitrary files from outside the note's own folder.
            if path.starts_with(to) && to.starts_with(from) {
                continue;
            }
            let desired = if kind.is_file()
                && path
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|n| n.eq_ignore_ascii_case("assets"))
            {
                to.join("assets").join(path.file_name().unwrap())
            } else if let Ok(relative) = path.strip_prefix(from) {
                to.join(relative)
            } else {
                continue;
            };
            if path == desired {
                continue;
            }
            let dest = destination(desired, kind.is_dir(), moves)?;
            if kind.is_file() {
                self.files.insert(path.clone());
                if sealed {
                    self.sealed_images.insert(path.clone());
                }
                if let Some(sidecar) = include_captions(&path, &dest, moves)? {
                    self.files.insert(sidecar.clone());
                    self.videos.push((path.clone(), sidecar));
                }
            }
            moves.insert(path, dest);
        }
        Ok(())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }
    pub(super) fn contains(&self, path: &Path) -> bool {
        self.files.contains(path)
    }
    pub(super) fn keep_originals(&mut self) {
        self.uncertain = true;
    }

    pub(super) fn observe(&mut self, folder: &Path, text: &str, references: &[Link<'_>]) {
        if self.files.is_empty() || self.uncertain {
            return;
        }
        for link in references {
            if let Some((url, _)) = relative_href(&link.href) {
                let path = normalize(&folder.join(url));
                let path = if self.contains(&path) {
                    path
                } else {
                    // Resolve case and Unicode differences on macOS.
                    let Ok(actual) = path.canonicalize() else {
                        continue;
                    };
                    actual
                };
                if self.contains(&path) {
                    self.shared.insert(path);
                }
            }
        }
        // Non-Markdown embeds cannot be safely rewritten. Keep originals when
        // their filenames appear in HTML, wiki links or absolute file URLs.
        if text.contains("[[")
            || text.contains('<')
            || text.contains("file:")
            || text.contains("](/")
        {
            let decoded = percent_encoding::percent_decode_str(text).decode_utf8_lossy();
            for path in &self.files {
                if path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|name| decoded.contains(name))
                {
                    self.shared.insert(path.clone());
                }
            }
        }
    }

    // Resolve logical image names only after all Markdown edits have been planned.
    pub(super) fn prepare_files(mut self, moves: &mut Moves) -> Result<BTreeSet<PathBuf>, String> {
        if self.uncertain {
            self.shared = self.files;
        }
        for (video, captions) in self.videos {
            if self.shared.contains(&video) || self.shared.contains(&captions) {
                self.shared.insert(video);
                self.shared.insert(captions);
            }
        }
        for path in self.sealed_images {
            let target = moves.remove(&path).ok_or("附件已变化，请重试")?;
            let physical = vault::with_seal(&path);
            if moves
                .insert(physical.clone(), vault::with_seal(&target))
                .is_some()
            {
                return Err("目标已存在同名文件或文件夹".into());
            }
            if self.shared.remove(&path) {
                self.shared.insert(physical);
            }
        }
        Ok(self.shared)
    }
}

pub(super) fn copy_file(source: &Path, destination: &Path) -> io::Result<String> {
    let before = source.symlink_metadata()?;
    let mut input = File::open(source)?;
    let mut staged = tempfile::NamedTempFile::new_in(destination.parent().unwrap())?;
    if io::copy(&mut input, &mut staged)? != before.len()
        || asset_check::stamp(&before)? != asset_check::stamp(&source.symlink_metadata()?)?
    {
        return Err(io::Error::other("附件已变化，请重试"));
    }
    staged.as_file().set_permissions(before.permissions())?;
    staged.as_file().sync_all()?;
    let stamp = asset_check::stamp(&staged.as_file().metadata()?)?;
    staged.persist_noclobber(destination).map_err(|e| e.error)?;
    Ok(stamp)
}
