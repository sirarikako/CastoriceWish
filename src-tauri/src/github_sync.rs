//! Manual and post-record-update whole-archive snapshots. Credentials only reach api.github.com.
use crate::{
    github_token,
    storage::{self, Store},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
const CONFIG: &str = "github-sync.json";
const MAX_SNAPSHOT: usize = 20 * 1024 * 1024;
const API: &str = "https://api.github.com/";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Target {
    repository: String,
    branch: String,
    path: String,
}
impl Default for Target {
    fn default() -> Self {
        Self {
            repository: String::new(),
            branch: "main".into(),
            path: "CastoriceWish/snapshot.json".into(),
        }
    }
}
impl Target {
    fn automatic(&self) -> Self {
        // The configured path is validated before use. Appending a fixed suffix
        // preserves its directory and always differs from the manual filename.
        Self {
            path: format!("{}.auto.json", self.path.strip_suffix(".json").unwrap()),
            ..self.clone()
        }
    }
    fn validate(mut self) -> Result<Self> {
        self.repository = self.repository.trim().to_string();
        self.branch = self.branch.trim().to_string();
        self.path = self.path.trim().to_string();
        let parts: Vec<_> = self.repository.split('/').collect();
        let valid_part = |s: &str| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                && s != "."
                && s != ".."
        };
        if parts.len() != 2 || !parts.iter().all(|p| valid_part(p)) || self.repository.len() > 160 {
            return Err("仓库格式应为 用户名/仓库名。".into());
        }
        if self.branch.is_empty()
            || self.branch.len() > 200
            || self.branch.starts_with('-')
            || self.branch.contains("..")
            || self.branch.contains("@{")
            || self.branch.ends_with('.')
            || self.branch.ends_with('/')
            || self
                .branch
                .split('/')
                .any(|p| p.is_empty() || p.starts_with('.') || p.ends_with(".lock"))
            || self
                .branch
                .chars()
                .any(|c| c.is_control() || " ~^:?*[\\".contains(c))
        {
            return Err("GitHub 分支名称无效。".into());
        }
        if self.path.len() > 240
            || !self.path.ends_with(".json")
            || self
                .path
                .split('/')
                .any(|p| !valid_part(p) || p.starts_with('.'))
        {
            return Err("备份路径应为相对的 JSON 文件路径，不能使用隐藏目录或上级目录。".into());
        }
        Ok(self)
    }
}
fn config(directory: &Path) -> Result<Target> {
    let path = directory.join(CONFIG);
    if !path
        .try_exists()
        .map_err(|_| "无法读取 GitHub 同步配置。")?
    {
        return Ok(Target::default());
    }
    let bytes = storage::read_bounded(&path, 4096)?;
    serde_json::from_slice::<Target>(&bytes)
        .map_err(|_| "GitHub 同步配置损坏，请重新保存。")?
        .validate()
}
fn status(directory: &Path, target: Target) -> Value {
    json!({"target":target,"autoPath":target.automatic().path,"tokenConfigured":github_token::sync_configured(directory)})
}
fn digest(value: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(value).expect("JSON value"))
    )
}
fn summary(state: &Value) -> Value {
    let accounts = state["accounts"].as_array().expect("validated state");
    json!({"accounts":accounts.len(),"records":accounts.iter().map(|a| a["records"].as_array().unwrap().len()).sum::<usize>(),"appName":state["settings"]["appName"],"updatedAt":state["updatedAt"]})
}
fn snapshot(state: &Value) -> Result<Value> {
    let mut state = storage::validate_state(state.clone())?;
    state["settings"]["gamePaths"] = json!({"genshin":"","starrail":""});
    state["settings"]["logPaths"] = json!({"genshin":"","starrail":""});
    let value = json!({"format":"CastoriceWishSync","version":1,"appVersion":env!("CARGO_PKG_VERSION"),"exportedAt":chrono::Utc::now().to_rfc3339(),"state":state});
    if serde_json::to_vec(&value).unwrap().len() > MAX_SNAPSHOT {
        return Err("同步快照超过 20 MiB，请缩小自定义图片后重试。".into());
    }
    Ok(value)
}
fn parse_snapshot(bytes: &[u8]) -> Result<Value> {
    if bytes.len() > MAX_SNAPSHOT {
        return Err("云端备份超过 20 MiB，已停止读取。".into());
    }
    let mut value: Value =
        serde_json::from_slice(bytes).map_err(|_| "云端备份不是有效 JSON，原档案保留。")?;
    if value["format"] != "CastoriceWishSync"
        || value["version"] != 1
        || value["exportedAt"]
            .as_str()
            .is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
    {
        return Err("云端文件不是受支持的 CastoriceWish 同步备份，请更换文件路径。".into());
    }
    value["state"] = storage::validate_state(value["state"].take())?;
    Ok(value)
}
pub struct Plan {
    id: String,
    direction: String,
    target: Target,
    fingerprint: String,
    remote_sha: Option<String>,
    payload: Value,
    created: Instant,
}
#[derive(Default)]
pub struct Service {
    pending: Mutex<Option<Plan>>,
    pub automatic: Mutex<()>,
}

