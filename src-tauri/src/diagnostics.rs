//! Local, bounded diagnostics. Free-form frontend strings are never persisted.
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{mpsc, OnceLock},
};

enum Log {
    Event(PathBuf, String, Value),
    #[cfg(test)]
    Barrier(mpsc::SyncSender<()>),
}
fn writer() -> &'static mpsc::SyncSender<Log> {
    static WRITER: OnceLock<mpsc::SyncSender<Log>> = OnceLock::new();
    WRITER.get_or_init(|| {
        let (sender, receiver) = mpsc::sync_channel::<Log>(512);
        std::thread::spawn(move || {
            while let Ok(message) = receiver.recv() {
                match message {
                    Log::Event(directory, event, metrics) => {
                        write_record(&directory, &event, metrics)
                    }
                    #[cfg(test)]
                    Log::Barrier(sender) => {
                        let _ = sender.send(());
                    }
                }
            }
        });
        sender
    })
}
const MAX_BYTES: u64 = 1024 * 1024;
const EVENTS: &[&str] = &[
    "intro.loaded",
    "intro.skip",
    "intro.render",
    "appearance.mount",
    "appearance.unmount",
    "image.request",
    "image.received",
    "image.commit.start",
    "image.commit.done",
    "image.render",
    "image.blob",
    "image.decode.start",
    "image.decode.done",
    "image.decode.failed",
    "gallery.ready",
    "gallery.display",
    "gallery.first",
    "save.queued",
    "save.ipc.start",
    "save.ipc.done",
    "save.ipc.failed",
    "banner.start",
    "banner.done",
    "close.frontend.start",
    "close.frontend.done",
    "close.frontend.failed",
    "frontend.ready",
    "frontend.error",
    "frontend.rejection",
    "frontend.longtask",
    "react.error",
];

pub fn frontend(directory: &Path, event: &str, metrics: Value) {
    if !EVENTS.contains(&event) {
        return;
    }
    let mut safe = serde_json::Map::new();
    for key in ["ms", "bytes", "width", "height", "first", "present", "code"] {
        if let Some(number) = metrics
            .get(key)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
        {
            safe.insert(key.into(), json!(number));
        }
    }
    record(directory, event, Value::Object(safe));
}

pub fn record(directory: &Path, event: &str, metrics: Value) {
    // Slow diagnostic I/O must never stall the native UI/watchdog or archive writes.
    let message = Log::Event(directory.to_owned(), event.into(), metrics);
    #[cfg(not(test))]
    let _ = writer().try_send(message);
    #[cfg(test)]
    let _ = writer().send(message);
}
fn write_record(directory: &Path, event: &str, metrics: Value) {
    let _ = (|| -> std::io::Result<()> {
        let path = directory.join("diagnostic.jsonl");
        if fs::metadata(&path).is_ok_and(|m| m.len() >= MAX_BYTES) {
            let previous = directory.join("diagnostic.previous.jsonl");
            fs::copy(&path, previous)?;
            fs::write(&path, [])?;
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        writeln!(
            file,
            "{}",
            json!({"at":chrono::Utc::now().to_rfc3339(), "pid":std::process::id(), "event":event, "metrics":metrics})
        )
    })();
}

#[cfg(windows)]
fn process_failure(
    health: &crate::health::Health,
    kind: webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND,
) -> &'static str {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
            health.lock().fail(crate::health::Failure::BrowserExited);
            "browser-exited"
        }
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
            health.lock().fail(crate::health::Failure::RenderExited);
            "render-exited"
        }
        // Sustained unresponsiveness is decided by the independent heartbeat, including
        // modal/minimized suppression. WebView2 may raise this event every few seconds.
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "render-unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "gpu-recovering",
        _ => "other",
    }
}

#[cfg(windows)]
fn process_metrics(
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2ProcessFailedEventArgs,
    kind: i32,
    category: &str,
) -> Value {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows_core::Interface;
    // Only numeric details cross the logging boundary. The optional interface and
    // each getter can fail independently without suppressing the original event.
    let details = args.cast::<ICoreWebView2ProcessFailedEventArgs2>().ok();
    let reason = details.as_ref().and_then(|details| {
        let mut value = COREWEBVIEW2_PROCESS_FAILED_REASON(0);
        unsafe { details.Reason(&mut value) }.ok().map(|_| value.0)
    });
    let exit_code = details.as_ref().and_then(|details| {
        let mut value = 0i32;
        unsafe { details.ExitCode(&mut value) }.ok().map(|_| value)
    });
    json!({
        "kind":kind,
        "category":category,
        "reason":reason,
        "exitCode":exit_code,
        "extendedAvailable":details.is_some()
    })
}

