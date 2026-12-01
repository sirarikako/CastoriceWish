mod account_names;
#[cfg(all(feature = "integration-test", not(debug_assertions)))]
compile_error!("隔离更新测试禁止进入正式 release");
mod app_update_download;
mod app_update_install;
mod app_updates;
mod banner_metadata;
mod banners;
#[cfg(debug_assertions)]
mod close_faults;
mod closing;
mod diagnostics;
mod fps;
mod github_sync;
mod github_token;
mod health;
mod images;
mod instance;
mod local_images;
mod migration;
#[cfg(windows)]
mod native_close;
mod official_images;
mod pixiv;
mod storage;
mod sync;
mod update_trust;

use base64::{engine::general_purpose::STANDARD, Engine};
use rfd::{AsyncFileDialog, AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{
    Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tokio_util::sync::CancellationToken;

type AppResult<T> = Result<T, String>;
const MAX_FILE_BYTES: usize = 100 * 1024 * 1024;

struct ActiveSync {
    id: String,
    token: CancellationToken,
}
struct Runtime {
    store: Arc<storage::Store>,
    images: images::Cache,
    gallery: pixiv::Service,
    account_names: account_names::Service,
    github_sync: github_sync::Service,
    sync_task: Mutex<Option<ActiveSync>>,
    sync_done: tokio::sync::Notify,
    banner_busy: AtomicBool,
    close_waiting: AtomicBool,
    close_allowed: AtomicBool,
    operations: tokio::sync::RwLock<()>,
    window_state: Mutex<Value>,
    window_generation: AtomicU64,
    health: health::Health,
    closing: closing::Closing,
    close_sealed: AtomicBool,
    activity_generation: AtomicU64,
    banner_cancel: CancellationToken,
    archive_session: Mutex<String>,
    page_generation: AtomicU64,
}

#[tauri::command]
async fn gallery_list(
    runtime: State<'_, Runtime>,
    task_id: String,
    refresh: bool,
) -> AppResult<pixiv::List> {
    runtime.gallery.list(&task_id, refresh).await
}
#[tauri::command]
async fn gallery_discover(runtime: State<'_, Runtime>, task_id: String) -> AppResult<pixiv::List> {
    runtime.gallery.discover(&task_id).await
}
#[tauri::command]
async fn gallery_replenish(runtime: State<'_, Runtime>, task_id: String) -> AppResult<()> {
    runtime.gallery.replenish(&task_id).await
}
#[tauri::command]
async fn gallery_image(
    runtime: State<'_, Runtime>,
    id: String,
    regular: bool,
    task_id: String,
    cached_only: Option<bool>,
) -> AppResult<pixiv::Image> {
    if cached_only.unwrap_or(false) {
        runtime.gallery.resolve_cached(&id, regular, &task_id).await
    } else {
        runtime.gallery.resolve(&id, regular, &task_id).await
    }
}
#[tauri::command]
fn gallery_cancel(runtime: State<'_, Runtime>, task_id: String) {
    runtime.gallery.cancel(&task_id);
}
#[tauri::command]
async fn gallery_release(runtime: State<'_, Runtime>, lease: String) -> AppResult<()> {
    runtime.gallery.release(lease).await
}
#[tauri::command]
async fn gallery_record_shown(runtime: State<'_, Runtime>, ids: Vec<String>) -> AppResult<()> {
    runtime.gallery.record_shown(ids).await
}
#[tauri::command]
fn diagnostic_event(runtime: State<'_, Runtime>, event: String, metrics: Value) {
    diagnostics::frontend(runtime.store.directory(), &event, metrics);
}

#[tauri::command]
async fn load_state(
    runtime: State<'_, Runtime>,
    session: String,
    page_generation: u64,
) -> AppResult<Option<Value>> {
    load_archive(&runtime, session, page_generation).await
}
async fn load_archive(
    runtime: &Runtime,
    session: String,
    page_generation: u64,
) -> AppResult<Option<Value>> {
    uuid::Uuid::parse_str(&session).map_err(|_| "页面会话无效。")?;
    // A replacement renderer must observe every earlier accepted write before taking over.
    let _operation = runtime.operations.write().await;
    check_page(runtime, page_generation)?;
    if runtime.close_sealed.load(Ordering::SeqCst) {
        return Err("恢复关闭期间暂停读取和恢复档案。".into());
    }
    *runtime
        .archive_session
        .lock()
        .map_err(|_| "档案会话不可用。")? = session;
    runtime.activity_generation.fetch_add(1, Ordering::SeqCst);
    runtime.store.load().await
}
fn check_page(runtime: &Runtime, generation: u64) -> AppResult<()> {
    if generation != runtime.page_generation.load(Ordering::SeqCst) {
        return Err("旧页面的操作已取消。".into());
    }
    Ok(())
}
fn check_archive_session(runtime: &Runtime, session: &str, page_generation: u64) -> AppResult<()> {
    check_page(runtime, page_generation)?;
    if *runtime
        .archive_session
        .lock()
        .map_err(|_| "档案会话不可用。")?
        != session
    {
        return Err("旧页面的档案操作已失效，请使用已重新读取的页面。".into());
    }
    Ok(())
}
#[tauri::command]
async fn save_state(
    runtime: State<'_, Runtime>,
    state: Value,
    session: String,
    page_generation: u64,
) -> AppResult<()> {
    save_archive(&runtime, state, &session, page_generation).await
}
async fn save_archive(
    runtime: &Runtime,
    state: Value,
    session: &str,
    page_generation: u64,
) -> AppResult<()> {
    let _operation = runtime.operations.read().await;
    check_archive_session(runtime, session, page_generation)?;
    if runtime.close_sealed.load(Ordering::SeqCst) {
        return Err("程序已确认关闭，停止接收新的保存。".into());
    }
    runtime.store.save(state).await
}

#[tauri::command]
async fn cached_image(
    runtime: State<'_, Runtime>,
    source: String,
    repair: Option<bool>,
) -> AppResult<String> {
    runtime
        .images
        .resolve(
            &runtime.store.directory().join("image-cache"),
            &source,
            repair.unwrap_or(false),
        )
        .await
}

#[tauri::command]
async fn fetch_account_name(
    runtime: State<'_, Runtime>,
    game: String,
    uid: String,
) -> AppResult<String> {
    runtime.account_names.fetch(&game, &uid).await
}

async fn read_bounded(path: &Path, maximum: usize) -> AppResult<Vec<u8>> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|_| "无法读取所选文件。")?;
    if !meta.is_file() || meta.len() > maximum as u64 {
        return Err("文件类型或大小超出允许范围。".into());
    }
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| "无法读取所选文件。")?;
    if bytes.len() > maximum {
        return Err("文件过大。".into());
    }
    Ok(bytes)
}

