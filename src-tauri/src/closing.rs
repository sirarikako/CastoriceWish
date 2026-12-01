//! One native close transaction. ACK only advances a phase; destruction ends monitoring.
use crate::{capture_window, diagnostics, persist_window, stop_sync, AppResult, Runtime};
use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde_json::json;
use std::sync::atomic::Ordering;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, WebviewWindow};

pub const WATCHDOG: Duration = Duration::from_secs(10);
pub const STEP_TIMEOUT: Duration = Duration::from_secs(5);
const WAIT_AGAIN: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Frontend,
    Draining,
    Blocked,
    Prepared,
    Handoff,
    Closing,
    Destroyed,
}
pub struct Transaction {
    pub generation: u64,
    pub phase: Phase,
    pub recovery: bool,
    pub worker: bool,
    pub dialog: bool,
    pub deadline: Instant,
    pub stage: &'static str,
    retry_frontend: bool,
    health_notice: bool,
    handoff_wait_until: Option<Instant>,
}
pub struct Closing(pub Mutex<Transaction>);
impl Default for Closing {
    fn default() -> Self {
        Self(Mutex::new(Transaction {
            generation: 0,
            phase: Phase::Idle,
            recovery: false,
            worker: false,
            dialog: false,
            deadline: Instant::now(),
            stage: "idle",
            retry_frontend: false,
            health_notice: false,
            handoff_wait_until: None,
        }))
    }
}
impl Closing {
    pub fn lock(&self) -> std::sync::MutexGuard<'_, Transaction> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    // Retrying the frontend is safe only when no native drain is running.
    pub fn request(&self, now: Instant) -> Option<u64> {
        let mut s = self.lock();
        if s.phase == Phase::Destroyed {
            return None;
        }
        if s.health_notice && !s.recovery && !s.dialog && !s.worker {
            s.health_notice = false;
            s.phase = Phase::Idle;
        }
        if s.phase == Phase::Idle
            || (!s.worker
                && !s.dialog
                && !s.recovery
                && (s.phase == Phase::Blocked || s.retry_frontend))
        {
            s.generation += 1;
            s.phase = Phase::Frontend;
            s.stage = "frontend";
            s.retry_frontend = false;
            s.deadline = now + WATCHDOG;
            Some(s.generation)
        } else {
            if !s.dialog && s.phase != Phase::Frontend {
                s.deadline = now;
            }
            None
        }
    }
    pub fn notice_health(&self, now: Instant) {
        let mut s = self.lock();
        if s.phase != Phase::Idle {
            return;
        }
        s.generation += 1;
        s.phase = Phase::Frontend;
        s.stage = "frontend-health";
        s.health_notice = true;
        s.deadline = now;
    }
    pub fn resume_health(&self) {
        let mut s = self.lock();
        if s.health_notice && !s.recovery && !s.dialog && !s.worker {
            s.health_notice = false;
            s.phase = Phase::Idle;
            s.stage = "idle";
        }
    }
    pub fn ack(&self, generation: u64, success: bool) -> bool {
        let mut s = self.lock();
        if s.generation != generation || s.phase != Phase::Frontend || s.recovery {
            return false;
        }
        if !success {
            s.phase = Phase::Blocked;
            s.stage = "frontend-save-failed";
            return false;
        }
        s.phase = Phase::Draining;
        s.stage = "stop-sync";
        s.worker = true;
        true
    }
    pub fn prompt(&self, now: Instant) -> Option<(u64, &'static str)> {
        let mut s = self.lock();
        if s.dialog
            || matches!(s.phase, Phase::Idle | Phase::Destroyed | Phase::Prepared)
            || (s.phase == Phase::Handoff && s.handoff_wait_until.is_some_and(|until| now < until))
            || now < s.deadline
        {
            return None;
        }
        s.dialog = true;
        Some((s.generation, s.stage))
    }
    // A dialog may race successful drain. Prepared data always wins over its stale answer.
    pub fn answer(&self, generation: u64, recover: bool, now: Instant) -> bool {
        let mut s = self.lock();
        if s.generation != generation || !s.dialog {
            return false;
        }
        s.dialog = false;
        s.deadline = now + if recover { WATCHDOG } else { WAIT_AGAIN };
        if matches!(
            s.phase,
            Phase::Prepared | Phase::Handoff | Phase::Closing | Phase::Destroyed
        ) {
            return false;
        }
        if recover {
            s.recovery = true;
        } else {
            s.retry_frontend = true;
        }
        if s.recovery && !s.worker {
            s.worker = true;
            s.phase = Phase::Draining;
            return true;
        }
        false
    }
    pub fn stage(&self, generation: u64, stage: &'static str) -> bool {
        let mut s = self.lock();
        if s.generation != generation || s.phase == Phase::Destroyed {
            return false;
        }
        s.stage = stage;
        true
    }
    pub fn finished(&self, generation: u64, success: bool) {
        let mut s = self.lock();
        if s.generation != generation || s.phase == Phase::Destroyed {
            return;
        }
        s.worker = false;
        s.phase = if success {
            Phase::Prepared
        } else {
            Phase::Blocked
        };
    }
    pub fn finalize(&self) -> bool {
        let mut s = self.lock();
        if s.dialog || s.phase != Phase::Prepared {
            return false;
        }
        s.phase = Phase::Handoff;
        s.stage = "update-helper-start";
        s.handoff_wait_until = None;
        // Keep the original deadline: posting a close is not window destruction.
        true
    }
    pub fn handoff_ready(&self) {
        let mut s = self.lock();
        if s.phase == Phase::Handoff {
            s.phase = Phase::Closing;
            s.stage = "window-close";
        }
    }
    pub fn handoff_waiting(&self, now: Instant) {
        let mut s = self.lock();
        if s.phase == Phase::Handoff {
            s.handoff_wait_until = Some(
                now + Duration::from_millis(
                    castoricewish_updater::startup::READY_TIMEOUT_MS as u64,
                ),
            );
        }
    }
}

