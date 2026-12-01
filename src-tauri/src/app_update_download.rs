//! Bounded, one-shot downloads. Only the current in-memory task can be installed.
#[cfg(test)]
use crate::app_update_install::{PendingHelper, UpdateInstaller};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use reqwest::{redirect::Policy, Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

const REPOSITORY: &str = "sirarikako/CastoriceWish.Releases";
const ASSET: &str = "CastoriceWish-Portable.exe";
const MANIFEST: &str = "app-update.signed.json";
const DOMAIN: &[u8] = b"CastoriceWish app update v1\n";
const MAX_EXE: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST: usize = 64 * 1024;
const CANCELLED: &str = "更新已取消。";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    key_id: String,
    payload: String,
    signature: String,
    #[serde(default)]
    authorizations: Vec<castoricewish_updater::job::Authorization>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: u32,
    repository: String,
    version: String,
    tag: String,
    target: String,
    asset: String,
    size: u64,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Trust {
    schema: u32,
    keys: Vec<TrustedKey>,
    verify_signatures: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustedKey {
    id: String,
    public_key: String,
}

fn trust() -> Result<Trust, String> {
    #[cfg(feature = "integration-test")]
    return Ok(Trust {
        schema: 1,
        keys: vec![TrustedKey {
            id: "p4-isolated-test-v1".into(),
            public_key: STANDARD.encode(hex_public()),
        }],
        verify_signatures: crate::update_trust::RELEASE_SIGNATURE_VERIFICATION_ENABLED,
    });
    #[cfg(not(feature = "integration-test"))]
    {
        let trust = Trust {
            schema: 1,
            keys: crate::update_trust::TRUSTED_RELEASE_KEYS
                .iter()
                .map(|key| TrustedKey {
                    id: key.key_id.into(),
                    public_key: STANDARD.encode(key.public_key),
                })
                .collect(),
            verify_signatures: crate::update_trust::RELEASE_SIGNATURE_VERIFICATION_ENABLED,
        };
        if trust.schema != 1 || trust.keys.is_empty() {
            return Err("尚未配置可信发行签名公钥，已阻止自动更新。请前往 GitHub 下载页。".into());
        }
        let mut ids = HashSet::new();
        if trust
            .keys
            .iter()
            .any(|key| key.id.is_empty() || !ids.insert(&key.id))
        {
            return Err("内置签名密钥编号无效。".into());
        }
        Ok(trust)
    }
}
#[cfg(feature = "integration-test")]
fn hex_public() -> [u8; 32] {
    [
        0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07,
        0x3a, 0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07,
        0x51, 0x1a,
    ]
}
fn version_parts(value: &str) -> Result<[u64; 3], String> {
    let parts: Vec<_> = value.split('.').collect();
    if parts.len() != 3
        || parts.iter().any(|s| {
            s.is_empty()
                || (s.len() > 1 && s.starts_with('0'))
                || !s.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return Err("更新版本号无效。".into());
    }
    let mut result = [0; 3];
    for (i, s) in parts.iter().enumerate() {
        result[i] = s.parse().map_err(|_| "更新版本号超出范围。")?;
    }
    Ok(result)
}
fn validate_version(version: &str) -> Result<(), String> {
    if version.len() > 60 || version_parts(version)? <= version_parts(env!("CARGO_PKG_VERSION"))? {
        return Err("仅允许更新到更高的正式版本。".into());
    }
    Ok(())
}
fn verify_manifest(bytes: &[u8], version: &str, trust: &Trust) -> Result<Manifest, String> {
    if trust.schema != 1 {
        return Err("内置签名协议无效。".into());
    }
    if bytes.len() > MAX_MANIFEST {
        return Err("签名清单过大。".into());
    }
    if !trust.verify_signatures {
        return parse_unsigned_manifest(bytes, version);
    }
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| "签名清单格式无效。")?;
    let key = trust
        .keys
        .iter()
        .find(|k| k.id == envelope.key_id)
        .ok_or("发行签名密钥不受信任。")?;
    let raw: [u8; 32] = STANDARD
        .decode(&key.public_key)
        .map_err(|_| "内置公钥无效。")?
        .try_into()
        .map_err(|_| "内置公钥长度无效。")?;
    let key = VerifyingKey::from_bytes(&raw).map_err(|_| "内置公钥无效。")?;
    let payload = STANDARD
        .decode(&envelope.payload)
        .map_err(|_| "签名载荷无效。")?;
    let signature = STANDARD
        .decode(&envelope.signature)
        .map_err(|_| "发行签名格式无效。")?;
    let signature = Signature::from_slice(&signature).map_err(|_| "发行签名长度无效。")?;
    let mut message = DOMAIN.to_vec();
    message.extend_from_slice(&payload);
    key.verify_strict(&message, &signature)
        .map_err(|_| "发行签名验证失败，已阻止更新。")?;
    let manifest: Manifest = serde_json::from_slice(&payload).map_err(|_| "签名载荷格式无效。")?;
    validate_manifest(&manifest, version)?;
    Ok(manifest)
}
fn validate_manifest(manifest: &Manifest, version: &str) -> Result<(), String> {
    if manifest.schema != 1
        || manifest.repository != REPOSITORY
        || manifest.version != version
        || manifest.tag != format!("v{version}")
        || manifest.target != "windows-x86_64"
        || manifest.asset != ASSET
        || manifest.size == 0
        || manifest.size > MAX_EXE
        || manifest.sha256.len() != 64
        || !manifest
            .sha256
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("签名清单的版本、来源、平台或文件信息不匹配。".into());
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnsignedManifest {
    schema_version: u32,
    product: String,
    version: String,
    tag: String,
    repository: String,
    platform: String,
    signed: bool,
    assets: Vec<ReleaseAsset>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReleaseAsset {
    name: String,
    size: u64,
    sha256: String,
}
fn parse_unsigned_manifest(bytes: &[u8], version: &str) -> Result<Manifest, String> {
    let metadata: UnsignedManifest =
        serde_json::from_slice(bytes).map_err(|_| "更新清单格式无效。")?;
    if metadata.schema_version != 1
        || metadata.product != "CastoriceWish"
        || metadata.platform != "windows-x64-portable"
        || metadata.assets.len() != 2
        || metadata.assets.iter().filter(|a| a.name == ASSET).count() != 1
        || metadata
            .assets
            .iter()
            .filter(|a| a.name == "CastoriceWish-Portable.zip")
            .count()
            != 1
    {
        return Err("更新清单的产品、平台或资源不匹配。".into());
    }
    // `signed` reports publisher metadata, never overrides the compiled verification policy.
    let _ = metadata.signed;
    let asset = metadata
        .assets
        .into_iter()
        .find(|a| a.name == ASSET)
        .unwrap();
    if asset.size < 1024 {
        return Err("安装文件大小超出限制。".into());
    }
    let manifest = Manifest {
        schema: metadata.schema_version,
        repository: metadata.repository,
        version: metadata.version,
        tag: metadata.tag,
        target: "windows-x86_64".into(),
        asset: asset.name,
        size: asset.size,
        sha256: asset.sha256,
    };
    validate_manifest(&manifest, version)?;
    Ok(manifest)
}
fn manifest_name(trust: &Trust) -> &'static str {
    if trust.verify_signatures {
        MANIFEST
    } else {
        "update.json"
    }
}
fn authorizations(
    bytes: &[u8],
    trust: &Trust,
) -> Result<Vec<castoricewish_updater::job::Authorization>, String> {
    if !trust.verify_signatures {
        return Ok(vec![]);
    }
    Ok(serde_json::from_slice::<Envelope>(bytes)
        .map_err(|_| "签名清单格式无效。")?
        .authorizations)
}

#[derive(Clone)]
pub struct VerifiedUpdate {
    version: String,
    path: PathBuf,
    authorizations: Vec<castoricewish_updater::job::Authorization>,
    manifest: Manifest,
    session: Arc<castoricewish_updater::session::Session>,
}
impl VerifiedUpdate {
    pub fn authorization_for(
        &self,
        current_version: &str,
        current_sha256: &str,
    ) -> Result<castoricewish_updater::job::Authorization, String> {
        if !crate::update_trust::RELEASE_SIGNATURE_VERIFICATION_ENABLED {
            return Ok(castoricewish_updater::job::Authorization {
                key_id: String::new(),
                signature: String::new(),
                payload: castoricewish_updater::job::Payload {
                    product: "CastoriceWish".into(),
                    platform: "windows-x86_64".into(),
                    channel: "production".into(),
                    current_version: current_version.into(),
                    current_sha256: current_sha256.into(),
                    target_version: self.manifest.version.clone(),
                    target_sha256: self.manifest.sha256.clone(),
                    target_size: self.manifest.size,
                },
            });
        }
        self.authorizations()
            .iter()
            .find(|a| {
                a.payload.current_version == current_version
                    && a.payload.current_sha256 == current_sha256
                    && a.payload.target_version == self.version()
                    && a.payload.target_sha256 == self.manifest.sha256
                    && a.payload.target_size == self.manifest.size
            })
            .cloned()
            .ok_or_else(|| "发行者尚未签署从当前程序升级的授权，请前往 GitHub 下载页。".into())
    }
    pub fn authorizations(&self) -> &[castoricewish_updater::job::Authorization] {
        &self.authorizations
    }
    pub fn version(&self) -> &str {
        &self.version
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn session(&self) -> &Arc<castoricewish_updater::session::Session> {
        &self.session
    }
}

fn no_link(path: &Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| "更新缓存不可读。")?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("更新缓存包含重解析点，已拒绝使用。".into());
        }
    }
    if metadata.file_type().is_symlink() {
        return Err("更新缓存包含符号链接，已拒绝使用。".into());
    }
    Ok(())
}
async fn verify_file(
    path: &Path,
    manifest: &Manifest,
    cancel: &CancellationToken,
) -> Result<(), String> {
    no_link(path)?;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|_| "无法读取更新文件。")?;
    if file
        .metadata()
        .await
        .map_err(|_| "无法读取更新文件信息。")?
        .len()
        != manifest.size
    {
        return Err("更新文件大小校验失败。".into());
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut size = 0;
    loop {
        let count = tokio::select! { _ = cancel.cancelled() => return Err(CANCELLED.into()), result = file.read(&mut buffer) => result.map_err(|_| "读取更新文件失败。")? };
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > manifest.size {
            return Err("更新文件大小校验失败。".into());
        }
        hash.update(&buffer[..count]);
    }
    if size != manifest.size || format!("{:x}", hash.finalize()) != manifest.sha256 {
        return Err("更新文件 SHA-256 校验失败。".into());
    }
    Ok(())
}
async fn revalidate(update: &VerifiedUpdate, cancel: &CancellationToken) -> Result<(), String> {
    no_link(update.session.path())?;
    verify_file(update.path(), &update.manifest, cancel).await
}

fn allowed_redirect(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none_or(|p| p == 443)
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}
fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent(concat!("CastoriceWish/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30 * 60))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !allowed_redirect(attempt.url()) {
                attempt.error("更新下载重定向未通过来源校验")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "无法初始化更新下载。".into())
}
async fn response(
    client: &Client,
    url: &str,
    cancel: &CancellationToken,
) -> Result<reqwest::Response, String> {
    let response = tokio::select! { _ = cancel.cancelled() => return Err(CANCELLED.into()), result = client.get(url).send() => result.map_err(|_| "更新下载连接失败或超时，请重试。")? };
    if !response.status().is_success() || response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "更新下载失败（HTTP {}），可重试或前往 GitHub 下载页。",
            response.status().as_u16()
        ));
    }
    Ok(response)
}
async fn small_body(
    mut response: reqwest::Response,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|s| s > MAX_MANIFEST as u64)
    {
        return Err("签名清单过大。".into());
    }
    let mut bytes = Vec::new();
    loop {
        let chunk = tokio::select! { _ = cancel.cancelled() => return Err(CANCELLED.into()), result = response.chunk() => result.map_err(|_| "签名清单下载失败。")? };
        let Some(chunk) = chunk else {
            break;
        };
        if bytes.len() + chunk.len() > MAX_MANIFEST {
            return Err("签名清单过大。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    task_id: String,
    phase: &'static str,
    received: u64,
    total: u64,
}
async fn transfer(
    client: &Client,
    base: &str,
    stage: &Path,
    version: &str,
    trust: &Trust,
    cancel: &CancellationToken,
    progress: &impl Fn(&'static str, u64, u64),
) -> Result<(Manifest, Vec<castoricewish_updater::job::Authorization>), String> {
    let bytes = tokio::time::timeout(Duration::from_secs(20), async {
        small_body(
            response(client, &format!("{base}/{}", manifest_name(trust)), cancel).await?,
            cancel,
        )
        .await
    })
    .await
    .map_err(|_| "签名清单下载超时。")??;
    let manifest = verify_manifest(&bytes, version, trust)?;
    let mut source = response(client, &format!("{base}/{ASSET}"), cancel).await?;
    if source
        .content_length()
        .is_some_and(|size| size != manifest.size)
    {
        return Err("下载长度与签名清单不匹配。".into());
    }
    let path = stage.join(ASSET);
    let mut file = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&path)
        .await
        .map_err(|_| "无法创建更新暂存文件，请检查磁盘空间。")?;
    let mut received = 0;
    let mut last = Instant::now();
    progress("downloading", 0, manifest.size);
    loop {
        let chunk = tokio::select! { _ = cancel.cancelled() => return Err(CANCELLED.into()), result = tokio::time::timeout(Duration::from_secs(30), source.chunk()) => result.map_err(|_| "更新下载长时间无响应，请重试。")?.map_err(|_| "更新下载中断，请重试。")? };
        let Some(chunk) = chunk else {
            break;
        };
        received += chunk.len() as u64;
        if received > manifest.size {
            return Err("更新下载超出签名声明大小。".into());
        }
        file.write_all(&chunk)
            .await
            .map_err(|_| "更新文件写入失败，请检查磁盘空间后重试。")?;
        if last.elapsed() > Duration::from_millis(100) {
            progress("downloading", received, manifest.size);
            last = Instant::now();
        }
    }
    file.sync_all().await.map_err(|_| "更新文件写入失败。")?;
    drop(file);
    progress("verifying", received, manifest.size);
    verify_file(&path, &manifest, cancel).await?;
    Ok((manifest, authorizations(&bytes, trust)?))
}

#[derive(Default)]
struct Control {
    active: Option<(String, CancellationToken)>,
    cancelled: HashSet<String>,
    ready: Option<(String, VerifiedUpdate)>,
    sessions: Vec<PathBuf>,
}
#[derive(Default)]
pub struct Downloads {
    control: Mutex<Control>,
}
impl Downloads {
    pub fn shutdown(&self) -> Result<(), String> {
        let mut control = self.control.lock().map_err(|_| "更新服务繁忙。")?;
        if let Some((_, token)) = &control.active {
            token.cancel();
        }
        control.ready = None;
        let target = std::env::current_exe().map_err(|e| e.to_string())?;
        for path in &control.sessions {
            if path.exists() {
                castoricewish_updater::session::spawn_cleaner(path, &target, &target)?;
            }
        }
        Ok(())
    }
}
fn task_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id)
        .map(|_| ())
        .map_err(|_| "更新任务编号无效。".into())
}
pub(crate) fn legacy_cache_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(feature = "integration-test")]
    {
        let _ = app;
        std::env::current_exe()
            .map(|p| p.parent().unwrap().join(".update-cache"))
            .map_err(|_| "无法定位隔离缓存。".into())
    }
    #[cfg(not(feature = "integration-test"))]
    app.path()
        .app_cache_dir()
        .map(|p| p.join("app-updates"))
        .map_err(|_| "无法定位更新缓存目录。".into())
}

