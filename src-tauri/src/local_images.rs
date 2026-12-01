//! Selected image snapshots. Archives embed their bytes; only current selections
//! need separate copies. Cleanup runs after a successful atomic archive save.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, path::Path};

type Result<T> = std::result::Result<T, String>;

fn plain(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !metadata.file_type().is_symlink()
}
fn checked_directory(directory: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(directory).map_err(|e| e.to_string())?;
    if !metadata.is_dir() || !plain(&metadata) {
        return Err("图片副本目录必须是普通目录。".into());
    }
    Ok(())
}
pub fn prepare(directory: &Path, state: &Value) -> Result<HashSet<String>> {
    let mut keep = HashSet::new();
    let images = std::iter::once(&state["settings"]["background"]).chain(
        state["settings"]["avatarOverrides"]
            .as_object()
            .into_iter()
            .flat_map(|avatars| avatars.values()),
    );
    for image in images.filter_map(Value::as_str) {
        let Some((prefix, payload)) = image.split_once(";base64,") else {
            continue;
        };
        let extension = match prefix {
            "data:image/png" => "png",
            "data:image/jpeg" => "jpg",
            "data:image/webp" => "webp",
            "data:image/gif" => "gif",
            _ => continue,
        };
        let bytes = STANDARD.decode(payload).map_err(|_| "图片编码无效。")?;
        let name = format!("{:x}.{extension}", Sha256::digest(&bytes));
        if !keep.insert(name.clone()) {
            continue;
        }
        match fs::symlink_metadata(directory) {
            Ok(_) => checked_directory(directory)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(directory).map_err(|e| e.to_string())?;
                checked_directory(directory)?;
            }
            Err(e) => return Err(e.to_string()),
        }
        let target = directory.join(name);
        if let Ok(metadata) = fs::symlink_metadata(&target) {
            if !metadata.is_file() || !plain(&metadata) {
                return Err("图片副本必须是普通文件。".into());
            }
        }
        if fs::read(&target).ok().as_deref() != Some(bytes.as_slice()) {
            crate::storage::atomic_write(&target, &bytes)?;
        }
    }
    Ok(keep)
}
pub fn cleanup(directory: &Path, keep: &HashSet<String>) {
    if checked_directory(directory).is_err() {
        return;
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((stem, extension)) = name.rsplit_once('.') else {
            continue;
        };
        // Delete only filenames produced by this app, never arbitrary user files,
        // subdirectories, links, remote caches, or self-contained archive backups.
        if keep.contains(&name)
            || stem.len() != 64
            || !stem
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !["png", "jpg", "webp", "gif"].contains(&extension)
        {
            continue;
        }
        if entry
            .path()
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && plain(&m))
        {
            // Locked files can be retried on the next save. The archive is already
            // committed; cleanup must not report that its successful save failed.
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn retains_latest_background_and_current_avatars_without_deleting_sources() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("images");
        let mut state = json!({"settings":{"background":"data:image/png;base64,b2xk","avatarOverrides":{"genshin:1":"data:image/png;base64,YXZhdGFy"}}});
        let keep = prepare(&directory, &state).unwrap();
        cleanup(&directory, &keep);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 2);
        fs::write(directory.join("用户原图.png"), b"source").unwrap();
        fs::create_dir(directory.join("保留目录")).unwrap();
        state["settings"]["background"] = json!("data:image/jpeg;base64,bmV3");
        let keep = prepare(&directory, &state).unwrap();
        cleanup(&directory, &keep);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 4);
        assert!(!directory
            .join(format!("{:x}.png", Sha256::digest(b"old")))
            .exists());
        assert!(directory
            .join(format!("{:x}.jpg", Sha256::digest(b"new")))
            .exists());
        assert!(directory
            .join(format!("{:x}.png", Sha256::digest(b"avatar")))
            .exists());
        assert_eq!(fs::read(directory.join("用户原图.png")).unwrap(), b"source");
        assert!(directory.join("保留目录").is_dir());
    }
}