/// Only cancel-safe waits belong here. Never wrap a mutating disk operation in timeout.
async fn step<T>(
    runtime: &Runtime,
    generation: u64,
    stage: &'static str,
    timeout: Duration,
    future: impl std::future::Future<Output = T>,
) -> Result<T, String> {
    runtime.closing.stage(generation, stage);
    diagnostics::record(
        runtime.store.directory(),
        "close.stage",
        json!({"generation":generation,"stage":stage}),
    );
    #[cfg(debug_assertions)]
    let future = async {
        crate::close_faults::point(runtime.store.directory(), stage).await;
        future.await
    };
    tokio::time::timeout(timeout, future)
        .await
        .map_err(|_| "关闭步骤等待超时；尚有任务未结束，已保留窗口和现有档案。".into())
}

async fn drain(
    runtime: &Runtime,
    generation: u64,
    timeout: Duration,
    capture: impl FnOnce() -> AppResult<()>,
) -> AppResult<()> {
    step(
        runtime,
        generation,
        "gallery-stop",
        timeout,
        runtime.gallery.shutdown(),
    )
    .await??;
    step(
        runtime,
        generation,
        "stop-sync",
        timeout,
        stop_sync(runtime),
    )
    .await?;
    let _operation = step(
        runtime,
        generation,
        "operations-lock",
        timeout,
        runtime.operations.write(),
    )
    .await?;
    runtime.close_sealed.store(true, Ordering::SeqCst);
    runtime.window_generation.fetch_add(1, Ordering::SeqCst);
    let flushed = step(runtime, generation, "flush", timeout, runtime.store.flush()).await?;
    if !runtime.closing.lock().recovery {
        flushed?;
    }
    step(runtime, generation, "window-state", timeout, async {}).await?;
    // Once actual I/O starts it retains the operation guard until it really finishes.
    let bounds = capture().and_then(|()| persist_window(runtime));
    if !runtime.closing.lock().recovery {
        bounds?;
    }
    Ok(())
}