#[tauri::command]
async fn import_file(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
) -> AppResult<Option<Value>> {
    let _modal = runtime.health.modal();
    let selected = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("导入 UIGF / SRGF 抽卡记录")
        .add_filter("通用抽卡记录", &["json"])
        .pick_file()
        .await;
    let Some(file) = selected else {
        return Ok(None);
    };
    let bytes = read_bounded(file.path(), MAX_FILE_BYTES).await?;
    let text = String::from_utf8(bytes).map_err(|_| "抽卡档案必须为 UTF-8 JSON。")?;
    Ok(Some(
        json!({"text": text.trim_start_matches('\u{feff}'), "name": file.file_name()}),
    ))
}

#[tauri::command]
async fn export_file(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    text: String,
    suggested_name: String,
) -> AppResult<bool> {
    let _modal = runtime.health.modal();
    if text.is_empty() || text.len() > MAX_FILE_BYTES || suggested_name.len() > 200 {
        return Err("导出内容或文件名无效。".into());
    }
    serde_json::from_str::<Value>(&text).map_err(|_| "导出内容不是有效 JSON。")?;
    let mut name = suggested_name
        .chars()
        .map(|c| {
            if "<>:\"/\\|?*".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect::<String>();
    if !name.ends_with(".json") {
        name.push_str(".json");
    }
    let file = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("导出抽卡记录")
        .add_filter("JSON", &["json"])
        .set_file_name(&name)
        .save_file()
        .await;
    let Some(file) = file else {
        return Ok(false);
    };
    let _operation = runtime.operations.read().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("关闭时已取消尚未开始的导出。".into());
    }
    storage::atomic_write(file.path(), text.as_bytes())?;
    Ok(true)
}

#[tauri::command]
async fn export_banner_file(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    bytes: Vec<u8>,
    format: String,
) -> AppResult<bool> {
    let _modal = runtime.health.modal();
    if !["xlsx", "csv", "zip"].contains(&format.as_str())
        || bytes.is_empty()
        || bytes.len() > 10 * 1024 * 1024
    {
        return Err("卡池导出格式或大小无效。".into());
    }
    let file = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("导出卡池信息")
        .add_filter(&format, &[&format])
        .set_file_name(if format == "zip" {
            "CastoriceWish-public-v1.zip".into()
        } else {
            format!("CastoriceWish-卡池.{format}")
        })
        .save_file()
        .await;
    let Some(file) = file else {
        return Ok(false);
    };
    let _operation = runtime.operations.read().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("关闭时已取消尚未开始的导出。".into());
    }
    storage::atomic_write(file.path(), &bytes)?;
    Ok(true)
}

fn validate_game(game: &str) -> AppResult<()> {
    if ["genshin", "starrail"].contains(&game) {
        Ok(())
    } else {
        Err("无效的游戏类型。".into())
    }
}

