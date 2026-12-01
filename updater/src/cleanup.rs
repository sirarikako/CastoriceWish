//! Called after the installed application's fresh UI health probes, never by the installer.
//! Failed/interrupted transactions remain available for recovery. No recursive deletion.
use crate::{
    job::{self, Job},
    platform as os,
    replace::{transaction_dir, Journal, Phase},
    Result,
};
use std::{fs, path::Path};

#[derive(Default, Debug)]
pub struct Report {
    pub removed: usize,
    pub retained: usize,
}

// Only flat, fully recognized directories are eligible. Keep the marker until last so
// an interrupted cleanup can be retried, and pin all ancestors against directory swaps.
fn remove_known(dir: &Path, allowed: &[&str], marker: &str) -> Result<()> {
    if !dir.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let pins = os::pin_parents(&dir.join(marker))?;
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if !path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| allowed.contains(&n))
        {
            return Err("更新目录含未知文件，保留供检查".into());
        }
        files.push((path.clone(), os::open_read(&path, true)?));
    }
    files.sort_by_key(|(path, _)| path.file_name().is_some_and(|n| n == marker));
    for (path, _handle) in &files {
        fs::remove_file(path).map_err(|e| format!("更新文件暂时无法清理：{e}"))?;
    }
    drop(files);
    drop(pins);
    fs::remove_dir(dir).map_err(|e| format!("更新目录暂时无法清理：{e}"))
}

fn verify_optional(path: &Path, hash: &str, version: &str) -> Result<()> {
    if path.try_exists().map_err(|e| e.to_string())? {
        os::verify_exe(path, hash, version, None)?;
    }
    Ok(())
}

/// Migration only: the application no longer writes or reuses this cache.
pub fn discard_legacy_downloads(root: &Path) -> Result<()> {
    if !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    if !root
        .file_name()
        .is_some_and(|n| n == "app-updates" || n == ".update-cache")
    {
        return Err("旧更新缓存根目录无效".into());
    }
    let pins = os::pin_parents(&root.join("update.json"))?;
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let recognized = semver::Version::parse(name)
            .is_ok_and(|v| v.pre.is_empty() && v.build.is_empty() && v.to_string() == name)
            || [".partial-", ".invalid-"].iter().any(|prefix| {
                name.strip_prefix(prefix)
                    .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
            });
        if !recognized {
            continue;
        }
        remove_known(
            &entry.path(),
            &[
                "CastoriceWish-Portable.exe",
                "update.json",
                "app-update.signed.json",
            ],
            "update.json",
        )?;
    }
    let empty = fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .next()
        .is_none();
    drop(pins);
    if empty {
        fs::remove_dir(root).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn helpers(temp_root: &Path, completed: &Job) -> Result<()> {
    for entry in fs::read_dir(temp_root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_prefix("cw-update-")) else {
            continue;
        };
        if uuid::Uuid::parse_str(id).is_err() {
            continue;
        }
        let dir = entry.path();
        let Ok(_pins) = os::pin_parents(&dir.join("job.json")) else {
            continue;
        };
        let Ok(job) = job::read_json::<Job>(&dir.join("job.json")) else {
            continue;
        };
        // An exact completed job, rather than the directory prefix, establishes ownership.
        if serde_json::to_vec(&job).ok() != serde_json::to_vec(completed).ok() {
            continue;
        }
        drop(_pins);
        remove_known(&dir, &["CastoriceWish-Updater.exe", "job.json"], "job.json")?;
    }
    Ok(())
}

fn completed(
    dir: &Path,
    target: &Path,
    installed_version: &semver::Version,
    installed_hash: &str,
    active: bool,
    cache_root: &Path,
    temp_root: &Path,
) -> Result<bool> {
    let pins = os::pin_parents(&dir.join("journal.json"))?;
    let journal: Journal = job::read_json(&dir.join("journal.json"))?;
    journal.job.validate_handoff()?;
    let job = &journal.job;
    let p = &job.authorization.payload;
    let target_version = semver::Version::parse(&job.target_version).map_err(|e| e.to_string())?;
    if journal.protocol_version != 1
        || journal.phase != Phase::Complete
        || !os::same_path(&job.original_exe, target)
        || target_version > *installed_version
        || (active && target_version == *installed_version && p.target_sha256 != installed_hash)
    {
        return Ok(false);
    }
    verify_optional(&dir.join("old.exe"), &p.current_sha256, &p.current_version)?;
    verify_optional(
        &dir.join("displaced.exe"),
        &p.current_sha256,
        &p.current_version,
    )?;
    verify_optional(&dir.join("new.exe"), &p.target_sha256, &p.target_version)?;
    // A running helper pins job.json/its image. Retain the transaction and retry later.
    helpers(temp_root, job)?;
    // Do not follow arbitrary stagedExe paths from a journal (or manually downloaded EXEs).
    let cached = cache_root
        .join(&job.target_version)
        .join("CastoriceWish-Portable.exe");
    if os::same_path(&job.staged_exe, &cached) {
        verify_optional(&cached, &p.target_sha256, &p.target_version)?;
        remove_known(
            cached.parent().unwrap(),
            &[
                "CastoriceWish-Portable.exe",
                "update.json",
                "app-update.signed.json",
            ],
            "update.json",
        )?;
    }
    drop(pins);
    remove_known(
        dir,
        &["old.exe", "displaced.exe", "new.exe", "journal.json"],
        "journal.json",
    )?;
    Ok(true)
}

/// Caller must have loaded the archive and confirmed three fresh UI event-loop responses.
/// Lock contention is a retryable error; other retained directories never block startup.
pub fn after_ready(
    target: &Path,
    version: &str,
    cache_root: &Path,
    temp_root: &Path,
) -> Result<Report> {
    let _parents = os::pin_parents(target)?;
    let _lock = os::lock(&target.with_file_name(format!(
        ".{}.update.lock",
        target.file_name().unwrap().to_string_lossy()
    )))?;
    let mut installed = os::open_read(target, false)?;
    let hash = job::hash_file(&mut installed)?;
    os::verify_exe(target, &hash, version, None)?;
    let version = semver::Version::parse(version).map_err(|e| e.to_string())?;
    let transaction = transaction_dir(target);
    let prefix = format!(
        "{}.history-",
        transaction.file_name().unwrap().to_string_lossy()
    );
    let mut report = Report::default();
    for entry in fs::read_dir(target.parent().unwrap()).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let active = os::same_path(&path, &transaction);
        let history = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix(&prefix))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok());
        if !active && !history {
            continue;
        }
        match completed(
            &path, target, &version, &hash, active, cache_root, temp_root,
        ) {
            Ok(true) => report.removed += 1,
            _ => report.retained += 1,
        }
    }
    Ok(report)
}