pub fn request_close(window: &WebviewWindow, recovery_entry: bool) {
    let runtime = window.state::<Runtime>();
    if let Some(generation) = runtime.closing.request(Instant::now()) {
        runtime.close_sealed.store(false, Ordering::SeqCst);
        runtime.close_waiting.store(true, Ordering::SeqCst);
        runtime.activity_generation.fetch_add(1, Ordering::SeqCst);
        runtime.banner_cancel.cancel();
        runtime.gallery.stop();
        if let Ok(task) = runtime.sync_task.lock() {
            if let Some(task) = task.as_ref() {
                task.token.cancel();
            }
        }
        diagnostics::record(
            runtime.store.directory(),
            "close.request",
            json!({"generation":generation}),
        );
        if !runtime.health.failed() {
            let _ = window.emit("before-close", json!({"generation":generation}));
        }
    }
    if recovery_entry || runtime.health.failed() {
        runtime.closing.lock().deadline = Instant::now();
    }
}

pub fn start_drain(window: WebviewWindow, generation: u64) {
    // No task is aborted during a commit. The watchdog is independent of this worker.
    tauri::async_runtime::spawn(async move {
        let runtime = window.state::<Runtime>();
        let result = drain(&runtime, generation, STEP_TIMEOUT, || {
            capture_window(&window, &runtime)
        })
        .await;
        diagnostics::record(
            runtime.store.directory(),
            "close.drain",
            json!({"generation":generation,"success":result.is_ok(),"recovery":runtime.closing.lock().recovery}),
        );
        if result.is_err() {
            window
                .state::<crate::app_update_install::Installs>()
                .cancel();
            let _ = window.emit(
                "app-update-install-error",
                json!({"message":"安全关闭未完成，更新已停止，请重新下载后重试。"}),
            );
            runtime.closing.lock().deadline = Instant::now();
        }
        runtime.closing.finished(generation, result.is_ok());
        finalize(&window);
    });
}

fn finalize(window: &WebviewWindow) {
    let runtime = window.state::<Runtime>();
    if runtime.closing.finalize() {
        let installs = window.state::<crate::app_update_install::Installs>();
        let launching = installs
            .launch(runtime.store.directory(), || {
                runtime.closing.handoff_waiting(Instant::now())
            })
            .and_then(|installed| {
                if !installed {
                    window
                        .state::<crate::app_update_download::Downloads>()
                        .shutdown()?;
                }
                Ok(())
            });
        if let Err(message) = launching {
            installs.cancel();
            runtime.close_sealed.store(false, Ordering::SeqCst);
            runtime.close_waiting.store(false, Ordering::SeqCst);
            let generation = runtime.closing.lock().generation;
            runtime.closing.finished(generation, false);
            let _ = window.emit("close-abort", json!({"message":message}));
            let _ = window.emit("app-update-install-error", json!({"message":message}));
            return;
        }
        runtime.closing.handoff_ready();
        runtime.close_allowed.store(true, Ordering::SeqCst);
        diagnostics::record(
            runtime.store.directory(),
            "close.prepared",
            json!({"recovery":runtime.closing.lock().recovery}),
        );
        let _ = window.close();
    }
}

fn offer_recovery(window: WebviewWindow, generation: u64, stage: &'static str) {
    // The prompt must remain operable even if native I/O occupies the async executor.
    std::thread::spawn(move || {
        let runtime = window.state::<Runtime>();
        let _modal = runtime.health.modal();
        let description = format!("界面可能失去响应，或关闭任务仍在等待。当前阶段：{stage}。\n\n可以继续等待，或仅保留已安全落盘的档案和备份后关闭。最近未保存的修改可能丢失。\n\n若原生写入或系统 I/O 仍未结束，程序会保留窗口并继续提示，不能安全关闭时不会强制终止进程。");
        let answer = MessageDialog::new()
            .set_parent(&window)
            .set_title("关闭恢复")
            .set_description(description)
            .set_level(MessageLevel::Warning)
            .set_buttons(MessageButtons::OkCancelCustom(
                "继续等待".into(),
                "保留已保存档案并关闭".into(),
            ))
            .show();
        let recover = answer == MessageDialogResult::Custom("保留已保存档案并关闭".into());
        // Recovery close never installs an update after an incomplete frontend save.
        if recover {
            window
                .state::<crate::app_update_install::Installs>()
                .cancel();
        }
        let start = runtime.closing.answer(generation, recover, Instant::now());
        if recover && runtime.closing.lock().recovery {
            runtime.close_waiting.store(true, Ordering::SeqCst);
            runtime.banner_cancel.cancel();
            if let Ok(task) = runtime.sync_task.lock() {
                if let Some(task) = task.as_ref() {
                    task.token.cancel();
                }
            }
            runtime.close_sealed.store(true, Ordering::SeqCst);
            runtime.activity_generation.fetch_add(1, Ordering::SeqCst);
            let _ = window.emit("close-abort", json!({"generation":generation}));
        }
        diagnostics::record(
            runtime.store.directory(),
            "close.recovery-choice",
            json!({"generation":generation,"recover":recover}),
        );
        if start {
            start_drain(window.clone(), generation);
        }
        if runtime.closing.lock().phase == Phase::Closing {
            let _ = window.close();
        }
        finalize(&window);
    });
}