#[tauri::command]
async fn choose_path(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    kind: String,
    game: String,
) -> AppResult<Option<String>> {
    let _modal = runtime.health.modal();
    validate_game(&game)?;
    if !["game", "log"].contains(&kind.as_str()) {
        return Err("路径类型不正确。".into());
    }
    let choice = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("选择路径")
        .set_description(if kind == "game" {
            "选择游戏安装目录，或游戏主程序。"
        } else {
            "选择日志所在目录，或日志文件。"
        })
        .set_buttons(MessageButtons::YesNoCancelCustom(
            "选择目录".into(),
            "选择文件".into(),
            "取消".into(),
        ))
        .show()
        .await;
    let dialog = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title(if kind == "game" {
            "游戏安装路径"
        } else {
            "游戏日志路径"
        });
    let file = match choice {
        MessageDialogResult::Yes | MessageDialogResult::Custom(_)
            if choice == MessageDialogResult::Yes
                || choice == MessageDialogResult::Custom("选择目录".into()) =>
        {
            dialog.pick_folder().await
        }
        MessageDialogResult::No | MessageDialogResult::Custom(_)
            if choice == MessageDialogResult::No
                || choice == MessageDialogResult::Custom("选择文件".into()) =>
        {
            if kind == "game" {
                dialog.add_filter("游戏主程序", &["exe"]).pick_file().await
            } else {
                dialog
                    .add_filter("日志文件", &["log", "txt"])
                    .pick_file()
                    .await
            }
        }
        _ => return Ok(None),
    };
    Ok(file.map(|f| f.path().to_string_lossy().into_owned()))
}

#[tauri::command]
async fn choose_image(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
) -> AppResult<Option<String>> {
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let generation = runtime.activity_generation.load(Ordering::SeqCst);
    let _modal = runtime.health.modal();
    let started = std::time::Instant::now();
    diagnostics::record(runtime.store.directory(), "dialog.open", json!({}));
    let file = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("选择背景或头像")
        .add_filter("图片", &["png", "jpg", "jpeg", "webp", "gif"])
        .pick_file()
        .await;
    let Some(file) = file else {
        diagnostics::record(
            runtime.store.directory(),
            "dialog.cancel",
            json!({"ms":started.elapsed().as_millis()}),
        );
        return Ok(None);
    };
    // File selection is read-only. Never hold the archive operation lock over a modal dialog.
    // Discard a late selection even when a subsequent close attempt is already underway.
    if runtime.close_waiting.load(Ordering::SeqCst)
        || runtime.activity_generation.load(Ordering::SeqCst) != generation
    {
        return Ok(None);
    }
    diagnostics::record(
        runtime.store.directory(),
        "dialog.selected",
        json!({"ms":started.elapsed().as_millis()}),
    );
    let reading = std::time::Instant::now();
    let bytes = read_bounded(file.path(), 10 * 1024 * 1024).await?;
    diagnostics::record(
        runtime.store.directory(),
        "image.read",
        json!({"ms":reading.elapsed().as_millis(),"bytes":bytes.len()}),
    );
    let mime = if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
        "png"
    } else if bytes.starts_with(&[255, 216, 255]) {
        "jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else {
        return Err("请选择有效 PNG、JPEG、GIF 或 WebP 图片。".into());
    };
    let encoded = format!("data:image/{mime};base64,{}", STANDARD.encode(bytes));
    diagnostics::record(
        runtime.store.directory(),
        "image.encoded",
        json!({"ms":reading.elapsed().as_millis(),"bytes":encoded.len()}),
    );
    if runtime.activity_generation.load(Ordering::SeqCst) != generation {
        return Ok(None);
    }
    Ok(Some(encoded))
}

#[tauri::command]
async fn sync_game(
    app: tauri::AppHandle,
    runtime: State<'_, Runtime>,
    game: String,
    options: Value,
    task_id: String,
) -> AppResult<Value> {
    let _operation = runtime.operations.read().await;
    validate_game(&game)?;
    uuid::Uuid::parse_str(&task_id).map_err(|_| "同步任务标识无效。")?;
    let home = app
        .path()
        .home_dir()
        .map_err(|_| "无法定位用户游戏日志。")?;
    let token = CancellationToken::new();
    {
        let mut task = runtime.sync_task.lock().map_err(|_| "同步服务暂不可用。")?;
        if task.is_some() || runtime.close_waiting.load(Ordering::SeqCst) {
            return Err("已有同步任务或关闭操作，请稍候。".into());
        }
        *task = Some(ActiveSync {
            id: task_id.clone(),
            token: token.clone(),
        });
    }
    let event_id = task_id.clone();
    let address_app = app.clone();
    let address_id = task_id.clone();
    let fetch = sync::sync_game(
        &game,
        options,
        &home,
        token.clone(),
        Arc::new(move |message| {
            let _ = app.emit_to(
                "main",
                "sync-progress",
                json!({"taskId": event_id, "message": message}),
            );
        }),
        Arc::new(move |url| {
            let _ = address_app.emit_to(
                "main",
                "sync-address",
                json!({"taskId": address_id, "url": url}),
            );
        }),
    );
    // This task only reads logs/network and returns candidate rows. Cancellation must not
    // depend on the renderer receiving a response or on every network substep noticing it.
    let result = tokio::select! {
        _ = token.cancelled() => Err("同步已取消，原有记录保持不变。".into()),
        result = fetch => result,
    };
    {
        let mut task = runtime.sync_task.lock().map_err(|_| "同步服务暂不可用。")?;
        *task = None;
    }
    runtime.sync_done.notify_waiters();
    if token.is_cancelled() {
        Err("同步已取消，原有记录保持不变。".into())
    } else {
        result
    }
}

