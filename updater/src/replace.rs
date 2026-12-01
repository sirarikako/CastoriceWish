use crate::{
    job::{self, Job},
    platform as os, Result,
};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Seek, Write},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Debug)]
pub struct Outcome {
    pub restarted_pid: Option<u32>,
    pub backup: PathBuf,
    // Process creation plus a brief early-exit observation is NOT an application health check.
    pub health_confirmed: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Journal {
    pub(crate) protocol_version: u32,
    pub(crate) phase: Phase,
    pub(crate) job: Job,
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    Prepared,
    Installed,
    Launching,
    Complete,
    RolledBack,
}

pub fn transaction_dir(target: &Path) -> PathBuf {
    target.with_file_name(format!(
        ".{}.update",
        target.file_name().unwrap().to_string_lossy()
    ))
}

pub fn job_transaction_dir(job: &Job) -> PathBuf {
    if job.ephemeral {
        job.staged_exe.parent().unwrap().join("transaction")
    } else {
        transaction_dir(&job.original_exe)
    }
}

fn write_journal(dir: &Path, journal: &Journal) -> Result<()> {
    let temporary = dir.join(format!("journal-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = os::create_new(&temporary)?;
    file.write_all(&serde_json::to_vec(journal).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    let target = dir.join("journal.json");
    if target.try_exists().map_err(|e| e.to_string())? {
        os::open_read(&target, true)?;
    }
    os::move_file(&temporary, &target, true)
}

fn copy_verified(mut source: &File, target: &Path, hash: &str) -> Result<()> {
    let mut file = os::create_new(target)?;
    source.rewind().map_err(|e| e.to_string())?;
    std::io::copy(&mut source, &mut file).map_err(|e| format!("复制文件失败：{e}"))?;
    file.sync_all().map_err(|e| e.to_string())?;
    if job::hash_file(&mut file)? != hash {
        return Err("复制后的文件校验失败".into());
    }
    Ok(())
}

fn hash_at(path: &Path) -> Result<Option<String>> {
    match path.try_exists().map_err(|e| e.to_string())? {
        false => Ok(None),
        true => Ok(Some(job::hash_file(&mut os::open_read(path, true)?)?)),
    }
}

fn rollback(dir: &Path, journal: &mut Journal) -> Result<()> {
    let target = &journal.job.original_exe;
    let p = &journal.job.authorization.payload;
    let _old = os::verify_exe(
        &dir.join("old.exe"),
        &p.current_sha256,
        &p.current_version,
        None,
    )?;
    os::ensure_not_running(target)?;
    let current = hash_at(target)?;
    if current.as_deref() != Some(&p.current_sha256) {
        if current.as_deref().is_some_and(|h| h != p.target_sha256) {
            return Err("目标已被外部修改，保留备份并停止自动恢复".into());
        }
        let restoration = dir.join(format!("restore-{}.exe", uuid::Uuid::new_v4()));
        copy_verified(&_old, &restoration, &p.current_sha256)?;
        os::move_file(&restoration, target, true)?;
    }
    os::verify_exe(target, &p.current_sha256, &p.current_version, None)?;
    journal.phase = Phase::RolledBack;
    write_journal(dir, journal)
}

// Called under the target's exclusive lock, before trusting the current EXE's version.
fn recover_or_archive(dir: &Path, job: &Job) -> Result<()> {
    if !dir.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let pin = os::pin_parents(&dir.join("journal.json"))?;
    let journal_path = dir.join("journal.json");
    if journal_path.try_exists().map_err(|e| e.to_string())? {
        let mut journal: Journal = job::read_json(&journal_path)?;
        journal.job.validate()?;
        if journal.protocol_version != 1
            || !os::same_path(&journal.job.original_exe, &job.original_exe)
        {
            return Err("恢复记录与目标路径不一致".into());
        }
        if journal.phase != Phase::Complete && journal.phase != Phase::RolledBack {
            rollback(dir, &mut journal).map_err(|e| format!("中断任务恢复失败，备份保留：{e}"))?;
            return Err("已从中断任务恢复旧 EXE；请重新运行本次更新".into());
        }
        // A terminal journal describes a past update. The user may since have copied
        // another portable version back. Only the new job may authorize replacement;
        // verify both inputs before preserving the old transaction as history.
        let _stage_parents = os::pin_parents(&job.staged_exe)?;
        let p = &job.authorization.payload;
        let _current = os::verify_exe(
            &job.original_exe,
            &p.current_sha256,
            &p.current_version,
            None,
        )
        .map_err(|e| format!("当前 EXE 与本次更新任务不一致，历史事务及备份已保留：{e}"))?;
        let _staged = os::verify_exe(
            &job.staged_exe,
            &p.target_sha256,
            &p.target_version,
            Some(p.target_size),
        )
        .map_err(|e| format!("本次更新包校验失败，历史事务及备份已保留：{e}"))?;
    } else {
        // No durable prepared journal means replacement was never entered.
        let p = &job.authorization.payload;
        os::verify_exe(
            &job.original_exe,
            &p.current_sha256,
            &p.current_version,
            None,
        )?;
    }
    drop(pin);
    let archive = dir.with_file_name(format!(
        "{}.history-{}",
        dir.file_name().unwrap().to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    os::move_file(dir, &archive, false)
}

fn failpoint(_point: &str) -> Result<()> {
    #[cfg(feature = "test-trust")]
    if std::env::var("CW_UPDATER_TEST_GATE").ok().as_deref() == Some(_point) {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, WAIT_OBJECT_0},
            System::Threading::{CreateEventW, WaitForSingleObject},
        };
        let name = os::wide(format!(
            "Local\\CastoriceWishUpdaterGate-{}",
            std::process::id()
        ));
        let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) };
        if event.is_null() {
            return Err(os::error("无法创建隔离测试同步事件"));
        }
        let result = unsafe { WaitForSingleObject(event, 10_000) };
        unsafe {
            CloseHandle(event);
        }
        if result != WAIT_OBJECT_0 {
            return Err("隔离测试同步超时".into());
        }
    }
    #[cfg(feature = "test-trust")]
    if std::env::var("CW_UPDATER_TEST_FAILPOINT").ok().as_deref() == Some(_point) {
        return Err(format!("隔离测试故障：{_point}"));
    }
    #[cfg(feature = "test-trust")]
    if std::env::var("CW_UPDATER_TEST_CRASH").ok().as_deref() == Some(_point) {
        std::process::exit(86);
    }
    Ok(())
}

pub fn execute(job: Job, before_restart: impl FnOnce()) -> Result<Outcome> {
    job.validate()?;
    let _parents = os::pin_parents(&job.original_exe)?;
    let lock_path = job.original_exe.with_file_name(format!(
        ".{}.update.lock",
        job.original_exe.file_name().unwrap().to_string_lossy()
    ));
    let _lock = os::lock(&lock_path)?;
    let dir = job_transaction_dir(&job);
    recover_or_archive(&dir, &job)?;
    let _stage_parents = os::pin_parents(&job.staged_exe)?;
    let p = &job.authorization.payload;
    let old = os::verify_exe(
        &job.original_exe,
        &p.current_sha256,
        &p.current_version,
        None,
    )?;
    let new = os::verify_exe(
        &job.staged_exe,
        &p.target_sha256,
        &p.target_version,
        Some(p.target_size),
    )?;
    os::wait_process(&job.process, &job.original_exe, 120_000)?;
    os::ensure_not_running(&job.original_exe)?;
    std::fs::create_dir(&dir).map_err(|e| format!("无法创建目标卷暂存目录：{e}"))?;
    let _transaction_pin = os::pin_parents(&dir.join("journal.json"))?;
    copy_verified(&new, &dir.join("new.exe"), &p.target_sha256)?;
    copy_verified(&old, &dir.join("old.exe"), &p.current_sha256)?;
    os::verify_exe(
        &dir.join("new.exe"),
        &p.target_sha256,
        &p.target_version,
        Some(p.target_size),
    )?;
    os::verify_exe(
        &dir.join("old.exe"),
        &p.current_sha256,
        &p.current_version,
        None,
    )?;
    // Keep the original read handle open (no write sharing) until the last moment.
    os::verify_exe(
        &job.original_exe,
        &p.current_sha256,
        &p.current_version,
        None,
    )?;
    let mut journal = Journal {
        protocol_version: 1,
        phase: Phase::Prepared,
        job: job.clone(),
    };
    write_journal(&dir, &journal)?;
    failpoint("prepared")?;
    let result = (|| {
        os::ensure_not_running(&job.original_exe)?;
        drop(old);
        failpoint("replace")?;
        os::replace(
            &job.original_exe,
            &dir.join("new.exe"),
            &dir.join("displaced.exe"),
        )?;
        failpoint("afterReplace")?;
        // Pin the installed pathname against writes AND deletion until CreateProcess/observation.
        // This also protects the interval spent waiting for the minimum UI display time.
        let _installed_pin = os::open_read(&job.original_exe, false)?;
        os::verify_exe(
            &job.original_exe,
            &p.target_sha256,
            &p.target_version,
            Some(p.target_size),
        )?;
        journal.phase = Phase::Installed;
        write_journal(&dir, &journal)?;
        failpoint("installed")?;
        before_restart();
        let pid = if job.restart {
            journal.phase = Phase::Launching;
            write_journal(&dir, &journal)?;
            failpoint("spawn")?;
            let mut child = Command::new(&job.original_exe)
                .current_dir(job.original_exe.parent().unwrap())
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| format!("新版无法启动：{e}"))?;
            failpoint("afterSpawn")?;
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::{
                Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
                System::Threading::WaitForSingleObject,
            };
            match unsafe { WaitForSingleObject(child.as_raw_handle(), 2000) } {
                WAIT_OBJECT_0 => {
                    return Err(format!(
                        "新版启动后提前退出（{}），未确认应用健康",
                        child.wait().map(|s| s.to_string()).unwrap_or_default()
                    ))
                }
                WAIT_TIMEOUT => {}
                _ => return Err(os::error("无法观察新版启动进程")),
            }
            Some(child.id())
        } else {
            None
        };
        journal.phase = Phase::Complete;
        write_journal(&dir, &journal)?;
        Ok(Outcome {
            restarted_pid: pid,
            backup: dir.join("old.exe"),
            health_confirmed: false,
        })
    })();
    match result {
        Ok(outcome) => Ok(outcome),
        Err(e) => match rollback(&dir, &mut journal) {
            Ok(()) => Err(format!("{e}；旧 EXE 已校验并恢复")),
            Err(recovery) => Err(format!(
                "{e}；自动恢复未完成：{recovery}。请保留更新目录内 old.exe"
            )),
        },
    }
}