/// Owns a saved snapshot and credentials; no archive or service locks cross HTTP.
pub struct AutomaticUpload {
    api: Api,
    local: Value,
    target: Target,
}
impl AutomaticUpload {
    pub async fn run(self) -> Result<Value> {
        upload_automatic(&self.api, self.local, self.target).await
    }
}

struct Api {
    client: Client,
    base: url::Url,
    token: String,
}
impl Api {
    fn new(token: String) -> Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(45))
                .user_agent("CastoriceWish")
                .build()
                .map_err(|_| "无法初始化 GitHub 同步。")?,
            base: url::Url::parse(API).unwrap(),
            token,
        })
    }
    fn url(&self, target: &Target, suffix: &[&str]) -> url::Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .push("repos")
            .extend(target.repository.split('/'))
            .extend(suffix.iter().copied());
        url
    }
    async fn request(
        &self,
        method: reqwest::Method,
        url: url::Url,
        raw: bool,
        body: Option<Value>,
    ) -> Result<reqwest::Response> {
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(&self.token)
            .header(
                "Accept",
                if raw {
                    "application/vnd.github.raw+json"
                } else {
                    "application/vnd.github.object+json"
                },
            )
            .header("X-GitHub-Api-Version", "2026-03-10");
        if let Some(body) = body {
            request = request.json(&body);
        }
        request
            .send()
            .await
            .map_err(|_| "GitHub 网络请求失败或超时，请重试。".into())
    }
    async fn bytes(response: reqwest::Response, maximum: usize) -> Result<Vec<u8>> {
        if !response.status().is_success() {
            return Err(http_error(response.status()));
        }
        if response
            .content_length()
            .is_some_and(|size| size > maximum as u64)
        {
            return Err("GitHub 响应超过大小限制。".into());
        }
        let mut bytes = Vec::new();
        let mut response = response;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "GitHub 响应未完整接收，请重试。")?
        {
            if bytes.len() + chunk.len() > maximum {
                return Err("GitHub 响应超过大小限制。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
    async fn json(response: reqwest::Response) -> Result<Value> {
        serde_json::from_slice(&Self::bytes(response, 2 * 1024 * 1024).await?)
            .map_err(|_| "GitHub 响应格式无效。".into())
    }
    async fn revision(&self, target: &Target) -> Result<String> {
        let repo = Self::json(
            self.request(reqwest::Method::GET, self.url(target, &[]), false, None)
                .await?,
        )
        .await?;
        if repo["private"] != true {
            return Err("数据同步只允许私有仓库，请使用专用私有仓库保护个人记录。".into());
        }
        let branch = Self::json(
            self.request(
                reqwest::Method::GET,
                self.url(target, &["branches", &target.branch]),
                false,
                None,
            )
            .await?,
        )
        .await?;
        let sha = branch["commit"]["sha"]
            .as_str()
            .ok_or("分支不存在或尚未初始化，请先在 GitHub 创建该分支。")?;
        if !valid_sha(sha) {
            return Err("GitHub 分支摘要无效。".into());
        }
        Ok(sha.to_string())
    }
    fn contents_url(&self, target: &Target, revision: &str) -> url::Url {
        let mut url = self.url(target, &["contents"]);
        url.path_segments_mut()
            .unwrap()
            .extend(target.path.split('/'));
        url.query_pairs_mut().append_pair("ref", revision);
        url
    }
    async fn file_sha(&self, target: &Target, revision: &str) -> Result<Option<String>> {
        let response = self
            .request(
                reqwest::Method::GET,
                self.contents_url(target, revision),
                false,
                None,
            )
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let value = Self::json(response).await?;
        if value["type"] != "file"
            || value["size"]
                .as_u64()
                .is_none_or(|n| n > MAX_SNAPSHOT as u64)
        {
            return Err("云端目标不是普通文件或超过 20 MiB。".into());
        }
        let sha = value["sha"]
            .as_str()
            .filter(|s| valid_sha(s))
            .ok_or("GitHub 文件摘要无效。")?;
        Ok(Some(sha.into()))
    }
    async fn read(&self, target: &Target) -> Result<(Option<String>, Option<Value>)> {
        let revision = self.revision(target).await?;
        let sha = self.file_sha(target, &revision).await?;
        let snapshot = if sha.is_some() {
            let response = self
                .request(
                    reqwest::Method::GET,
                    self.contents_url(target, &revision),
                    true,
                    None,
                )
                .await?;
            Some(parse_snapshot(&Self::bytes(response, MAX_SNAPSHOT).await?)?)
        } else {
            None
        };
        Ok((sha, snapshot))
    }
    async fn check_remote(&self, plan: &Plan) -> Result<()> {
        let revision = self.revision(&plan.target).await?;
        if self.file_sha(&plan.target, &revision).await? != plan.remote_sha {
            return Err("云端备份已在其他设备修改，请重新预览后操作。".into());
        }
        Ok(())
    }
    async fn upload(&self, plan: &Plan) -> Result<()> {
        let mut body = json!({"message":format!("同步抽卡档案与设置（{}）",chrono::Utc::now().format("%Y-%m-%d %H:%M UTC")),"branch":plan.target.branch,"content":STANDARD.encode(serde_json::to_vec(&plan.payload).unwrap())});
        if let Some(sha) = &plan.remote_sha {
            body["sha"] = json!(sha);
        }
        let mut url = self.contents_url(&plan.target, "");
        url.set_query(None);
        let response = self
            .request(reqwest::Method::PUT, url, false, Some(body))
            .await?;
        let value = Self::json(response).await?;
        if value["content"]["sha"]
            .as_str()
            .is_none_or(|s| !valid_sha(s))
        {
            return Err("GitHub 未返回有效写入确认，请重新预览核对云端状态。".into());
        }
        Ok(())
    }
}
fn valid_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn http_error(code: StatusCode) -> String {
    match code.as_u16() {
        401 => "GitHub Token 无效或已过期，请重新配置。",
        403 | 429 => "GitHub 权限不足或已限流，请检查目标仓库 Contents 读写权限，稍后重试。",
        404 => "GitHub 仓库或分支不可访问，请检查名称、分支初始化状态和 Token 授权。",
        409 | 422 => "GitHub 写入冲突或分支限制，请重新预览并检查分支写入权限。",
        300..=399 => "GitHub 返回重定向，请检查并保存仓库当前名称。",
        _ => "GitHub 服务请求失败，请稍后重试。",
    }
    .into()
}
impl Service {
    pub async fn prepare_automatic(&self, store: &Store) -> Result<Option<AutomaticUpload>> {
        let mut pending = self.pending.lock().await;
        let Some(token) = github_token::load_sync(store.directory())? else {
            return Ok(None);
        };
        let target = config(store.directory())?.validate()?.automatic();
        *pending = None;
        let local = store
            .load()
            .await?
            .ok_or("本地档案未初始化，已停止自动备份。")?;
        Ok(Some(AutomaticUpload {
            api: Api::new(token)?,
            local,
            target,
        }))
    }
    pub async fn status(&self, directory: &Path) -> Result<Value> {
        let _guard = self.pending.lock().await;
        Ok(match config(directory) {
            Ok(target) => status(directory, target),
            Err(error) => {
                let mut result = status(directory, Target::default());
                result["warning"] = json!(error);
                result
            }
        })
    }
    pub async fn configure(
        &self,
        directory: &Path,
        target: Target,
        token: Option<String>,
        remove: bool,
    ) -> Result<Value> {
        let mut pending = self.pending.lock().await;
        // Removing credentials remains possible even when configuration was damaged.
        if remove {
            github_token::save_sync(directory, None)?;
            *pending = None;
            return Ok(status(directory, config(directory).unwrap_or_default()));
        }
        let target = target.validate()?;
        if let Some(token) = token {
            github_token::save_sync(directory, Some(token))?;
        }
        storage::atomic_write(
            &directory.join(CONFIG),
            &serde_json::to_vec_pretty(&target).unwrap(),
        )?;
        *pending = None;
        Ok(status(directory, target))
    }
    pub async fn preview(&self, store: &Store, direction: &str) -> Result<Value> {
        let mut pending = self.pending.lock().await;
        *pending = None;
        if !["upload", "download"].contains(&direction) {
            return Err("同步方向无效。".into());
        }
        let target = config(store.directory())?.validate()?;
        let token = github_token::load_sync(store.directory())?
            .ok_or("请先保存 GitHub 同步专用 Token。")?;
        let local = store
            .load()
            .await?
            .ok_or("本地档案未初始化，请稍后重试。")?;
        let api = Api::new(token)?;
        let (sha, remote) = api.read(&target).await?;
        let (plan, result) = prepare(local, target, direction, sha, remote)?;
        *pending = Some(plan);
        Ok(result)
    }
    pub async fn apply(&self, store: &Store, id: &str) -> Result<Value> {
        let mut pending = self.pending.lock().await;
        if pending.as_ref().is_none_or(|p| p.id != id) {
            return Err("同步预览已失效，请重新预览。".into());
        }
        let plan = pending.take().unwrap();
        let local = store.load().await?.ok_or("本地档案未读取，已停止同步。")?;
        check_local(&plan, &local)?;
        if config(store.directory())? != plan.target {
            return Err("同步配置已变更，请重新预览。".into());
        }
        let token =
            github_token::load_sync(store.directory())?.ok_or("同步 Token 已移除，请重新配置。")?;
        let api = Api::new(token)?;
        api.check_remote(&plan).await?;
        if plan.direction == "upload" {
            api.upload(&plan).await?;
            Ok(json!({"state":null,"message":"全部记录与设置已上传到 GitHub。"}))
        } else {
            restore(store, &plan, &local).await
        }
    }
}
async fn upload_automatic(api: &Api, local: Value, target: Target) -> Result<Value> {
    let (sha, remote) = api.read(&target).await?;
    let (plan, _) = prepare(local, target, "upload", sha, remote)?;
    // Contents API compares the current file SHA on PUT. Never retry a conflict
    // without reading the remote again, and never touch the manual backup path.
    api.upload(&plan).await?;
    Ok(json!({"uploaded":true,"path":plan.target.path}))
}
fn prepare(
    local: Value,
    target: Target,
    direction: &str,
    remote_sha: Option<String>,
    remote: Option<Value>,
) -> Result<(Plan, Value)> {
    let payload = if direction == "upload" {
        snapshot(&local)?
    } else {
        remote
            .clone()
            .ok_or("GitHub 尚无该备份文件，请先在有数据的设备上传。")?
    };
    let plan = Plan {
        id: Uuid::new_v4().to_string(),
        direction: direction.into(),
        target: target.clone(),
        fingerprint: digest(&local),
        remote_sha,
        payload,
        created: Instant::now(),
    };
    let result = json!({"id":plan.id,"direction":direction,"target":target,"local":summary(&local),"remote":remote.as_ref().map(|r|summary(&r["state"])),"exportedAt":remote.as_ref().map(|r|r["exportedAt"].clone())});
    Ok((plan, result))
}
fn check_local(plan: &Plan, local: &Value) -> Result<()> {
    if plan.created.elapsed() > Duration::from_secs(15 * 60) {
        return Err("同步预览已超过 15 分钟，请重新预览。".into());
    }
    if digest(local) != plan.fingerprint {
        return Err("本地档案在预览后已变更，请重新预览后操作。".into());
    }
    Ok(())
}
async fn restore(store: &Store, plan: &Plan, local: &Value) -> Result<Value> {
    check_local(plan, local)?;
    let mut next = plan.payload["state"].clone();
    for key in ["gamePaths", "logPaths"] {
        next["settings"][key] = local["settings"][key].clone();
    }
    let next = storage::validate_state(next)?;
    let name = format!(
        "state-{}-{}.json",
        chrono::Utc::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4()
    );
    storage::atomic_write(
        &store.directory().join("github-sync-backups").join(name),
        &serde_json::to_vec_pretty(local).unwrap(),
    )?;
    store.save(next.clone()).await?;
    Ok(
        json!({"state":next,"message":"已从 GitHub 恢复全部记录与设置，原档案保存在 github-sync-backups。"}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    fn target() -> Target {
        Target {
            repository: "tester/wish-backup".into(),
            ..Target::default()
        }
    }
    fn state() -> Value {
        storage::validate_state(
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap(),
        )
        .unwrap()
    }
    fn response(value: Value) -> (u16, Vec<u8>) {
        (200, serde_json::to_vec(&value).unwrap())
    }
    fn repo() -> (u16, Vec<u8>) {
        response(json!({"private":true}))
    }
    fn branch() -> (u16, Vec<u8>) {
        response(json!({"commit":{"sha":"a".repeat(40)}}))
    }
    fn metadata(sha: &str) -> (u16, Vec<u8>) {
        response(json!({"type":"file","size":123,"sha":sha,"encoding":"none","content":""}))
    }
    async fn server(replies: Vec<(u16, Vec<u8>)>) -> (Api, tokio::task::JoinHandle<Vec<String>>) {
        server_gated(replies, None).await
    }
    async fn server_gated(
        replies: Vec<(u16, Vec<u8>)>,
        mut gate: Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    ) -> (Api, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in replies {
                let (mut socket, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept())
                        .await
                        .unwrap()
                        .unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                        let size = headers
                            .lines()
                            .find_map(|s| s.strip_prefix("content-length: "))
                            .map(|s| s.parse::<usize>().unwrap())
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + size {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(bytes).unwrap());
                if let Some((started, release)) = gate.take() {
                    started.send(()).unwrap();
                    release.await.unwrap();
                }
                socket.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            }
            requests
        });
        let mut api = Api::new("synthetic-sync-token".into()).unwrap();
        api.base = url::Url::parse(&format!("http://{address}/")).unwrap();
        (api, task)
    }
    #[test]
    fn automatic_paths_always_differ_from_manual_paths() {
        for path in [
            "CastoriceWish/snapshot.json",
            "backup.json",
            "backup.auto.json",
        ] {
            let manual = Target {
                path: path.into(),
                ..target()
            }
            .validate()
            .unwrap();
            let automatic = manual.automatic();
            assert_ne!(automatic.path, manual.path);
            assert_eq!(
                automatic.path,
                format!("{}.auto.json", path.strip_suffix(".json").unwrap())
            );
            assert_eq!(automatic.repository, manual.repository);
            assert_eq!(automatic.branch, manual.branch);
        }
    }
    #[tokio::test]
    async fn automatic_upload_creates_then_updates_only_its_file_and_reports_conflicts() {
        let local = state();
        let remote = snapshot(&local).unwrap();
        let sha = "b".repeat(40);
        let (api, requests) = server(vec![
            repo(),
            branch(),
            (404, vec![]),
            response(json!({"content":{"sha":sha}})),
            repo(),
            branch(),
            metadata(&sha),
            response(remote.clone()),
            response(json!({"content":{"sha":"c".repeat(40)}})),
            repo(),
            branch(),
            metadata(&sha),
            response(remote),
            (409, vec![]),
        ])
        .await;
        let automatic = target().automatic();
        assert_eq!(
            upload_automatic(&api, local.clone(), automatic.clone())
                .await
                .unwrap()["path"],
            automatic.path
        );
        upload_automatic(&api, local.clone(), automatic.clone())
            .await
            .unwrap();
        assert!(upload_automatic(&api, local.clone(), automatic)
            .await
            .unwrap_err()
            .contains("冲突"));
        let requests = requests.await.unwrap();
        for request in &requests {
            let line = request.lines().next().unwrap();
            assert!(!line.contains("/contents/CastoriceWish/snapshot.json"));
            if line.contains("/contents/") {
                assert!(line.contains("/contents/CastoriceWish/snapshot.auto.json"));
            }
        }
        for (index, expected_sha) in [(3, None), (8, Some(&sha)), (13, Some(&sha))] {
            let body: Value =
                serde_json::from_str(requests[index].split("\r\n\r\n").nth(1).unwrap()).unwrap();
            assert_eq!(body["sha"].as_str(), expected_sha.map(String::as_str));
            let payload =
                parse_snapshot(&STANDARD.decode(body["content"].as_str().unwrap()).unwrap())
                    .unwrap();
            assert_eq!(payload["state"]["accounts"], local["accounts"]);
            assert_eq!(payload["state"]["bannerLibrary"], local["bannerLibrary"]);
        }
    }
    #[tokio::test]
    async fn automatic_upload_without_sync_token_skips_and_preserves_local_archive() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let local = state();
        store.save(local.clone()).await.unwrap();
        let service = Service::default();
        assert!(service.prepare_automatic(&store).await.unwrap().is_none());
        assert_eq!(store.load().await.unwrap().unwrap(), local);
        assert!(!dir.path().join(CONFIG).exists());
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn stalled_automatic_upload_releases_archive_and_configuration_locks() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let local = state();
        store.save(local.clone()).await.unwrap();
        let service = Service::default();
        service
            .configure(
                dir.path(),
                target(),
                Some("synthetic-sync-token".into()),
                false,
            )
            .await
            .unwrap();
        let mut upload = service.prepare_automatic(&store).await.unwrap().unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let (api, requests) = server_gated(
            vec![
                repo(),
                branch(),
                (404, vec![]),
                response(json!({"content":{"sha":"b".repeat(40)}})),
            ],
            Some((started_tx, release_rx)),
        )
        .await;
        upload.api = api;
        let running = tokio::spawn(upload.run());
        started_rx.await.unwrap();
        let mut changed = local.clone();
        changed["settings"]["appName"] = json!("后台上传期间保存");
        tokio::time::timeout(Duration::from_secs(1), async {
            store.save(changed.clone()).await.unwrap();
            assert_eq!(store.load().await.unwrap().unwrap(), changed);
            assert_eq!(
                service.status(dir.path()).await.unwrap()["tokenConfigured"],
                true
            );
        })
        .await
        .expect("上传不能阻塞本地保存、读取或同步状态");
        release_tx.send(()).unwrap();
        assert_eq!(running.await.unwrap().unwrap()["uploaded"], true);
        let requests = requests.await.unwrap();
        let body: Value =
            serde_json::from_str(requests[3].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        let uploaded =
            parse_snapshot(&STANDARD.decode(body["content"].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(
            uploaded["state"],
            snapshot(&local).unwrap()["state"],
            "上传使用已获取的快照，不回写新本地档案"
        );
        assert_eq!(store.load().await.unwrap().unwrap(), changed);
    }
    #[test]
    fn validates_destinations_and_only_exports_portable_known_fields() {
        let mut local = state();
        local["settings"]["gamePaths"]["genshin"] = json!("D:\\Private\\Game");
        local["settings"]["githubToken"] = json!("synthetic-secret");
        local["authkey"] = json!("synthetic-authkey");
        let snapshot = snapshot(&local).unwrap();
        assert_eq!(snapshot["state"]["settings"]["gamePaths"]["genshin"], "");
        assert!(!snapshot.to_string().contains("synthetic-secret"));
        assert!(!snapshot.to_string().contains("synthetic-authkey"));
        let valid = target().validate().unwrap();
        for bad in [
            "../snapshot.json",
            ".github/workflows/task.json",
            "/snapshot.json",
            "x\\y.json",
            "x//y.json",
            "test.txt",
        ] {
            assert!(Target {
                path: bad.into(),
                ..valid.clone()
            }
            .validate()
            .is_err());
        }
        for bad in ["a/../b", "https://github.com/a/b", "a/b/c", "a/"] {
            assert!(Target {
                repository: bad.into(),
                ..valid.clone()
            }
            .validate()
            .is_err());
        }
        for bad in [
            "../main",
            "main?token=bad",
            "foo.lock",
            "a//b",
            "a@{b",
            "a b",
        ] {
            assert!(Target {
                branch: bad.into(),
                ..valid.clone()
            }
            .validate()
            .is_err());
        }
        assert!(parse_snapshot(br#"{"version":2}"#).is_err());
        assert!(parse_snapshot(&vec![b' '; MAX_SNAPSHOT + 1]).is_err());
    }
    #[tokio::test]
    async fn pins_raw_download_to_commit_and_uploads_expected_sha_and_portable_snapshot() {
        let local = state();
        let sha = "b".repeat(40);
        let remote = snapshot(&local).unwrap();
        let (api, requests) = server(vec![
            repo(),
            branch(),
            metadata(&sha),
            response(remote.clone()),
            repo(),
            branch(),
            metadata(&sha),
            response(json!({"content":{"sha":"c".repeat(40)}})),
        ])
        .await;
        let (received_sha, received) = api.read(&target()).await.unwrap();
        assert_eq!(received, Some(remote));
        let (plan, preview) =
            prepare(local.clone(), target(), "upload", received_sha, received).unwrap();
        assert_eq!(preview["local"], preview["remote"]);
        api.check_remote(&plan).await.unwrap();
        api.upload(&plan).await.unwrap();
        let requests = requests.await.unwrap();
        assert!(requests[3].contains(&format!("?ref={}", "a".repeat(40))));
        assert!(requests[3].contains("application/vnd.github.raw+json"));
        let body: Value =
            serde_json::from_str(requests.last().unwrap().split("\r\n\r\n").nth(1).unwrap())
                .unwrap();
        assert_eq!(body["sha"], sha);
        assert_eq!(body["branch"], "main");
        let payload =
            parse_snapshot(&STANDARD.decode(body["content"].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(payload["state"]["accounts"], local["accounts"]);
        assert!(requests
            .iter()
            .all(|request| request.contains("Bearer synthetic-sync-token")));
    }
    #[tokio::test]
    async fn first_upload_and_missing_download_are_explicit_and_do_not_change_local_state() {
        let (api, requests) = server(vec![repo(), branch(), (404, vec![])]).await;
        let (sha, remote) = api.read(&target()).await.unwrap();
        assert!(sha.is_none() && remote.is_none());
        let local = state();
        assert!(prepare(
            local.clone(),
            target(),
            "download",
            sha.clone(),
            remote.clone()
        )
        .is_err());
        let (plan, preview) = prepare(local, target(), "upload", sha, remote).unwrap();
        assert!(plan.remote_sha.is_none());
        assert!(preview["remote"].is_null());
        assert_eq!(requests.await.unwrap().len(), 3);
    }
    #[tokio::test]
    async fn rejects_public_repository_redirects_permission_errors_and_unrelated_files() {
        let (api, requests) = server(vec![response(json!({"private":false}))]).await;
        assert!(api.read(&target()).await.unwrap_err().contains("私有"));
        assert_eq!(requests.await.unwrap().len(), 1);
        for code in [302, 401, 403, 429, 500] {
            let (api, requests) =
                server(vec![(code, b"synthetic-secret-server-body".to_vec())]).await;
            let error = api.read(&target()).await.unwrap_err();
            assert!(!error.contains("synthetic-secret"));
            requests.await.unwrap();
        }
        let (api, requests) = server(vec![
            repo(),
            branch(),
            metadata(&"b".repeat(40)),
            response(json!({"unrelated":true})),
        ])
        .await;
        assert!(api.read(&target()).await.is_err());
        requests.await.unwrap();
    }
    #[tokio::test]
    async fn remote_changes_and_put_conflicts_never_report_success() {
        let (plan, _) = prepare(
            state(),
            target(),
            "upload",
            Some("b".repeat(40)),
            Some(snapshot(&state()).unwrap()),
        )
        .unwrap();
        let (api, requests) = server(vec![repo(), branch(), metadata(&"c".repeat(40))]).await;
        assert!(api
            .check_remote(&plan)
            .await
            .unwrap_err()
            .contains("其他设备"));
        requests.await.unwrap();
        for code in [409, 422] {
            let (api, requests) = server(vec![(code, vec![])]).await;
            assert!(api.upload(&plan).await.unwrap_err().contains("冲突"));
            requests.await.unwrap();
        }
    }
    #[tokio::test]
    async fn restore_preserves_machine_paths_complete_evidence_and_durable_original_backup() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let mut local = state();
        local["bannerLibrary"]["network"] = serde_json::from_str(include_str!(
            "../../tests/fixtures/public-banner-history.json"
        ))
        .unwrap();
        let mut public_revision = local["bannerLibrary"]["network"][0].clone();
        public_revision["source"] = json!("manual");
        public_revision["enabled"] = json!(false);
        local["bannerLibrary"]["manual"]
            .as_array_mut()
            .unwrap()
            .push(public_revision);
        local["settings"]["appName"] = json!("本机名称");
        local["settings"]["gamePaths"]["genshin"] = json!("D:\\Games");
        store.save(local.clone()).await.unwrap();
        let local = store.load().await.unwrap().unwrap();
        let mut remote_state = local.clone();
        remote_state["settings"]["appName"] = json!("云端名称");
        let remote = snapshot(&remote_state).unwrap();
        let (plan, _) = prepare(
            local.clone(),
            target(),
            "download",
            Some("b".repeat(40)),
            Some(remote),
        )
        .unwrap();
        let result = restore(&store, &plan, &local).await.unwrap();
        assert_eq!(result["state"]["settings"]["appName"], "云端名称");
        assert_eq!(
            result["state"]["settings"]["gamePaths"],
            local["settings"]["gamePaths"]
        );
        for key in ["accounts", "bannerLibrary", "calibrationBackup"] {
            assert_eq!(result["state"][key], local[key]);
        }
        assert_eq!(store.load().await.unwrap().unwrap(), result["state"]);
        let backup = std::fs::read_dir(dir.path().join("github-sync-backups"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(storage::read_state(&backup).unwrap(), local);
        assert_eq!(
            storage::read_state(&dir.path().join("state.backup.json")).unwrap(),
            local
        );
        let changed = result["state"].clone();
        assert!(check_local(&plan, &changed).is_err());
    }
    #[tokio::test]
    async fn expired_preview_and_backup_failure_preserve_original() {
        let local = state();
        let (mut plan, _) = prepare(
            local.clone(),
            target(),
            "download",
            None,
            Some(snapshot(&local).unwrap()),
        )
        .unwrap();
        plan.created = Instant::now() - Duration::from_secs(901);
        assert!(check_local(&plan, &local).is_err());
        plan.created = Instant::now();
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        store.save(local.clone()).await.unwrap();
        std::fs::write(dir.path().join("github-sync-backups"), b"blocked").unwrap();
        assert!(restore(&store, &plan, &local).await.is_err());
        assert_eq!(store.load().await.unwrap().unwrap(), local);
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn credentials_are_separate_configuration_is_local_and_plans_are_single_use() {
        let dir = tempfile::tempdir().unwrap();
        let service = Service::default();
        assert_eq!(
            service.status(dir.path()).await.unwrap()["tokenConfigured"],
            false
        );
        github_token::save(dir.path(), Some("synthetic-banner-token".into())).unwrap();
        service
            .configure(
                dir.path(),
                target(),
                Some("synthetic-sync-token".into()),
                false,
            )
            .await
            .unwrap();
        assert_eq!(
            github_token::load_sync(dir.path()).unwrap().as_deref(),
            Some("synthetic-sync-token")
        );
        assert!(!std::fs::read_to_string(dir.path().join(CONFIG))
            .unwrap()
            .contains("token"));
        let store = Store::new(dir.path().to_path_buf());
        assert!(service.apply(&store, "missing-plan").await.is_err());
        let local = state();
        store.save(local.clone()).await.unwrap();
        let (mut plan, _) = prepare(local, target(), "upload", None, None).unwrap();
        plan.fingerprint = "stale".into();
        let id = plan.id.clone();
        *service.pending.lock().await = Some(plan);
        assert!(service
            .apply(&store, &id)
            .await
            .unwrap_err()
            .contains("本地档案"));
        assert!(service
            .apply(&store, &id)
            .await
            .unwrap_err()
            .contains("失效"));
        std::fs::write(dir.path().join(CONFIG), b"broken").unwrap();
        assert!(service.status(dir.path()).await.unwrap()["warning"].is_string());
        service
            .configure(dir.path(), target(), None, false)
            .await
            .unwrap();
        service
            .configure(dir.path(), target(), None, true)
            .await
            .unwrap();
        assert!(github_token::load_sync(dir.path()).unwrap().is_none());
        assert_eq!(
            github_token::load(dir.path()).unwrap().as_deref(),
            Some("synthetic-banner-token")
        );
    }
}