#[tauri::command]
async fn cancel_sync(runtime: State<'_, Runtime>, task_id: String) -> AppResult<()> {
    if let Some(task) = runtime
        .sync_task
        .lock()
        .map_err(|_| "同步服务暂不可用。")?
        .as_ref()
    {
        if task.id == task_id {
            task.token.cancel();
        }
    }
    Ok(())
}

async fn stop_sync(runtime: &Runtime) {
    loop {
        let notified = runtime.sync_done.notified();
        let token = runtime
            .sync_task
            .lock()
            .ok()
            .and_then(|task| task.as_ref().map(|t| t.token.clone()));
        if let Some(token) = token {
            token.cancel();
            notified.await;
        } else {
            return;
        }
    }
}

#[tauri::command]
async fn fetch_banner_updates(
    runtime: State<'_, Runtime>,
    manifest_url: String,
    cached_hashes: Value,
) -> AppResult<Value> {
    if runtime.close_waiting.load(Ordering::SeqCst)
        || runtime.banner_busy.swap(true, Ordering::SeqCst)
    {
        return Err("正在获取卡池数据，请稍候。".into());
    }
    let fetch = async {
        let source = banners::manifest_url(&manifest_url)?;
        let token = if banners::github_api_url(&source).is_some() {
            github_token::load(runtime.store.directory())?
        } else {
            None
        };
        banners::fetch_banner_updates(&source, &cached_hashes, token.as_deref()).await
    };
    // Fetch only reads network data. Dropping this future cannot interrupt a disk commit.
    let result = tokio::select! {
        _ = runtime.banner_cancel.cancelled() => Err("关闭时已取消卡池网络检查；本地卡池保持不变。".into()),
        result = tokio::time::timeout(std::time::Duration::from_secs(60), fetch) => result.unwrap_or_else(|_| Err("卡池网络检查超时，本地卡池保持不变。".into())),
    };
    runtime.banner_busy.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
fn github_token_status(runtime: State<'_, Runtime>) -> bool {
    github_token::configured(runtime.store.directory())
}
#[tauri::command]
async fn set_github_token(runtime: State<'_, Runtime>, token: Option<String>) -> AppResult<bool> {
    let _operation = runtime.operations.read().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("窗口正在关闭，停止修改 Token。".into());
    }
    if runtime.banner_busy.load(Ordering::SeqCst) {
        return Err("卡池检查进行中，请完成后修改 Token。".into());
    }
    github_token::save(runtime.store.directory(), token)
}

#[tauri::command]
async fn github_sync_status(runtime: State<'_, Runtime>) -> AppResult<Value> {
    runtime.github_sync.status(runtime.store.directory()).await
}
#[tauri::command]
async fn configure_github_sync(
    runtime: State<'_, Runtime>,
    target: github_sync::Target,
    token: Option<String>,
    remove_token: bool,
) -> AppResult<Value> {
    let _operation = runtime.operations.write().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("窗口正在关闭，停止修改同步设置。".into());
    }
    runtime
        .github_sync
        .configure(runtime.store.directory(), target, token, remove_token)
        .await
}
#[tauri::command]
async fn preview_github_sync(runtime: State<'_, Runtime>, direction: String) -> AppResult<Value> {
    let _operation = runtime.operations.write().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("窗口正在关闭，请稍后再同步。".into());
    }
    runtime
        .github_sync
        .preview(&runtime.store, &direction)
        .await
}
#[tauri::command]
async fn auto_upload_github_sync(
    runtime: State<'_, Runtime>,
    session: String,
    page_generation: u64,
) -> AppResult<Value> {
    let _automatic = runtime.github_sync.automatic.lock().await;
    let upload = {
        let _operation = runtime.operations.read().await;
        check_archive_session(&runtime, &session, page_generation)?;
        if runtime.close_waiting.load(Ordering::SeqCst)
            || runtime.close_sealed.load(Ordering::SeqCst)
        {
            return Err("程序正在关闭，停止自动备份。".into());
        }
        runtime
            .github_sync
            .prepare_automatic(&runtime.store)
            .await?
    };
    // Upload reads only its owned snapshot. Saving, new record reads and closing
    // must remain available even when GitHub stalls until its network timeout.
    match upload {
        Some(upload) => upload.run().await,
        None => Ok(json!({"uploaded":false})),
    }
}
#[tauri::command]
async fn apply_github_sync(
    runtime: State<'_, Runtime>,
    id: String,
    session: String,
    page_generation: u64,
) -> AppResult<Value> {
    let _operation = runtime.operations.write().await;
    check_archive_session(&runtime, &session, page_generation)?;
    if runtime.close_sealed.load(Ordering::SeqCst) {
        return Err("程序已确认关闭，停止接收档案替换。".into());
    }
    runtime.github_sync.apply(&runtime.store, &id).await
}

#[tauri::command]
async fn fps_status(runtime: State<'_, Runtime>) -> AppResult<Value> {
    let path = runtime.store.directory().to_owned();
    tauri::async_runtime::spawn_blocking(move || fps::status(&path))
        .await
        .map_err(|_| "FPS 检测服务失败。")?
}

