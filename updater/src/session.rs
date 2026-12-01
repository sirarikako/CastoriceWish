//! One-shot update workspaces. Never reused as a download cache.
use crate::{
    job::{self, Job, Process},
    platform as os,
    replace::{Journal, Phase},
    Result,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

const MARKER: &str = "session.json";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    schema: u32,
    target: PathBuf,
    owner: Process,
}

pub struct Session {
    path: PathBuf,
    target: PathBuf,
    transferred: AtomicBool,
}
impl Session {
    pub fn create(target: &Path) -> Result<Self> {
        let _pins = os::pin_parents(target)?;
        let path = target.with_file_name(format!(
            ".{}.update-session-{}",
            target.file_name().unwrap().to_string_lossy(),
            uuid::Uuid::new_v4()
        ));
        validate(&path, target)?;
        fs::create_dir(&path).map_err(|e| format!("无法创建更新工作目录：{e}"))?;
        let session = Self {
            path,
            target: target.into(),
            transferred: AtomicBool::new(false),
        };
        let (_, creation_time, _) = os::process_info(std::process::id())?;
        let marker = Marker {
            schema: 1,
            target: target.into(),
            owner: Process {
                pid: std::process::id(),
                creation_time,
            },
        };
        let mut file = os::create_new(&session.path.join(MARKER))?;
        file.write_all(&serde_json::to_vec(&marker).map_err(|e| e.to_string())?)
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(session)
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn transfer(&self) {
        self.transferred.store(true, Ordering::SeqCst);
    }
    pub fn discard(&self) -> Result<()> {
        let mut error = String::new();
        for _ in 0..100 {
            match remove(&self.path, &self.target) {
                Ok(()) => return Ok(()),
                Err(e) => error = e,
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(error)
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        if !self.transferred.load(Ordering::SeqCst) {
            let _ = self.discard();
        }
    }
}

pub fn validate(path: &Path, target: &Path) -> Result<()> {
    job::validate_absolute(path)?;
    job::validate_absolute(target)?;
    let prefix = format!(
        ".{}.update-session-",
        target
            .file_name()
            .ok_or("缺少主程序文件名")?
            .to_string_lossy()
    );
    if !os::same_path(
        path.parent().ok_or("缺少工作目录父目录")?,
        target.parent().ok_or("缺少主程序父目录")?,
    ) || !path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix(&prefix))
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        return Err("更新工作目录与主程序不匹配".into());
    }
    Ok(())
}

fn transaction_file(name: &str) -> bool {
    ["journal.json", "new.exe", "old.exe", "displaced.exe"].contains(&name)
        || name
            .strip_prefix("journal-")
            .and_then(|n| n.strip_suffix(".tmp"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        || name
            .strip_prefix("restore-")
            .and_then(|n| n.strip_suffix(".exe"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

fn flat_files(dir: &Path, allowed: impl Fn(&str) -> bool) -> Result<Vec<(PathBuf, fs::File)>> {
    fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .map(|entry| {
            let path = entry.map_err(|e| e.to_string())?.path();
            if !path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(&allowed)
            {
                return Err("工作目录含未知文件，无法清理".into());
            }
            Ok((path.clone(), os::open_read(&path, true)?))
        })
        .collect()
}

/// No recursive deletion and no following paths supplied by a downloaded manifest.
pub fn remove(path: &Path, target: &Path) -> Result<()> {
    remove_inner(path, target, false)
}

/// The helper understands the job it just executed. Retire its verified
/// transaction before handing off self-deletion, so an older installed EXE's
/// cleanup mode need not reinterpret that job (including renamed targets).
pub fn remove_transaction(path: &Path, target: &Path) -> Result<()> {
    remove_inner(path, target, true)
}

fn remove_inner(path: &Path, target: &Path, transaction_only: bool) -> Result<()> {
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    validate(path, target)?;
    let pins = os::pin_parents(&path.join(MARKER))?;
    let transaction = path.join("transaction");
    let mut files = Vec::new();
    let mut transaction_pins = None;
    if transaction.try_exists().map_err(|e| e.to_string())? {
        transaction_pins = Some(os::pin_parents(&transaction.join("journal.json"))?);
        let job: Job = job::read_json(&path.join("job.json"))?;
        job.validate_handoff()?;
        if !job.ephemeral
            || !os::same_path(&job.original_exe, target)
            || !os::same_path(job.staged_exe.parent().unwrap(), path)
        {
            return Err("清理任务与工作目录不一致".into());
        }
        let p = &job.authorization.payload;
        let current = job::hash_file(&mut os::open_read(target, true)?)?;
        let journal_path = transaction.join("journal.json");
        let complete = if journal_path.try_exists().map_err(|e| e.to_string())? {
            let journal: Journal = job::read_json(&journal_path)?;
            if journal.protocol_version != 1
                || serde_json::to_vec(&journal.job).ok() != serde_json::to_vec(&job).ok()
            {
                return Err("事务与清理任务不一致".into());
            }
            journal.phase == Phase::Complete
        } else {
            fs::read_dir(&transaction)
                .map_err(|e| e.to_string())?
                .next()
                .is_none()
        };
        if current != p.current_sha256 && !(complete && current == p.target_sha256) {
            return Err("程序尚未安全安装或恢复，保留唯一恢复副本".into());
        }
        files.extend(flat_files(&transaction, transaction_file)?);
    }
    // Validate everything before deleting anything, including the marker last.
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        let item = entry.map_err(|e| e.to_string())?.path();
        if os::same_path(&item, &transaction) {
            continue;
        }
        let name = item
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("文件名无效")?;
        if ![
            MARKER,
            "job.json",
            "CastoriceWish-Portable.exe",
            "CastoriceWish-Updater.exe",
            "update.json",
            "app-update.signed.json",
        ]
        .contains(&name)
        {
            return Err("工作目录含未知文件，无法清理".into());
        }
        files.push((item.clone(), os::open_read(&item, true)?));
    }
    files.sort_by_key(|(p, _)| match p.file_name().and_then(|n| n.to_str()) {
        Some(MARKER) => 3,
        Some("job.json") => 2,
        Some("journal.json") => 1,
        _ => 0,
    });
    // Keep the transaction record until its backup files are gone, and keep the
    // job/ownership record until the transaction directory itself is removed.
    for (file, _) in files
        .iter()
        .filter(|(file, _)| file.parent() == Some(transaction.as_path()))
    {
        fs::remove_file(file).map_err(|e| format!("更新文件清理失败：{e}"))?;
    }
    files.retain(|(file, _)| file.parent() != Some(transaction.as_path()));
    drop(transaction_pins);
    if transaction.exists() {
        fs::remove_dir(&transaction).map_err(|e| e.to_string())?;
    }
    if transaction_only {
        return Ok(());
    }
    for (file, _) in &files {
        fs::remove_file(file).map_err(|e| format!("更新文件清理失败：{e}"))?;
    }
    drop(files);
    drop(pins);
    fs::remove_dir(path).map_err(|e| e.to_string())
}

pub fn spawn_cleaner(path: &Path, target: &Path, owner_image: &Path) -> Result<()> {
    validate(path, target)?;
    let (_, creation, _) = os::process_info(std::process::id())?;
    use std::os::windows::process::CommandExt;
    Command::new(target)
        .current_dir(target.parent().ok_or("缺少主程序父目录")?)
        .arg("--cleanup-update")
        .arg(path)
        .arg(std::process::id().to_string())
        .arg(creation)
        .arg(owner_image)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("无法启动更新清理进程：{e}"))?;
    Ok(())
}

/// Recover abandoned one-shot downloads after an abnormal process exit. Active
/// main/helper processes and any unresolved replacement keep their workspace.
pub fn sweep(target: &Path) -> Result<()> {
    let prefix = format!(
        ".{}.update-session-",
        target.file_name().ok_or("缺少文件名")?.to_string_lossy()
    );
    for entry in fs::read_dir(target.parent().ok_or("缺少父目录")?).map_err(|e| e.to_string())?
    {
        let path = entry.map_err(|e| e.to_string())?.path();
        if !path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(&prefix))
        {
            continue;
        }
        if validate(&path, target).is_err() {
            continue;
        }
        let Ok(_pins) = os::pin_parents(&path.join(MARKER)) else {
            continue;
        };
        let Ok(marker) = job::read_json::<Marker>(&path.join(MARKER)) else {
            continue;
        };
        if marker.schema != 1
            || !os::same_path(&marker.target, target)
            || os::wait_process(&marker.owner, target, 0).is_err()
            || os::ensure_not_running(&path.join("CastoriceWish-Updater.exe")).is_err()
        {
            continue;
        }
        drop(_pins);
        remove(&path, target)?;
    }
    Ok(())
}

/// Called before Tauri/WebView/storage initialization. The installed EXE is the
/// cleaner's image, so no script or additional cleanup executable is left behind.
pub fn cleanup_entry() -> Option<Result<()>> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--cleanup-update")) {
        return None;
    }
    Some((|| {
        let path = PathBuf::from(args.next().ok_or("缺少工作目录")?);
        let pid = args
            .next()
            .and_then(|s| s.to_str().and_then(|s| s.parse().ok()))
            .ok_or("无效清理进程身份")?;
        let creation_time = args
            .next()
            .and_then(|s| s.into_string().ok())
            .ok_or("缺少进程创建时间")?;
        let image = PathBuf::from(args.next().ok_or("缺少进程路径")?);
        if args.next().is_some() {
            return Err("多余清理参数".into());
        }
        let target = std::env::current_exe().map_err(|e| e.to_string())?;
        validate(&path, &target)?;
        let _pins = os::pin_parents(&path.join(MARKER))?;
        let marker: Marker = job::read_json(&path.join(MARKER))?;
        if marker.schema != 1
            || !os::same_path(&marker.target, &target)
            || (!os::same_path(&image, &target)
                && !os::same_path(&image, &path.join("CastoriceWish-Updater.exe")))
        {
            return Err("清理来源不匹配".into());
        }
        drop(_pins);
        os::wait_process(&Process { pid, creation_time }, &image, 300_000)?;
        for _ in 0..300 {
            if remove(&path, &target).is_ok() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err("更新文件仍被占用，清理未完成".into())
    })())
}