#[tauri::command]
pub async fn download_app_update(
    app: tauri::AppHandle,
    downloads: tauri::State<'_, Downloads>,
    version: String,
    task_id: String,
) -> Result<serde_json::Value, String> {
    validate_version(&version)?;
    self::task_id(&task_id)?;
    let trust = trust()?;
    let cancel = CancellationToken::new();
    {
        let mut control = downloads.control.lock().map_err(|_| "更新服务繁忙。")?;
        if control.active.is_some() {
            return Err("已有更新任务正在进行。".into());
        }
        if control.cancelled.remove(&task_id) {
            return Err(CANCELLED.into());
        }
        control.active = Some((task_id.clone(), cancel.clone()));
    }
    let result = async {
        let progress = |phase, received, total| {
            let _ = app.emit(
                "app-update-progress",
                Progress {
                    task_id: task_id.clone(),
                    phase,
                    received,
                    total,
                },
            );
        };
        let base = download_base(&version)?;
        let target = std::env::current_exe().map_err(|e| e.to_string())?;
        let session = Arc::new(castoricewish_updater::session::Session::create(&target)?);
        {
            let mut control = downloads.control.lock().map_err(|_| "更新服务繁忙。")?;
            control.ready = None;
            control.sessions.retain(|p| p.exists());
            control.sessions.push(session.path().into());
        }
        let artifact = prepare(
            DownloadRequest {
                session,
                version: &version,
                trust: &trust,
                cancel: &cancel,
                client: &client()?,
                base: &base,
            },
            &progress,
        )
        .await?;
        let mut control = downloads.control.lock().map_err(|_| "更新服务繁忙。")?;
        if cancel.is_cancelled() {
            return Err(CANCELLED.into());
        }
        control.ready = Some((task_id.clone(), artifact));
        Ok(serde_json::json!({"version":version}))
    }
    .await;
    if let Ok(mut control) = downloads.control.lock() {
        control.active = None;
    }
    result
}