#[tauri::command]
async fn set_fps_120(runtime: State<'_, Runtime>, enabled: bool) -> AppResult<Value> {
    let _operation = runtime.operations.read().await;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("窗口正在关闭，停止修改 FPS 设置。".into());
    }
    let path = runtime.store.directory().to_owned();
    tauri::async_runtime::spawn_blocking(move || fps::set(&path, enabled))
        .await
        .map_err(|_| "FPS 设置服务失败。")?
}

#[tauri::command]
async fn import_legacy_data(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    session: String,
    page_generation: u64,
) -> AppResult<bool> {
    check_archive_session(&runtime, &session, page_generation)?;
    if runtime.close_waiting.load(Ordering::SeqCst) {
        return Err("窗口正在关闭，请稍后再迁移。".into());
    }
    if runtime
        .sync_task
        .lock()
        .map_err(|_| "同步服务暂不可用。")?
        .is_some()
    {
        return Err("请先结束同步再迁移旧档案。".into());
    }
    let generation = runtime.activity_generation.load(Ordering::SeqCst);
    let _modal = runtime.health.modal();
    let selected = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("选择旧版 CastoriceWish_Data 目录")
        .pick_folder()
        .await;
    let Some(folder) = selected else {
        return Ok(false);
    };
    let summary = migration::preview(folder.path())?;
    let description = format!("来源：{}\n{} 个账号，{} 条记录，{} 个文件。\n\n将复制完整档案、图片、窗口和 FPS 备份到新版目录。当前档案将先备份，再整档替换。旧目录保留，注册表不变。", summary.source, summary.accounts, summary.records, summary.files);
    let answer = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("确认迁入旧档案")
        .set_description(description)
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    if answer != MessageDialogResult::Yes {
        return Ok(false);
    }
    let _operation = runtime.operations.write().await;
    check_archive_session(&runtime, &session, page_generation)?;
    if runtime.close_waiting.load(Ordering::SeqCst)
        || runtime.activity_generation.load(Ordering::SeqCst) != generation
    {
        return Ok(false);
    }
    runtime.store.import_legacy(folder.path()).await?;
    let monitor = window
        .current_monitor()
        .map_err(|_| "无法读取显示器配置。")?;
    let bounds = normalize_window(
        &load_window_state(runtime.store.directory()),
        monitor_work_area(monitor.as_ref()),
    );
    *runtime
        .window_state
        .lock()
        .map_err(|_| "窗口配置服务暂不可用。")? = bounds.clone();
    let _ = window.set_size(tauri::LogicalSize::new(
        bounds["width"].as_f64().unwrap_or(DEFAULT_WINDOW_WIDTH),
        bounds["height"].as_f64().unwrap_or(DEFAULT_WINDOW_HEIGHT),
    ));
    if bounds["maximized"].as_bool() == Some(true) {
        let _ = window.maximize();
    } else {
        let _ = window.unmaximize();
    }
    Ok(true)
}

fn open_target(target: &std::ffi::OsStr) -> AppResult<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe")
            .arg(target)
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|_| "无法打开所选目录或说明链接。")?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        Err("此功能仅支持 Windows。".into())
    }
}