pub fn start_watchdog(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    #[cfg(windows)]
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    // Independent OS timer: renderer/IPC tasks and synchronous archive I/O cannot starve it.
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let Some(window) = app.get_webview_window("main") else {
            break;
        };
        let runtime = app.state::<Runtime>();
        if runtime.closing.lock().phase == Phase::Destroyed {
            break;
        }
        #[cfg(windows)]
        let suppressed = unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetWindowLongPtrW, IsIconic, GWL_STYLE, WS_DISABLED,
            };
            IsIconic(hwnd as _) != 0
                || GetWindowLongPtrW(hwnd as _, GWL_STYLE) & WS_DISABLED as isize != 0
        };
        #[cfg(not(windows))]
        let suppressed = false;
        let (nonce, offer) = runtime.health.lock().tick(Instant::now(), suppressed);
        if let Some(nonce) = nonce {
            let _ = window.emit("frontend-probe", json!({"nonce":nonce}));
        }
        // A health warning alone is not a close request. Keep normal work available if
        // the page recovers after the user chooses to wait.
        if offer {
            runtime.closing.notice_health(Instant::now());
        }
        if !runtime.health.failed() {
            runtime.closing.resume_health();
        }
        finalize(&window);
        if let Some((generation, stage)) = runtime.closing.prompt(Instant::now()) {
            offer_recovery(window, generation, stage);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn fixture() -> (tempfile::TempDir, Runtime) {
        let directory = tempfile::tempdir().unwrap();
        let runtime = crate::new_runtime(directory.path().into());
        (directory, runtime)
    }
    fn state() -> serde_json::Value {
        serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap()
    }
    fn begin(runtime: &Runtime) -> u64 {
        let id = runtime.closing.request(Instant::now()).unwrap();
        assert!(runtime.closing.ack(id, true));
        id
    }
    const SHORT: Duration = Duration::from_millis(30);
    #[test]
    fn heartbeat_notice_can_resume_healthy_page_without_starting_a_close_transaction() {
        let s = Closing::default();
        let now = Instant::now();
        s.notice_health(now);
        let (id, _) = s.prompt(now).unwrap();
        s.resume_health();
        assert_eq!(s.lock().phase, Phase::Frontend);
        assert!(!s.answer(id, false, now));
        s.resume_health();
        assert_eq!(s.lock().phase, Phase::Idle);
        let next = s.request(now).unwrap();
        assert!(next > id);
        assert!(s.ack(next, true));
    }
    #[tokio::test]
    async fn health_recovery_retry_preserves_transaction_and_committed_archive() {
        let (dir, runtime) = fixture();
        runtime.store.save(state()).await.unwrap();
        runtime.store.save(state()).await.unwrap();
        let main = fs::read(dir.path().join("state.json")).unwrap();
        let backup = fs::read(dir.path().join("state.backup.json")).unwrap();
        let now = Instant::now();
        runtime.closing.notice_health(now);
        let (id, _) = runtime.closing.prompt(now).unwrap();
        assert!(runtime.closing.answer(id, true, now));
        // The native recovery choice seals new saves before waiting for accepted work.
        runtime.close_sealed.store(true, Ordering::SeqCst);
        let guard = runtime.operations.read().await;
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        runtime.closing.finished(id, false);

        let now = Instant::now();
        // A repeated close must not start a frontend transaction and reopen its save gate.
        assert_eq!(runtime.closing.request(now), None);
        assert_eq!(runtime.closing.lock().generation, id);
        assert!(!runtime.closing.ack(id, true));
        assert_eq!(runtime.closing.prompt(now), Some((id, "operations-lock")));
        assert!(runtime.closing.answer(id, true, now));
        drop(guard);
        drain(&runtime, id, SHORT, || Ok(())).await.unwrap();
        runtime.closing.finished(id, true);
        assert!(runtime.closing.finalize());
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), main);
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            backup
        );
    }
    #[tokio::test]
    async fn renderer_takeover_fences_queued_old_load_save_and_keeps_new_archive_and_backup() {
        let (dir, runtime) = fixture();
        runtime.store.save(state()).await.unwrap();
        runtime.store.save(state()).await.unwrap();
        let old = uuid::Uuid::new_v4().to_string();
        let new = uuid::Uuid::new_v4().to_string();
        runtime.page_generation.store(1, Ordering::SeqCst);
        crate::load_archive(&runtime, old.clone(), 1).await.unwrap();
        // Hold an actual operation lock and queue the new renderer's exclusive read first.
        let guard = runtime.operations.write().await;
        runtime.page_generation.store(2, Ordering::SeqCst);
        let load = crate::load_archive(&runtime, new.clone(), 2);
        tokio::pin!(load);
        assert!(tokio::time::timeout(SHORT, &mut load).await.is_err());
        let stale = crate::save_archive(&runtime, state(), &old, 1);
        tokio::pin!(stale);
        assert!(tokio::time::timeout(SHORT, &mut stale).await.is_err());
        drop(guard);
        load.await.unwrap();
        assert!(stale.await.is_err());
        let mut next = state();
        next["settings"]["appName"] = json!("新页面有效档案");
        crate::save_archive(&runtime, next, &new, 2).await.unwrap();
        let main = fs::read(dir.path().join("state.json")).unwrap();
        let backup = fs::read(dir.path().join("state.backup.json")).unwrap();
        assert!(crate::load_archive(&runtime, old.clone(), 1).await.is_err());
        assert!(crate::save_archive(&runtime, state(), &old, 1)
            .await
            .is_err());
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), main);
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            backup
        );
    }
    #[test]
    fn watchdog_covers_ack_drain_and_posted_close_until_destroyed() {
        let s = Closing::default();
        let mut now = Instant::now();
        let id = s.request(now).unwrap();
        assert_eq!(s.request(now), None);
        assert!(s.ack(id, true));
        assert!(!s.ack(id, true));
        for stage in ["stop-sync", "operations-lock", "flush", "window-state"] {
            s.stage(id, stage);
            assert_eq!(s.prompt(now + WATCHDOG), Some((id, stage)));
            assert!(s.prompt(now + WATCHDOG).is_none());
            assert!(!s.answer(id, false, now));
            now += WAIT_AGAIN;
        }
        s.finished(id, true);
        assert!(s.finalize());
        assert_eq!(s.lock().phase, Phase::Handoff);
        s.handoff_waiting(now);
        assert!(s.prompt(now + WATCHDOG).is_none());
        s.handoff_ready();
        assert!(s.prompt(now + WATCHDOG).is_some());
        s.lock().phase = Phase::Destroyed;
        assert!(s.request(now).is_none());
    }
    #[test]
    fn helper_wait_defers_recovery_only_until_its_bounded_deadline() {
        let s = Closing::default();
        let now = Instant::now();
        let id = s.request(now).unwrap();
        assert!(s.ack(id, true));
        s.finished(id, true);
        assert!(s.finalize());
        s.handoff_waiting(now);
        assert!(s.prompt(now + WATCHDOG).is_none());
        assert_eq!(
            s.prompt(now + Duration::from_secs(16)),
            Some((id, "update-helper-start"))
        );
        assert!(!s.finalize());
    }
    #[test]
    fn no_ack_wait_again_stale_ack_and_dialog_completion_races() {
        let s = Closing::default();
        let now = Instant::now();
        let old = s.request(now).unwrap();
        assert!(s.prompt(now + WATCHDOG).is_some());
        s.answer(old, false, now);
        let id = s.request(now).unwrap();
        assert_ne!(old, id);
        assert!(!s.ack(old, true));
        assert!(!s.ack(old, false));
        assert!(s.ack(id, true));
        s.prompt(now + WATCHDOG);
        s.finished(id, true);
        assert!(!s.finalize()); // never destroy the owner of a live recovery dialog
        assert!(!s.answer(id, true, now));
        assert!(!s.lock().recovery);
        assert!(s.finalize());
    }
    #[tokio::test]
    async fn normal_close_drains_real_save_and_persists_window_without_changing_records() {
        let (dir, runtime) = fixture();
        runtime.store.save(state()).await.unwrap();
        runtime.store.save(state()).await.unwrap();
        let bytes = fs::read(dir.path().join("state.json")).unwrap();
        let backup = fs::read(dir.path().join("state.backup.json")).unwrap();
        let id = begin(&runtime);
        drain(&runtime, id, SHORT, || Ok(())).await.unwrap();
        runtime.closing.finished(id, true);
        assert!(runtime.closing.finalize());
        assert!(dir.path().join("window-state.json").is_file());
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), bytes);
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            backup
        );
    }
    #[tokio::test]
    async fn stuck_sync_is_cancelled_but_never_faked_as_finished_even_in_recovery() {
        let (_dir, runtime) = fixture();
        let token = tokio_util::sync::CancellationToken::new();
        *runtime.sync_task.lock().unwrap() = Some(crate::ActiveSync {
            id: "synthetic".into(),
            token: token.clone(),
        });
        let id = begin(&runtime);
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        assert!(token.is_cancelled());
        runtime.closing.lock().recovery = true;
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        assert!(!runtime.close_allowed.load(Ordering::SeqCst));
        *runtime.sync_task.lock().unwrap() = None;
        drain(&runtime, id, SHORT, || Ok(())).await.unwrap();
    }
    #[tokio::test]
    async fn stuck_write_lock_and_flush_keep_watchdog_and_valid_main_and_backup() {
        let (dir, runtime) = fixture();
        runtime.store.save(state()).await.unwrap();
        runtime.store.save(state()).await.unwrap();
        let main = fs::read(dir.path().join("state.json")).unwrap();
        let backup = fs::read(dir.path().join("state.backup.json")).unwrap();
        let id = begin(&runtime);
        let guard = runtime.operations.read().await;
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        assert_eq!(runtime.closing.lock().stage, "operations-lock");
        runtime.closing.finished(id, false);
        assert!(runtime.closing.prompt(Instant::now() + WATCHDOG).is_some());
        assert!(runtime.closing.answer(id, true, Instant::now()));
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        drop(guard);
        let guard = runtime.store.hold_for_close_test().await;
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        assert_eq!(runtime.closing.lock().stage, "flush");
        drop(guard);
        drain(&runtime, id, SHORT, || Ok(())).await.unwrap();
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), main);
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            backup
        );
    }
    #[tokio::test]
    async fn failed_save_refuses_normal_close_recovery_only_preserves_committed_data() {
        let (dir, runtime) = fixture();
        runtime.store.save(state()).await.unwrap();
        runtime.store.save(state()).await.unwrap();
        let main = fs::read(dir.path().join("state.json")).unwrap();
        let backup = fs::read(dir.path().join("state.backup.json")).unwrap();
        assert!(runtime.store.save(json!({"version":2})).await.is_err());
        let id = begin(&runtime);
        assert!(drain(&runtime, id, SHORT, || Ok(())).await.is_err());
        runtime.closing.lock().recovery = true;
        drain(&runtime, id, SHORT, || Ok(())).await.unwrap();
        assert!(runtime.close_sealed.load(Ordering::SeqCst));
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), main);
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            backup
        );
    }
}