struct DownloadRequest<'a> {
    session: Arc<castoricewish_updater::session::Session>,
    version: &'a str,
    trust: &'a Trust,
    cancel: &'a CancellationToken,
    client: &'a Client,
    base: &'a str,
}
async fn prepare(
    request: DownloadRequest<'_>,
    progress: &impl Fn(&'static str, u64, u64),
) -> Result<VerifiedUpdate, String> {
    let DownloadRequest {
        session,
        version,
        trust,
        cancel,
        client,
        base,
    } = request;
    if cancel.is_cancelled() {
        return Err(CANCELLED.into());
    }
    let (manifest, authorizations) = transfer(
        client,
        base,
        session.path(),
        version,
        trust,
        cancel,
        progress,
    )
    .await?;
    if cancel.is_cancelled() {
        return Err(CANCELLED.into());
    }
    Ok(VerifiedUpdate {
        version: version.into(),
        path: session.path().join(ASSET),
        authorizations,
        manifest,
        session,
    })
}
#[tauri::command]
pub fn cancel_app_update(
    downloads: tauri::State<'_, Downloads>,
    task_id: String,
) -> Result<(), String> {
    self::task_id(&task_id)?;
    let mut control = downloads.control.lock().map_err(|_| "更新服务繁忙。")?;
    if control.ready.as_ref().is_some_and(|(id, _)| id == &task_id) {
        control.ready = None;
        return Ok(());
    }
    if let Some((id, cancel)) = &control.active {
        if id == &task_id {
            cancel.cancel();
            return Ok(());
        }
    }
    if control.cancelled.len() >= 32 {
        control.cancelled.clear();
    }
    control.cancelled.insert(task_id);
    Ok(())
}
#[tauri::command]
pub async fn install_app_update(
    app: tauri::AppHandle,
    version: String,
) -> Result<(), InstallError> {
    validate_version(&version).map_err(InstallError::verification)?;
    let artifact = app
        .state::<Downloads>()
        .control
        .lock()
        .map_err(|_| InstallError::verification("更新服务繁忙。".into()))?
        .ready
        .take()
        .filter(|(_, update)| update.version == version)
        .map(|(_, update)| update)
        .ok_or_else(|| InstallError::verification("本次下载已结束或已清理，请重新下载。".into()))?;
    revalidate(&artifact, &CancellationToken::new())
        .await
        .map_err(InstallError::verification)?;
    if app
        .state::<crate::Runtime>()
        .close_waiting
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err(InstallError::verification(
            "关闭流程已经开始，请重新打开程序后更新。".into(),
        ));
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| InstallError::verification("主窗口不可用。".into()))?;
    app.state::<crate::app_update_install::Installs>()
        .queue(&artifact)
        .map_err(|message| InstallError {
            kind: "helper",
            message,
        })?;
    crate::closing::request_close(&window, false);
    Ok(())
}
fn download_base(version: &str) -> Result<String, String> {
    #[cfg(feature = "integration-test")]
    if let Ok(base) = std::env::var("CW_P4_TEST_SERVER") {
        let url = Url::parse(&base).map_err(|_| "隔离服务地址无效。")?;
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("隔离测试仅允许 loopback。".into());
        }
        return Ok(format!("{}/{version}", base.trim_end_matches('/')));
    }
    Ok(format!(
        "https://github.com/{REPOSITORY}/releases/download/v{version}"
    ))
}
#[derive(Serialize)]
pub struct InstallError {
    kind: &'static str,
    message: String,
}
impl InstallError {
    fn verification(message: String) -> Self {
        Self {
            kind: "verification",
            message,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{json, Value};
    use std::cell::{Cell, RefCell};
    use tokio::net::TcpListener;

    const VERSION: &str = "99.0.0";
    fn unsigned_metadata(binary: &[u8]) -> Value {
        json!({"schemaVersion":1,"product":"CastoriceWish","version":VERSION,"tag":format!("v{VERSION}"),
            "repository":REPOSITORY,"platform":"windows-x64-portable","signed":false,
            "assets":[{"name":ASSET,"size":binary.len(),"sha256":format!("{:x}",Sha256::digest(binary))},
                {"name":"CastoriceWish-Portable.zip","size":1024,"sha256":"1".repeat(64)}]})
    }
    #[tokio::test]
    async fn disabled_signatures_download_unsigned_metadata_recheck_cache_and_bind_handoff() {
        let (_, binary, mut trust) = fixture(json!({}));
        trust.verify_signatures = false;
        let metadata = unsigned_metadata(&binary);
        let (base, server) = server(vec![
            http("200 OK", &serde_json::to_vec(&metadata).unwrap()),
            http("200 OK", &binary),
        ])
        .await;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("cache");
        let cancel = CancellationToken::new();
        let update = run(&root, &base, &trust, &cancel, &|_, _, _| {})
            .await
            .unwrap();
        let requests = server.await.unwrap();
        assert!(requests[0].starts_with("GET /update.json "));
        assert!(requests[1].contains(ASSET));
        assert!(!update.session.path().join("update.json").exists());
        let auth = update.authorization_for("0.3.7", &"a".repeat(64)).unwrap();
        assert!(auth.key_id.is_empty() && auth.signature.is_empty());
        assert_eq!(
            auth.payload.target_sha256,
            format!("{:x}", Sha256::digest(&binary))
        );
        assert_eq!(auth.payload.current_sha256, "a".repeat(64));
        auth.verify_production().unwrap();
        revalidate(&update, &cancel).await.unwrap();
        assert_eq!(update.manifest.size, binary.len() as u64);
        std::fs::write(update.path(), vec![0; binary.len()]).unwrap();
        assert!(revalidate(&update, &cancel).await.is_err());
    }
    #[test]
    fn unsigned_policy_rejects_wrong_identity_downgrades_and_invalid_file_metadata() {
        let (_, binary, mut trust) = fixture(json!({}));
        trust.verify_signatures = false;
        let original = unsigned_metadata(&binary);
        for change in 0..12 {
            let mut m = original.clone();
            match change {
                0 => m["product"] = json!("Other"),
                1 => m["repository"] = json!("evil/repo"),
                2 => m["version"] = json!("0.2.0"),
                3 => m["tag"] = json!("v0.2.0"),
                4 => m["platform"] = json!("linux-x64"),
                5 => m["assets"][0]["name"] = json!("../evil.exe"),
                6 => m["assets"][0]["sha256"] = json!("A".repeat(64)),
                7 => m["assets"][0]["size"] = json!(MAX_EXE + 1),
                8 => m["assets"][0]["size"] = json!(1023),
                9 => m["assets"][1]["name"] = json!(ASSET),
                10 => m["schemaVersion"] = json!(2),
                _ => m["publicKey"] = json!("untrusted"),
            }
            assert!(
                verify_manifest(&serde_json::to_vec(&m).unwrap(), VERSION, &trust).is_err(),
                "change={change}"
            );
        }
        let compiled = super::trust().unwrap();
        assert!(!compiled.verify_signatures);
        #[cfg(not(feature = "integration-test"))]
        assert_eq!(compiled.keys[0].id, "castoricewish-release-2026-01");
    }
    fn fixture(patch: Value) -> (Vec<u8>, Vec<u8>, Trust) {
        // Ephemeral test key: no private seed is persisted in source, fixtures or packages.
        let mut seed = Sha256::new();
        seed.update(uuid::Uuid::new_v4().as_bytes());
        seed.update(uuid::Uuid::new_v4().as_bytes());
        let key = SigningKey::from_bytes(&seed.finalize().into());
        let binary = vec![0x5a; 128 * 1024];
        let mut payload = json!({"schema":1,"repository":REPOSITORY,"version":VERSION,"tag":format!("v{VERSION}"),"target":"windows-x86_64","asset":ASSET,"size":binary.len(),"sha256":format!("{:x}",Sha256::digest(&binary))});
        for (key, value) in patch.as_object().unwrap() {
            payload[key] = value.clone();
        }
        let bytes = serde_json::to_vec(&payload).unwrap();
        let mut message = DOMAIN.to_vec();
        message.extend_from_slice(&bytes);
        let envelope = json!({"key_id":"test-only","payload":STANDARD.encode(bytes),"signature":STANDARD.encode(key.sign(&message).to_bytes())});
        (
            serde_json::to_vec(&envelope).unwrap(),
            binary,
            Trust {
                schema: 1,
                verify_signatures: true,
                keys: vec![TrustedKey {
                    id: "test-only".into(),
                    public_key: STANDARD.encode(key.verifying_key().as_bytes()),
                }],
            },
        )
    }
    fn http(status: &str, body: &[u8]) -> Vec<u8> {
        let mut response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        response.extend_from_slice(body);
        response
    }
    async fn server(responses: Vec<Vec<u8>>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut requests = vec![];
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buffer = vec![0; 8192];
                let length = stream.read(&mut buffer).await.unwrap();
                requests.push(String::from_utf8_lossy(&buffer[..length]).into_owned());
                let _ = stream.write_all(&response).await;
            }
            requests
        });
        (base, task)
    }
    async fn run(
        root: &Path,
        base: &str,
        trust: &Trust,
        cancel: &CancellationToken,
        progress: &impl Fn(&'static str, u64, u64),
    ) -> Result<VerifiedUpdate, String> {
        std::fs::create_dir_all(root).unwrap();
        let session =
            Arc::new(castoricewish_updater::session::Session::create(&root.join(ASSET)).unwrap());
        prepare(
            DownloadRequest {
                session,
                version: VERSION,
                trust,
                cancel,
                client: &client()?,
                base,
            },
            progress,
        )
        .await
    }
    #[test]
    fn signature_binds_version_platform_repository_asset_size_and_hash() {
        let (bytes, _, trust) = fixture(json!({}));
        assert!(verify_manifest(&bytes, VERSION, &trust).is_ok());
        for patch in [
            json!({"version":"98.0.0"}),
            json!({"tag":"v98.0.0"}),
            json!({"repository":"evil/repo"}),
            json!({"target":"windows-aarch64"}),
            json!({"asset":"../evil.exe"}),
            json!({"size":0}),
            json!({"size":MAX_EXE+1}),
            json!({"sha256":"x".repeat(64)}),
            json!({"extra":"not allowed"}),
        ] {
            let (bytes, _, trust) = fixture(patch);
            assert!(verify_manifest(&bytes, VERSION, &trust).is_err());
        }
        let mut envelope: Value = serde_json::from_slice(&bytes).unwrap();
        envelope["key_id"] = json!("unknown");
        assert!(verify_manifest(&serde_json::to_vec(&envelope).unwrap(), VERSION, &trust).is_err());
        envelope["key_id"] = json!("test-only");
        envelope["payload"] = json!(STANDARD.encode(b"tampered"));
        assert!(verify_manifest(&serde_json::to_vec(&envelope).unwrap(), VERSION, &trust).is_err());
        assert!(verify_manifest(br#"{"signed":false}"#, VERSION, &trust).is_err());
    }
    #[test]
    fn node_release_signer_interoperates_with_native_strict_verification() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/app-update-signature.json"
        ))
        .unwrap();
        let trust = Trust {
            schema: 1,
            verify_signatures: true,
            keys: vec![TrustedKey {
                id: "interop-test-only".into(),
                public_key: fixture["public_key"].as_str().unwrap().into(),
            }],
        };
        let bytes = serde_json::to_vec(&fixture["envelope"]).unwrap();
        let manifest = verify_manifest(&bytes, VERSION, &trust).unwrap();
        let binary = STANDARD
            .decode(fixture["binary"].as_str().unwrap())
            .unwrap();
        assert_eq!(manifest.sha256, format!("{:x}", Sha256::digest(binary)));
    }
    #[test]
    fn production_trust_is_fail_closed_and_rejects_downgrades_and_unsafe_redirects() {
        if let Ok(trust) = trust() {
            assert!(trust
                .keys
                .iter()
                .all(|k| k.id != "test-only" && k.id != "interop-test-only"));
        }
        for version in [
            env!("CARGO_PKG_VERSION"),
            "0.2.0",
            "../99.0.0",
            "99.0.0-beta",
            "99.00.0",
            "v99.0.0",
        ] {
            assert!(validate_version(version).is_err());
        }
        assert!(validate_version(VERSION).is_ok());
        for url in [
            "http://github.com/a",
            "https://github.com.evil/a",
            "https://evil.test/a",
            "https://github.com:444/a",
            "https://user@github.com/a",
            "file:///tmp/a",
        ] {
            assert!(!allowed_redirect(&Url::parse(url).unwrap()));
        }
        assert!(allowed_redirect(
            &Url::parse("https://release-assets.githubusercontent.com/a?token=synthetic").unwrap()
        ));
    }
    #[tokio::test]
    async fn download_always_uses_network_and_rechecks_current_session_before_handoff() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("updates");
        let (envelope, binary, trust) = fixture(json!({}));
        let cancel = CancellationToken::new();
        let (base, server) = server(vec![http("200 OK", &envelope), http("200 OK", &binary)]).await;
        let events = RefCell::new(vec![]);
        let artifact = run(&root, &base, &trust, &cancel, &|p, r, t| {
            events.borrow_mut().push((p, r, t))
        })
        .await
        .unwrap();
        assert_eq!(tokio::fs::read(artifact.path()).await.unwrap(), binary);
        let requests = server.await.unwrap();
        assert!(requests[0].contains(MANIFEST));
        assert!(requests[1].contains(ASSET));
        assert!(!requests.join("").to_lowercase().contains("authorization"));
        assert!(events
            .borrow()
            .iter()
            .any(|(p, r, t)| *p == "verifying" && *r == binary.len() as u64 && r == t));
        // A new task cannot reuse this completed download, including while it exists.
        assert!(
            run(&root, "http://127.0.0.1:1", &trust, &cancel, &|_, _, _| {})
                .await
                .is_err()
        );
        let (base, second_server) =
            self::server(vec![http("200 OK", &envelope), http("200 OK", &binary)]).await;
        let verified = run(&root, &base, &trust, &cancel, &|_, _, _| {})
            .await
            .unwrap();
        assert_eq!(second_server.await.unwrap().len(), 2);
        assert_ne!(verified.path(), artifact.path());
        struct MockInstaller(Cell<usize>);
        impl UpdateInstaller for MockInstaller {
            fn handoff(&self, _: &VerifiedUpdate) -> Result<(), String> {
                self.0.set(self.0.get() + 1);
                Ok(())
            }
        }
        let installer = MockInstaller(Cell::new(0));
        installer.handoff(&verified).unwrap();
        assert_eq!(installer.0.get(), 1);
        assert!(PendingHelper
            .handoff(&verified)
            .unwrap_err()
            .contains("尚未就绪"));
        let mut damaged = binary;
        damaged[3] ^= 1;
        tokio::fs::write(artifact.path(), &damaged).await.unwrap();
        assert!(revalidate(&artifact, &cancel)
            .await
            .err()
            .unwrap()
            .contains("SHA-256"));
        assert_eq!(installer.0.get(), 1, "重新校验失败不得调用助手");
        drop(artifact);
        drop(verified);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    }
    #[tokio::test]
    async fn unsigned_and_bad_signature_never_fetch_executable_or_publish_cache() {
        for bytes in [br#"{"signed":false}"#.to_vec(), {
            let (bytes, _, _) = fixture(json!({}));
            let mut e: Value = serde_json::from_slice(&bytes).unwrap();
            e["signature"] = json!(STANDARD.encode([0; 64]));
            serde_json::to_vec(&e).unwrap()
        }] {
            let dir = tempfile::tempdir().unwrap();
            let (_, _, trust) = fixture(json!({}));
            let (base, server) = server(vec![http("200 OK", &bytes)]).await;
            assert!(run(
                dir.path(),
                &base,
                &trust,
                &CancellationToken::new(),
                &|_, _, _| {}
            )
            .await
            .is_err());
            assert_eq!(server.await.unwrap().len(), 1);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
    }
    #[tokio::test]
    async fn corrupted_truncated_oversized_and_http_failures_leave_no_partial_cache_and_allow_retry(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let (envelope, binary, trust) = fixture(json!({}));
        let mut corrupt = binary.clone();
        corrupt[0] ^= 1;
        for content in [
            http("200 OK", &corrupt),
            http("200 OK", &binary[..50]),
            http("200 OK", &vec![0; binary.len() + 1]),
            http("500 Server Error", b"secret response"),
        ] {
            let (base, server) = server(vec![http("200 OK", &envelope), content]).await;
            assert!(run(
                dir.path(),
                &base,
                &trust,
                &CancellationToken::new(),
                &|_, _, _| {}
            )
            .await
            .is_err());
            server.await.unwrap();
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
        let (base, server) = server(vec![http("200 OK", &envelope), http("200 OK", &binary)]).await;
        assert!(run(
            dir.path(),
            &base,
            &trust,
            &CancellationToken::new(),
            &|_, _, _| {}
        )
        .await
        .is_ok());
        server.await.unwrap();
    }
    #[tokio::test]
    async fn cancellation_cleans_unique_stage_without_touching_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("cache");
        std::fs::write(dir.path().join("sentinel"), b"preserve").unwrap();
        let (envelope, binary, trust) = fixture(json!({}));
        let cancel = CancellationToken::new();
        let (base, server) = server(vec![http("200 OK", &envelope), http("200 OK", &binary)]).await;
        let result = run(&root, &base, &trust, &cancel, &|p, _, _| {
            if p == "downloading" {
                cancel.cancel()
            }
        })
        .await;
        assert_eq!(result.err().unwrap(), CANCELLED);
        server.await.unwrap();
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
        assert_eq!(
            std::fs::read(dir.path().join("sentinel")).unwrap(),
            b"preserve"
        );
    }
    #[tokio::test]
    async fn bounded_manifest_and_network_errors_are_retryable() {
        let dir = tempfile::tempdir().unwrap();
        let (_, _, trust) = fixture(json!({}));
        for content in [
            http("404 Not Found", b"missing"),
            http("403 Forbidden", b"limited"),
            http("200 OK", &vec![0; MAX_MANIFEST + 1]),
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/evil\r\nContent-Length: 0\r\n\r\n"
                .to_vec(),
        ] {
            let (base, server) = server(vec![content]).await;
            assert!(run(
                dir.path(),
                &base,
                &trust,
                &CancellationToken::new(),
                &|_, _, _| {}
            )
            .await
            .is_err());
            server.await.unwrap();
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
        assert!(run(
            dir.path(),
            "http://127.0.0.1:1",
            &trust,
            &CancellationToken::new(),
            &|_, _, _| {}
        )
        .await
        .is_err());
    }
}
