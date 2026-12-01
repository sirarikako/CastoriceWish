//! Native verified artifacts queue installation; the successful close transaction launches it.
use crate::app_update_download::VerifiedUpdate;
use castoricewish_updater::{
    job::{Job, Process},
    platform,
    startup::{ReadyEvent, READY_TIMEOUT_MS},
};
use std::{
    fs::File,
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

#[cfg(test)]
pub trait UpdateInstaller {
    fn handoff(&self, update: &VerifiedUpdate) -> Result<(), String>;
}
#[cfg(test)]
pub struct PendingHelper;
#[cfg(test)]
impl UpdateInstaller for PendingHelper {
    fn handoff(&self, _: &VerifiedUpdate) -> Result<(), String> {
        Err("助手尚未就绪".into())
    }
}
struct Prepared {
    job: Job,
    _original: File,
    _staged: File,
    _parents: Vec<File>,
    session: std::sync::Arc<castoricewish_updater::session::Session>,
}
#[derive(Default)]
pub struct Installs(Mutex<Option<Prepared>>, AtomicBool);
impl Installs {
    pub fn cleanup_after_ready(&self, app: tauri::AppHandle) {
        if self.1.swap(true, Ordering::SeqCst) {
            return;
        }
        tauri::async_runtime::spawn(async move {
            // The helper observes the launched process for two seconds before committing.
            // Retry on its exclusive lock or a still-mapped helper image, off the UI thread.
            for _ in 0..30 {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let Ok(target) = std::env::current_exe() else {
                    return;
                };
                let Ok(cache) = crate::app_update_download::legacy_cache_root(&app) else {
                    return;
                };
                let result = tauri::async_runtime::spawn_blocking(move || {
                    castoricewish_updater::session::sweep(&target)?;
                    let report = castoricewish_updater::cleanup::after_ready(
                        &target,
                        env!("CARGO_PKG_VERSION"),
                        &cache,
                        &std::env::temp_dir(),
                    )?;
                    castoricewish_updater::cleanup::discard_legacy_downloads(&cache)?;
                    Ok::<_, String>(report)
                })
                .await;
                if matches!(result, Ok(Ok(ref report)) if report.retained == 0) {
                    return;
                }
            }
        });
    }
    pub fn cancel(&self) {
        if let Ok(mut s) = self.0.lock() {
            *s = None;
        }
    }
    pub fn queue(&self, update: &VerifiedUpdate) -> Result<(), String> {
        let mut state = self.0.lock().map_err(|_| "安装服务繁忙。")?;
        if state.is_some() {
            return Err("已有安装正在等待安全关闭。".into());
        }
        let original = std::env::current_exe().map_err(|_| "无法确定当前程序。")?;
        let mut parents = platform::pin_parents(&original)?;
        parents.extend(platform::pin_parents(update.path())?);
        let mut current = platform::open_read(&original, false)?;
        let hash = castoricewish_updater::job::hash_file(&mut current)?;
        let auth = update.authorization_for(env!("CARGO_PKG_VERSION"), &hash)?;
        auth.verify()?;
        let (_, creation_time, image) = platform::process_info(std::process::id())?;
        if !platform::same_path(&image, &original) {
            return Err("当前进程映像不一致。".into());
        }
        let job = Job {
            protocol_version: 1,
            current_version: env!("CARGO_PKG_VERSION").into(),
            target_version: update.version().into(),
            original_exe: original,
            staged_exe: update.path().into(),
            sha256: auth.payload.target_sha256.clone(),
            process: Process {
                pid: std::process::id(),
                creation_time,
            },
            restart: true,
            ephemeral: true,
            authorization: auth,
        };
        job.validate_handoff()?;
        let current = platform::verify_exe(&job.original_exe, &hash, &job.current_version, None)?;
        let staged = platform::verify_exe(
            &job.staged_exe,
            &job.sha256,
            &job.target_version,
            Some(job.authorization.payload.target_size),
        )?;
        *state = Some(Prepared {
            job,
            _original: current,
            _staged: staged,
            _parents: parents,
            session: update.session().clone(),
        });
        Ok(())
    }
    pub fn launch(
        &self,
        diagnostics_directory: &Path,
        waiting_for_window: impl FnOnce(),
    ) -> Result<bool, String> {
        let state = self.0.lock().map_err(|_| "安装服务繁忙。")?;
        let Some(prepared) = state.as_ref() else {
            return Ok(false);
        };
        let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/embedded-updater.exe"));
        let hash = include_str!(concat!(env!("OUT_DIR"), "/embedded-updater.sha256"));
        let dir = prepared.session.path();
        let exe = dir.join("CastoriceWish-Updater.exe");
        let _parents = platform::pin_parents(&exe)?;
        let mut file = platform::create_new(&exe)?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| "无法释放更新助手。")?;
        drop(file);
        let mut helper = platform::open_read(&exe, false)?;
        if castoricewish_updater::job::hash_file(&mut helper)? != hash {
            return Err("更新助手来源校验失败。".into());
        }
        let path = dir.join("job.json");
        let mut file = platform::create_new(&path)?;
        serde_json::to_writer(&mut file, &prepared.job).map_err(|_| "无法写入更新任务。")?;
        file.sync_all().map_err(|_| "无法保存更新任务。")?;
        drop(file);
        let _job = platform::open_read(&path, false)?;
        let ready = ReadyEvent::create()?;
        let started = std::time::Instant::now();
        let mut child = Command::new(&exe)
            .arg("--job")
            .arg(&path)
            .arg("--ready-event")
            .arg(ready.name())
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动更新助手：{e}"))?;
        waiting_for_window();
        let result = ready.wait(&child, READY_TIMEOUT_MS);
        crate::diagnostics::record(
            diagnostics_directory,
            "update.helper.ready",
            serde_json::json!({"success":result.is_ok(),"elapsedMs":started.elapsed().as_millis()}),
        );
        if let Err(error) = result {
            // The old process and its pinned EXE are still alive. The helper must
            // wait for this process before creating a transaction or replacing it.
            // Reap this unaccepted helper before releasing its session files.
            if child
                .try_wait()
                .map_err(|e| format!("无法检查更新助手：{e}"))?
                .is_none()
            {
                child
                    .kill()
                    .map_err(|e| format!("{error}；无法结束未交接的助手：{e}"))?;
            }
            child
                .wait()
                .map_err(|e| format!("{error}；无法确认助手已退出：{e}"))?;
            return Err(error);
        }
        prepared.session.transfer();
        // Original/staged handles remain pinned until this process truly exits.
        Ok(true)
    }
}