#[tauri::command]
fn open_data_folder(runtime: State<'_, Runtime>) -> AppResult<()> {
    open_target(runtime.store.directory().as_os_str())
}
#[tauri::command]
fn open_external(url: String) -> AppResult<()> {
    let parsed = url::Url::parse(&url).map_err(|_| "说明链接格式不正确。")?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port_or_known_default() != Some(443)
        || parsed
            .query_pairs()
            .any(|(k, _)| k.eq_ignore_ascii_case("authkey"))
        || ![
            "uigf.org",
            "www.uigf.org",
            "github.com",
            "genshin.hoyoverse.com",
            "sr.mihoyo.com",
            "hsr.hoyoverse.com",
            "x.com",
            "www.pixiv.net",
        ]
        .contains(&parsed.host_str().unwrap_or(""))
    {
        return Err("仅可打开允许的 HTTPS 说明链接。".into());
    }
    open_target(std::ffi::OsStr::new(parsed.as_str()))
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> AppResult<()> {
    window.minimize().map_err(|_| "无法最小化窗口。".into())
}
#[tauri::command]
fn window_maximize(window: WebviewWindow) -> AppResult<()> {
    if window.is_maximized().unwrap_or(false) {
        window.unmaximize()
    } else {
        window.maximize()
    }
    .map_err(|_| "无法调整窗口。".into())
}
#[tauri::command]
fn window_close(
    window: WebviewWindow,
    recovery: Option<bool>,
    page_generation: u64,
) -> AppResult<()> {
    check_page(&window.state::<Runtime>(), page_generation)?;
    if recovery == Some(true) {
        window
            .state::<Runtime>()
            .health
            .lock()
            .fail(health::Failure::Fatal);
        closing::request_close(&window, true);
        return Ok(());
    }
    window.close().map_err(|_| "无法关闭窗口。".into())
}

#[tauri::command]
fn frontend_session(runtime: State<'_, Runtime>) -> u64 {
    runtime.page_generation.load(Ordering::SeqCst)
}
#[tauri::command]
fn frontend_ready(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    session: String,
    page_generation: u64,
) -> AppResult<()> {
    uuid::Uuid::parse_str(&session).map_err(|_| "页面会话无效。")?;
    check_archive_session(&runtime, &session, page_generation)?;
    runtime
        .health
        .lock()
        .ready(session, std::time::Instant::now());
    diagnostics::record(runtime.store.directory(), "frontend.ready", json!({}));
    window.show().map_err(|_| "无法显示窗口。".into())
}

#[tauri::command]
fn frontend_failed(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    page_generation: Option<u64>,
) -> AppResult<()> {
    if let Some(generation) = page_generation {
        check_page(&runtime, generation)?;
    } else if !runtime
        .archive_session
        .lock()
        .map_err(|_| "档案会话不可用。")?
        .is_empty()
    {
        return Ok(());
    }
    runtime.health.lock().fail(health::Failure::Fatal);
    diagnostics::record(runtime.store.directory(), "frontend.failed", json!({}));
    window.show().map_err(|_| "无法显示启动诊断。".into())
}

#[tauri::command]
fn frontend_heartbeat(
    app: tauri::AppHandle,
    runtime: State<'_, Runtime>,
    session: String,
    nonce: u64,
    page_generation: u64,
) {
    if check_page(&runtime, page_generation).is_err() {
        return;
    }
    let was_failed = runtime.health.failed();
    let confirmed = {
        let mut health = runtime.health.lock();
        health.reply(&session, nonce, std::time::Instant::now()) && health.confirmed()
    };
    if confirmed {
        app.state::<app_update_install::Installs>()
            .cleanup_after_ready(app.clone());
    }
    if was_failed && !runtime.health.failed() {
        diagnostics::record(runtime.store.directory(), "frontend.recovered", json!({}));
    }
}

#[tauri::command]
fn window_set_title(window: WebviewWindow, title: String) -> AppResult<()> {
    if title.trim().is_empty()
        || title.encode_utf16().count() > 80
        || title.chars().any(char::is_control)
    {
        return Err("程序名称无效。".into());
    }
    window
        .set_title(&title)
        .map_err(|_| "无法更新窗口标题。".into())
}

const DEFAULT_WINDOW_WIDTH: f64 = 1640.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 1100.0;

fn load_window_state(directory: &Path) -> Value {
    storage::read_bounded(&directory.join("window-state.json"), 4096)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .unwrap_or(
            json!({"width":DEFAULT_WINDOW_WIDTH,"height":DEFAULT_WINDOW_HEIGHT,"maximized":false}),
        )
}
fn capture_window(window: &WebviewWindow, runtime: &Runtime) -> AppResult<()> {
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return Ok(());
    }
    let maximized = window.is_maximized().unwrap_or(false);
    // Query the UI before taking the mutex: async close runs off the UI thread,
    // while resize handlers also need this mutex on the UI thread.
    let dimensions = if !maximized {
        let size = window.inner_size().map_err(|_| "无法读取窗口尺寸。")?;
        let scale = window.scale_factor().unwrap_or(1.0);
        Some((size.width as f64 / scale, size.height as f64 / scale))
    } else {
        None
    };
    let mut saved = runtime
        .window_state
        .lock()
        .map_err(|_| "窗口配置服务暂不可用。")?;
    if let Some((width, height)) = dimensions {
        saved["width"] = json!(width);
        saved["height"] = json!(height);
    }
    saved["maximized"] = json!(maximized);
    Ok(())
}
fn persist_window(runtime: &Runtime) -> AppResult<()> {
    let saved = runtime
        .window_state
        .lock()
        .map_err(|_| "窗口配置服务暂不可用。")?
        .clone();
    storage::atomic_write(
        &runtime.store.directory().join("window-state.json"),
        &serde_json::to_vec(&saved).map_err(|_| "无法保存窗口尺寸。")?,
    )
}
fn normalize_window(saved: &Value, available: (f64, f64)) -> Value {
    let min_width = available.0.min(900.0);
    let min_height = available.1.min(540.0);
    let width = saved["width"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(DEFAULT_WINDOW_WIDTH)
        .clamp(min_width, available.0);
    let height = saved["height"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(DEFAULT_WINDOW_HEIGHT)
        .clamp(min_height, available.1);
    json!({"width":width,"height":height,"maximized":saved["maximized"].as_bool().unwrap_or(false)})
}
fn monitor_work_area(monitor: Option<&tauri::Monitor>) -> (f64, f64) {
    monitor
        .map(|monitor| {
            let area = monitor.work_area();
            let scale = monitor.scale_factor();
            (
                area.size.width as f64 / scale,
                area.size.height as f64 / scale,
            )
        })
        .unwrap_or((1920.0, 1080.0))
}

#[tauri::command]
fn close_ready(
    window: WebviewWindow,
    runtime: State<'_, Runtime>,
    generation: u64,
    success: bool,
    page_generation: u64,
) {
    if check_page(&runtime, page_generation).is_err() {
        return;
    }
    diagnostics::record(
        runtime.store.directory(),
        "close.ack",
        json!({"generation":generation,"success":success}),
    );
    if runtime.closing.ack(generation, success) {
        closing::start_drain(window, generation);
    } else if !success {
        window.state::<app_update_install::Installs>().cancel();
        let _ = window.emit(
            "app-update-install-error",
            json!({"message":"关闭前保存未完成，更新已停止，请重新下载后重试。"}),
        );
    }
}

fn data_directory() -> AppResult<PathBuf> {
    #[cfg(feature = "update-test")]
    {
        Ok(std::env::current_exe()
            .map_err(|_| "无法定位测试程序目录。")?
            .parent()
            .ok_or("无法定位测试程序目录。")?
            .join("CastoriceWish_UpdateTest_Data"))
    }
    #[cfg(not(feature = "update-test"))]
    production_data_directory()
}

#[cfg(not(feature = "update-test"))]
fn production_data_directory() -> AppResult<PathBuf> {
    #[cfg(debug_assertions)]
    if std::env::var_os("CASTORICE_QA_DATA").is_some() {
        return close_faults::data_directory()
            .ok_or_else(|| "测试数据目录必须是当前项目 .qa 下的独立已存在目录。".into());
    }
    if cfg!(debug_assertions) {
        Ok(Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("CastoriceWish_Data"))
    } else {
        Ok(std::env::current_exe()
            .map_err(|_| "无法定位程序目录。")?
            .parent()
            .ok_or("无法定位程序目录。")?
            .join("CastoriceWish_Data"))
    }
}

fn new_runtime(directory: PathBuf) -> Runtime {
    let initial_window = load_window_state(&directory);
    Runtime {
        store: Arc::new(storage::Store::new(directory.clone())),
        images: images::Cache::new().expect("无法初始化图片缓存"),
        gallery: pixiv::Service::new(&directory),
        account_names: account_names::Service::new().expect("无法初始化用户名查询"),
        github_sync: github_sync::Service::default(),
        sync_task: Mutex::new(None),
        sync_done: tokio::sync::Notify::new(),
        banner_busy: AtomicBool::new(false),
        close_waiting: AtomicBool::new(false),
        close_allowed: AtomicBool::new(false),
        operations: tokio::sync::RwLock::new(()),
        window_state: Mutex::new(initial_window),
        window_generation: AtomicU64::new(0),
        health: health::Health::default(),
        closing: closing::Closing::default(),
        close_sealed: AtomicBool::new(false),
        activity_generation: AtomicU64::new(0),
        banner_cancel: CancellationToken::new(),
        archive_session: Mutex::new(String::new()),
        page_generation: AtomicU64::new(0),
    }
}

pub fn run() {
    if tauri::webview_version().is_err() {
        rfd::MessageDialog::new().set_title("需要 WebView2 Runtime").set_description("请先从微软安装 Evergreen WebView2 Runtime：\nhttps://developer.microsoft.com/microsoft-edge/webview2/\n安装后重新启动 CastoriceWish。")
            .set_level(MessageLevel::Error).show();
        return;
    }
    let prepared = (|| -> AppResult<_> {
        let directory = data_directory()?;
        std::fs::create_dir_all(&directory)
            .map_err(|_| "无法创建 EXE 同级数据目录，请移动到可写文件夹。")?;
        let directory = std::fs::canonicalize(directory).map_err(|_| "无法定位数据目录。")?;
        let guard = instance::acquire(&directory)?;
        Ok((directory, guard))
    })();
    let (directory, guard) = match prepared {
        Ok((_, None)) => return,
        Ok((directory, Some(guard))) => (directory, guard),
        Err(error) => {
            rfd::MessageDialog::new()
                .set_title("无法初始化数据目录")
                .set_description(&error)
                .set_level(MessageLevel::Error)
                .show();
            return;
        }
    };
    let runtime = new_runtime(directory.clone());
    let builder = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("cw-gallery", |context, request, responder| {
            let gallery = context.app_handle().state::<Runtime>().gallery.clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(gallery.serve(request).await);
            });
        })
        .register_asynchronous_uri_scheme_protocol("cw-image", |context, request, responder| {
            let directory = context
                .app_handle()
                .state::<Runtime>()
                .store
                .directory()
                .join("image-cache");
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(images::serve(&directory, &request))
            });
        })
        .manage(runtime)
        .manage(app_update_download::Downloads::default())
        .manage(app_update_install::Installs::default())
        .manage(guard)
        .invoke_handler(tauri::generate_handler![
            gallery_list,
            gallery_discover,
            gallery_replenish,
            gallery_image,
            gallery_cancel,
            gallery_release,
            gallery_record_shown,
            fetch_account_name,
            load_state,
            save_state,
            import_file,
            export_file,
            export_banner_file,
            choose_path,
            choose_image,
            cached_image,
            sync_game,
            cancel_sync,
            fetch_banner_updates,
            app_updates::fetch_app_release,
            app_updates::verify_app_update_authorization,
            app_update_download::download_app_update,
            app_update_download::cancel_app_update,
            app_update_download::install_app_update,
            github_token_status,
            set_github_token,
            github_sync_status,
            configure_github_sync,
            preview_github_sync,
            auto_upload_github_sync,
            apply_github_sync,
            fps_status,
            set_fps_120,
            import_legacy_data,
            open_data_folder,
            open_external,
            window_minimize,
            window_maximize,
            window_close,
            frontend_ready,
            frontend_session,
            frontend_failed,
            frontend_heartbeat,
            window_set_title,
            close_ready,
            diagnostic_event
        ])
        .setup(move |app| {
            let saved = load_window_state(&directory);
            let monitor = app.primary_monitor()?;
            let available = monitor_work_area(monitor.as_ref());
            let saved = normalize_window(&saved, available);
            *app.state::<Runtime>()
                .window_state
                .lock()
                .map_err(|_| "窗口配置服务暂不可用。")? = saved.clone();
            let width = saved["width"].as_f64().unwrap();
            let height = saved["height"].as_f64().unwrap();
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .on_page_load(|window, payload| {
                        if payload.event() == tauri::webview::PageLoadEvent::Started {
                            let runtime = window.state::<Runtime>();
                            runtime.page_generation.fetch_add(1, Ordering::SeqCst);
                            runtime.activity_generation.fetch_add(1, Ordering::SeqCst);
                            runtime.health.lock().navigated();
                        }
                    })
                    .title("CastoriceWish")
                    .inner_size(width, height)
                    .min_inner_size(900.0_f64.min(available.0), 540.0_f64.min(available.1))
                    .decorations(false)
                    .center()
                    .data_directory(directory.join("WebView2"))
                    .visible(false)
                    .build()?;
            instance::mark_main(&window)?;
            diagnostics::record(
                &directory,
                "native.start",
                json!({"version":env!("CARGO_PKG_VERSION")}),
            );
            #[cfg(windows)]
            {
                native_close::attach(&window)?;
                diagnostics::attach(&window, &directory)?;
            }
            closing::start_watchdog(&window);
            let gallery = app.state::<Runtime>().gallery.clone();
            tauri::async_runtime::spawn(async move {
                gallery.maintenance().await;
            });
            if saved["maximized"].as_bool() == Some(true) {
                window.maximize()?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let runtime = window.state::<Runtime>();
            match event {
                WindowEvent::CloseRequested { api, .. }
                    if !runtime.close_allowed.load(Ordering::SeqCst) =>
                {
                    api.prevent_close();
                    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                        closing::request_close(&webview, false);
                    }
                }
                WindowEvent::Destroyed => {
                    runtime.gallery.stop();
                    runtime.closing.lock().phase = closing::Phase::Destroyed;
                }
                WindowEvent::Resized(_) => {
                    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                        let _ = capture_window(&webview, &runtime);
                    }
                    let generation = runtime.window_generation.fetch_add(1, Ordering::SeqCst) + 1;
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                        let runtime = app.state::<Runtime>();
                        let _operation = runtime.operations.read().await;
                        if runtime.window_generation.load(Ordering::SeqCst) == generation
                            && !runtime.close_waiting.load(Ordering::SeqCst)
                        {
                            let _ = persist_window(&runtime);
                        }
                    });
                }
                _ => {}
            }
        });
    if let Err(error) = builder.run(tauri::generate_context!()) {
        let message = format!("无法启动桌面程序：{error}");
        rfd::MessageDialog::new()
            .set_title("启动失败")
            .set_description(message)
            .set_level(MessageLevel::Error)
            .show();
    }
}