#[cfg(windows)]
pub fn attach(window: &tauri::WebviewWindow, directory: &Path) -> tauri::Result<()> {
    use tauri::Manager;
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    let directory = directory.to_owned();
    let app = window.app_handle().clone();
    let log_directory = directory.clone();
    window.with_webview(move |webview| unsafe {
        let result = (|| {
            let core = webview.controller().CoreWebView2()?;
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
                    args.ProcessFailedKind(&mut kind)?;
                    let category = process_failure(&app.state::<crate::Runtime>().health, kind);
                    record(
                        &directory,
                        "webview.process_failed",
                        process_metrics(&args, kind.0, category),
                    );
                }
                Ok(())
            }));
            let mut token = 0;
            core.add_ProcessFailed(&handler, &mut token)
        })();
        record(
            &log_directory,
            "webview.observer",
            json!({"success":result.is_ok()}),
        );
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    mod com_details {
        use super::*;
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows_core::{implement, Interface, Result, PWSTR};

        #[implement(ICoreWebView2ProcessFailedEventArgs)]
        struct Legacy;
        impl ICoreWebView2ProcessFailedEventArgs_Impl for Legacy_Impl {
            fn ProcessFailedKind(
                &self,
                value: *mut COREWEBVIEW2_PROCESS_FAILED_KIND,
            ) -> Result<()> {
                unsafe { *value = COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED };
                Ok(())
            }
        }

        #[implement(ICoreWebView2ProcessFailedEventArgs2)]
        struct Extended {
            reason: Option<i32>,
            exit_code: Option<i32>,
        }
        impl ICoreWebView2ProcessFailedEventArgs_Impl for Extended_Impl {
            fn ProcessFailedKind(
                &self,
                value: *mut COREWEBVIEW2_PROCESS_FAILED_KIND,
            ) -> Result<()> {
                unsafe { *value = COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED };
                Ok(())
            }
        }
        impl ICoreWebView2ProcessFailedEventArgs2_Impl for Extended_Impl {
            fn Reason(&self, value: *mut COREWEBVIEW2_PROCESS_FAILED_REASON) -> Result<()> {
                let reason = self.reason.ok_or_else(|| {
                    windows_core::Error::from_hresult(windows_core::HRESULT(0x80004005u32 as i32))
                })?;
                unsafe { *value = COREWEBVIEW2_PROCESS_FAILED_REASON(reason) };
                Ok(())
            }
            fn ExitCode(&self, value: *mut i32) -> Result<()> {
                let code = self.exit_code.ok_or_else(|| {
                    windows_core::Error::from_hresult(windows_core::HRESULT(0x80004005u32 as i32))
                })?;
                unsafe { *value = code };
                Ok(())
            }
            fn ProcessDescription(&self, _: *mut PWSTR) -> Result<()> {
                panic!("free-form descriptions must never be requested")
            }
            fn FrameInfosForFailedProcess(&self) -> Result<ICoreWebView2FrameInfoCollection> {
                panic!("frame URLs must never be requested")
            }
        }

        #[test]
        fn absent_optional_com_interface_preserves_original_event_with_null_details() {
            let args: ICoreWebView2ProcessFailedEventArgs = Legacy.into();
            assert_eq!(
                process_metrics(&args, 0, "browser-exited"),
                json!({
                    "kind":0,"category":"browser-exited","reason":null,"exitCode":null,"extendedAvailable":false
                })
            );
        }

        #[test]
        fn optional_com_getters_fail_independently_and_signed_codes_are_preserved() {
            for (reason, exit_code) in [
                (Some(0), Some(-1073741819)),
                (None, Some(1)),
                (Some(0), None),
                (None, None),
            ] {
                let extended: ICoreWebView2ProcessFailedEventArgs2 =
                    Extended { reason, exit_code }.into();
                let args = extended.cast().unwrap();
                let metrics = process_metrics(&args, 0, "browser-exited");
                assert_eq!(
                    metrics,
                    json!({"kind":0,"category":"browser-exited","reason":reason,"exitCode":exit_code,"extendedAvailable":true})
                );
                let dir = tempfile::tempdir().unwrap();
                record(dir.path(), "webview.process_failed", metrics.clone());
                flush_logs();
                let row: Value = serde_json::from_str(
                    &fs::read_to_string(dir.path().join("diagnostic.jsonl")).unwrap(),
                )
                .unwrap();
                assert_eq!(row["metrics"], metrics);
            }
        }
    }

    fn flush_logs() {
        let (sender, receiver) = mpsc::sync_channel(1);
        writer().send(Log::Barrier(sender)).unwrap();
        receiver
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn injected_webview_failures_distinguish_gpu_transient_and_crashed_processes() {
        use crate::health::{Failure, Health};
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        let health = Health::default();
        assert_eq!(
            process_failure(&health, COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED),
            "gpu-recovering"
        );
        assert!(!health.failed());
        assert_eq!(
            process_failure(
                &health,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
            ),
            "render-unresponsive"
        );
        assert!(!health.failed());
        process_failure(
            &health,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        );
        assert_eq!(health.lock().failure, Failure::RenderExited);
        process_failure(&health, COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED);
        assert_eq!(health.lock().failure, Failure::RenderExited);
        process_failure(
            &health,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        );
        assert_eq!(health.lock().failure, Failure::BrowserExited);
    }
    #[test]
    fn frontend_diagnostics_drop_all_free_form_payloads() {
        let dir = tempfile::tempdir().unwrap();
        frontend(
            dir.path(),
            "image.received",
            json!({"bytes":10,"ms":2,"url":"secret","state":"secret","width":"secret","code":-1}),
        );
        frontend(dir.path(), "secret", json!({}));
        flush_logs();
        let text = fs::read_to_string(dir.path().join("diagnostic.jsonl")).unwrap();
        assert!(!text.contains("secret"));
        assert_eq!(text.lines().count(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["metrics"],
            json!({"bytes":10.0,"ms":2.0})
        );
    }
    #[test]
    fn diagnostics_rotate_and_keep_one_previous_file() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("diagnostic.jsonl"),
            vec![b'x'; MAX_BYTES as usize],
        )
        .unwrap();
        record(dir.path(), "start", json!({}));
        flush_logs();
        assert_eq!(
            fs::metadata(dir.path().join("diagnostic.previous.jsonl"))
                .unwrap()
                .len(),
            MAX_BYTES
        );
        assert!(
            fs::metadata(dir.path().join("diagnostic.jsonl"))
                .unwrap()
                .len()
                < 1024
        );
    }
}