#[cfg(test)]
mod window_tests {
    use super::*;
    #[test]
    fn first_window_is_thirty_percent_larger_but_remembered_dimensions_are_preserved() {
        let directory = tempfile::tempdir().unwrap();
        let saved = load_window_state(directory.path());
        assert_eq!(
            normalize_window(&saved, (2560.0, 1440.0)),
            json!({"width":1640.0,"height":1100.0,"maximized":false})
        );
        let ratio = DEFAULT_WINDOW_WIDTH * DEFAULT_WINDOW_HEIGHT / (1440.0 * 960.0);
        assert!((ratio - 1.3).abs() < 0.01);
        let remembered = json!({"width":1180.0,"height":780.0,"maximized":false});
        assert_eq!(normalize_window(&remembered, (1920.0, 1080.0)), remembered);
        assert_eq!(
            normalize_window(&saved, (1280.0, 720.0)),
            json!({"width":1280.0,"height":720.0,"maximized":false})
        );
    }
    #[test]
    fn restored_window_fits_small_work_area_and_keeps_maximize_intent() {
        let normal = normalize_window(
            &json!({"width":5000,"height":4000,"maximized":true}),
            (800.0, 500.0),
        );
        assert_eq!(
            normal,
            json!({"width":800.0,"height":500.0,"maximized":true})
        );
    }
    #[test]
    fn corrupt_dimensions_use_defaults_and_fractional_dpi_sizes_survive() {
        assert_eq!(
            normalize_window(&json!({"width":"bad","height":-1}), (1600.0, 900.0)),
            json!({"width":1600.0,"height":540.0,"maximized":false})
        );
        assert_eq!(
            normalize_window(&json!({"width":1100.5,"height":720.25}), (1600.0, 900.0)),
            json!({"width":1100.5,"height":720.25,"maximized":false})
        );
    }
}
