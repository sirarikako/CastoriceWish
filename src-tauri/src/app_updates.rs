use reqwest::{redirect::Policy, Client, StatusCode};
use serde_json::Value;
use std::time::Duration;

use crate::update_trust::{Authorization, Payload, RELEASE_SIGNATURE_VERIFICATION_ENABLED};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedAppUpdate {
    signature_verified: bool,
    key_id: String,
    target_version: String,
    target_sha256: String,
    target_size: u64,
}

// This check lives in the trusted native host. Never accept the running EXE's identity from IPC.
fn match_current_app(
    payload: &Payload,
    exe: &std::path::Path,
    version: &str,
) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    if payload.current_version != version {
        return Err("更新授权与当前程序版本不匹配".into());
    }
    let mut file = std::fs::File::open(exe).map_err(|_| "无法读取当前程序以验证更新授权")?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let size = file.read(&mut buffer).map_err(|_| "无法校验当前程序摘要")?;
        if size == 0 {
            break;
        }
        hash.update(&buffer[..size]);
    }
    if hex::encode(hash.finalize()) != payload.current_sha256 {
        return Err("更新授权与当前程序摘要不匹配".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn verify_app_update_authorization(
    authorization: Authorization,
) -> Result<VerifiedAppUpdate, String> {
    tauri::async_runtime::spawn_blocking(move || {
        authorization.verify_production()?;
        let exe = std::env::current_exe().map_err(|_| "无法定位当前程序")?;
        match_current_app(&authorization.payload, &exe, env!("CARGO_PKG_VERSION"))?;
        Ok(VerifiedAppUpdate {
            signature_verified: RELEASE_SIGNATURE_VERIFICATION_ENABLED,
            key_id: authorization.key_id,
            target_version: authorization.payload.target_version,
            target_sha256: authorization.payload.target_sha256,
            target_size: authorization.payload.target_size,
        })
    })
    .await
    .map_err(|_| "主程序更新授权验证失败".to_string())?
}

const LATEST: &str =
    "https://api.github.com/repos/sirarikako/CastoriceWish.Releases/releases/latest";
const PAGES: &str = "https://sirarikako.github.io/CastoriceWish.Releases/update.json";
const REPOSITORY: &str = "sirarikako/CastoriceWish.Releases";
const LIMIT: usize = 256 * 1024;

// Endpoint injection is private and used only by loopback unit tests. IPC accepts no URL or token.
async fn fetch_from(endpoint: &str, timeout: Duration, api: bool) -> Result<Option<Value>, String> {
    let client = Client::builder()
        .user_agent(concat!("CastoriceWish/", env!("CARGO_PKG_VERSION")))
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .build()
        .map_err(|_| "无法初始化更新检查。".to_string())?;
    let request = async {
        let request = client.get(endpoint);
        let request = if api {
            request
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
        } else {
            request.header("Accept", "application/json")
        };
        let mut response = request.send().await.map_err(network_error)?;
        match response.status() {
            StatusCode::NOT_FOUND => return Ok(None),
            StatusCode::OK => (),
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
                return Err("GitHub 暂时限制请求，请稍后重试或从Github下载。".into())
            }
            _ => return Err("发行服务暂不可用，请稍后重试。".into()),
        }
        if response
            .content_length()
            .is_some_and(|size| size > LIMIT as u64)
        {
            return Err("发行信息响应过大。".into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            if body.len() + chunk.len() > LIMIT {
                return Err("发行信息响应过大。".into());
            }
            body.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&body).map_err(|_| "发行信息响应异常。")?;
        if !value.is_object() {
            return Err("发行信息响应异常。".into());
        }
        Ok(Some(value))
    };
    tokio::time::timeout(timeout, request)
        .await
        .map_err(|_| "检查更新超时，请重试。".to_string())?
}

fn valid_tag(tag: &str) -> bool {
    let parts: Vec<_> = tag.strip_prefix('v').unwrap_or(tag).split('.').collect();
    tag.len() <= 80
        && parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|byte| byte.is_ascii_digit())
        })
}

// Validate before choosing a source, so a malformed API response also tries Pages.
fn validate_api_release(value: &Value) -> Result<(), String> {
    let draft = value["draft"].as_bool().ok_or("发行状态响应异常。")?;
    let prerelease = value["prerelease"].as_bool().ok_or("发行状态响应异常。")?;
    if draft || prerelease {
        return Ok(());
    }
    let tag = value["tag_name"].as_str().ok_or("发行版本号缺失。")?;
    if !valid_tag(tag) {
        return Err("发行版本号格式异常。".into());
    }
    if value["html_url"] != format!("https://github.com/{REPOSITORY}/releases/tag/{tag}") {
        return Err("发行链接未通过官方来源校验。".into());
    }
    if value["published_at"]
        .as_str()
        .and_then(|date| chrono::DateTime::parse_from_rfc3339(date).ok())
        .is_none()
    {
        return Err("发行时间响应异常。".into());
    }
    if value.get("body").is_none()
        || (!value["body"].is_null()
            && !value["body"]
                .as_str()
                .is_some_and(|body| body.encode_utf16().count() <= 100000))
    {
        return Err("更新说明响应异常。".into());
    }
    Ok(())
}

fn pages_release(value: Value) -> Result<Value, String> {
    let version = value["version"].as_str().ok_or("发行版本号缺失。")?;
    if !valid_tag(version) || version.starts_with('v') {
        return Err("发行版本号格式异常。".into());
    }
    let tag = format!("v{version}");
    if value["schemaVersion"] != 1
        || value["product"] != "CastoriceWish"
        || value["repository"] != REPOSITORY
        || value["platform"] != "windows-x64-portable"
        || value["tag"] != tag
    {
        return Err("备用发行信息的产品、仓库、平台或版本不匹配。".into());
    }
    // Pages has no publication date or release notes. Do not invent either field.
    // This marker is created only by the native Pages adapter, never taken from API JSON.
    Ok(serde_json::json!({
        "tag_name": tag,
        "html_url": format!("https://github.com/{REPOSITORY}/releases/tag/{tag}"),
        "draft": false, "prerelease": false,
        "published_at": null, "body": null, "metadata_source": "github-pages"
    }))
}

async fn fetch_releases_from(
    api: &str,
    pages: &str,
    timeout: Duration,
) -> Result<Option<Value>, String> {
    let primary = fetch_from(api, timeout, true).await.and_then(|release| {
        if let Some(value) = &release {
            validate_api_release(value)?;
        }
        Ok(release)
    });
    if let Ok(Some(release)) = primary {
        return Ok(Some(release));
    }
    let secondary = fetch_from(pages, timeout, false)
        .await
        .and_then(|release| release.map(pages_release).transpose());
    match secondary {
        Ok(Some(release)) => Ok(Some(release)),
        Ok(None) if primary.is_ok() => Ok(None),
        result => Err(format!(
            "所有版本检查来源均未成功，请稍后重试。GitHub API：{} GitHub Pages：{}",
            primary.err().unwrap_or_else(|| "暂无已发布版本。".into()),
            result.err().unwrap_or_else(|| "未找到发行信息。".into())
        )),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "检查更新超时，请重试。"
    } else {
        "无法连接发行服务，请检查网络后重试。"
    }
    .into()
}

#[tauri::command]
pub async fn fetch_app_release() -> Result<Option<Value>, String> {
    #[cfg(feature = "integration-test")]
    if let Ok(base) = std::env::var("CW_P4_TEST_SERVER") {
        let url = reqwest::Url::parse(&base).map_err(|_| "隔离服务地址无效。")?;
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("隔离测试仅允许 loopback。".into());
        }
        return fetch_releases_from(
            &format!("{}/latest", base.trim_end_matches('/')),
            &format!("{}/update.json", base.trim_end_matches('/')),
            Duration::from_secs(10),
        )
        .await;
    }
    fetch_releases_from(LATEST, PAGES, Duration::from_secs(10)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[test]
    fn update_authorization_must_match_native_exe_and_version() {
        use sha2::{Digest, Sha256};
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"synthetic executable bytes").unwrap();
        let mut payload = Payload {
            product: "CastoriceWish".into(),
            platform: "windows-x86_64".into(),
            channel: "production".into(),
            current_version: "0.3.3".into(),
            target_version: "0.3.4".into(),
            current_sha256: hex::encode(Sha256::digest(b"synthetic executable bytes")),
            target_sha256: "1".repeat(64),
            target_size: 1024,
        };
        match_current_app(&payload, file.path(), "0.3.3").unwrap();
        assert!(match_current_app(&payload, file.path(), "0.3.2")
            .unwrap_err()
            .contains("版本"));
        payload.current_sha256 = "0".repeat(64);
        assert!(match_current_app(&payload, file.path(), "0.3.3")
            .unwrap_err()
            .contains("摘要"));
    }

    #[tokio::test]
    async fn native_update_gate_accepts_unsigned_metadata_without_claiming_verified_signature() {
        use sha2::{Digest, Sha256};
        let mut target = semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        target.patch += 1;
        let auth = serde_json::from_value(serde_json::json!({
            "payload": {
                "product": "CastoriceWish", "platform": "windows-x86_64", "channel": "production",
                "currentVersion": env!("CARGO_PKG_VERSION"), "targetVersion": target.to_string(),
                "currentSha256": hex::encode(Sha256::digest(std::fs::read(std::env::current_exe().unwrap()).unwrap())),
                "targetSha256": "1".repeat(64), "targetSize": 1024
            }
        })).unwrap();
        let result = verify_app_update_authorization(auth).await.unwrap();
        assert!(!result.signature_verified);
        assert_eq!(result.target_version, target.to_string());
    }

    async fn server(
        response: String,
        delay: Duration,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/latest", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 8192];
            let length = stream.read(&mut request).await.unwrap();
            tokio::time::sleep(delay).await;
            let _ = stream.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&request[..length]).into_owned()
        });
        (url, task)
    }
    fn response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn api_release() -> Value {
        serde_json::json!({
            "tag_name": "v0.3.9",
            "html_url": format!("https://github.com/{REPOSITORY}/releases/tag/v0.3.9"),
            "draft": false, "prerelease": false,
            "published_at": "2026-10-25T00:00:00Z", "body": "更新说明"
        })
    }

    fn pages_metadata() -> Value {
        serde_json::json!({
            "schemaVersion": 1, "product": "CastoriceWish", "repository": REPOSITORY,
            "platform": "windows-x64-portable", "version": "0.3.9", "tag": "v0.3.9",
            "signed": false, "assets": [{"name": "CastoriceWish-Portable.exe",
                "size": 2048, "sha256": "1".repeat(64)}]
        })
    }

    #[tokio::test]
    async fn valid_api_release_skips_pages() {
        let release = api_release();
        let (api, task) = server(response("200 OK", &release.to_string()), Duration::ZERO).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pages = format!("http://{}/update.json", listener.local_addr().unwrap());
        assert_eq!(
            fetch_releases_from(&api, &pages, Duration::from_secs(1))
                .await
                .unwrap(),
            Some(release)
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(20), listener.accept())
                .await
                .is_err()
        );
        task.await.unwrap();
    }

    #[tokio::test]
    async fn api_failures_and_invalid_releases_fall_back_to_pages_anonymously() {
        let bad_link = {
            let mut release = api_release();
            release["html_url"] = "https://example.invalid/".into();
            release.to_string()
        };
        for (status, body) in [
            ("403 Forbidden", "{}"),
            ("429 Too Many Requests", "{}"),
            ("500 Internal Server Error", "{}"),
            ("404 Not Found", "not found"),
            ("200 OK", "<html>bad</html>"),
            ("200 OK", "null"),
            ("200 OK", "{}"),
            ("200 OK", bad_link.as_str()),
        ] {
            let (api, api_task) = server(response(status, body), Duration::ZERO).await;
            let (pages, pages_task) = server(
                response("200 OK", &pages_metadata().to_string()),
                Duration::ZERO,
            )
            .await;
            let release = fetch_releases_from(
                &api,
                &pages.replace("/latest", "/update.json"),
                Duration::from_secs(1),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(release["tag_name"], "v0.3.9");
            assert_eq!(release["html_url"], api_release()["html_url"]);
            assert_eq!(release["metadata_source"], "github-pages");
            assert!(release["published_at"].is_null());
            assert!(release["body"].is_null());
            let request = pages_task.await.unwrap().to_lowercase();
            assert!(request.contains("get /update.json "));
            assert!(request.contains("accept: application/json"));
            assert!(request.contains("user-agent: castoricewish/"));
            assert!(!request.contains("authorization"));
            assert!(!request.contains("x-github-api-version"));
            api_task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn api_timeout_or_connection_failure_still_allows_pages_to_finish() {
        let (slow, slow_task) = server(
            response("200 OK", &api_release().to_string()),
            Duration::from_millis(200),
        )
        .await;
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let disconnected = format!("http://{}/latest", closed.local_addr().unwrap());
        drop(closed);
        for api in [slow, disconnected] {
            let (pages, task) = server(
                response("200 OK", &pages_metadata().to_string()),
                Duration::ZERO,
            )
            .await;
            assert!(fetch_releases_from(&api, &pages, Duration::from_millis(80))
                .await
                .unwrap()
                .is_some());
            task.await.unwrap();
        }
        slow_task.abort();
    }

    #[tokio::test]
    async fn source_errors_are_reported_only_after_pages_also_fails() {
        let (api, api_task) = server(response("403 Forbidden", "{}"), Duration::ZERO).await;
        let (pages, pages_task) = server(
            response("500 Internal Server Error", "{}"),
            Duration::from_millis(100),
        )
        .await;
        let check =
            tokio::spawn(
                async move { fetch_releases_from(&api, &pages, Duration::from_secs(1)).await },
            );
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!check.is_finished());
        let error = check.await.unwrap().unwrap_err();
        for expected in [
            "所有版本检查来源",
            "GitHub API",
            "限制",
            "GitHub Pages",
            "暂不可用",
        ] {
            assert!(error.contains(expected), "{error}");
        }
        api_task.await.unwrap();
        pages_task.await.unwrap();
    }

    #[tokio::test]
    async fn only_two_not_found_responses_mean_unpublished() {
        for (status, body, unpublished) in [
            ("404 Not Found", "not found", true),
            ("403 Forbidden", "{}", false),
            ("200 OK", "{}", false),
        ] {
            let (api, api_task) = server(response(status, body), Duration::ZERO).await;
            let (pages, pages_task) =
                server(response("404 Not Found", "not found"), Duration::ZERO).await;
            let result = fetch_releases_from(&api, &pages, Duration::from_secs(1)).await;
            if unpublished {
                assert!(result.unwrap().is_none());
            } else {
                assert!(result.unwrap_err().contains("GitHub Pages"));
            }
            api_task.await.unwrap();
            pages_task.await.unwrap();
        }
        let (api, api_task) = server(response("403 Forbidden", "{}"), Duration::ZERO).await;
        let (pages, pages_task) = server(response("200 OK", "{}"), Duration::ZERO).await;
        assert!(fetch_releases_from(&api, &pages, Duration::from_secs(1))
            .await
            .unwrap_err()
            .contains("GitHub Pages"));
        api_task.await.unwrap();
        pages_task.await.unwrap();
    }

    #[test]
    fn pages_requires_official_product_repository_platform_and_matching_stable_version() {
        for (field, invalid) in [
            ("schemaVersion", serde_json::json!(2)),
            ("product", serde_json::json!("Other")),
            ("repository", serde_json::json!("other/repo")),
            ("platform", serde_json::json!("linux")),
            ("tag", serde_json::json!("v0.3.8")),
            ("version", serde_json::json!("v0.3.9")),
            ("version", serde_json::json!("0.3.9-beta")),
            ("version", serde_json::json!("0.03.9")),
        ] {
            let mut metadata = pages_metadata();
            metadata[field] = invalid;
            assert!(pages_release(metadata).is_err(), "{field}");
        }
        for field in [
            "draft",
            "prerelease",
            "tag_name",
            "html_url",
            "published_at",
            "body",
        ] {
            let mut release = api_release();
            release.as_object_mut().unwrap().remove(field);
            assert!(validate_api_release(&release).is_err(), "{field}");
        }
        let mut spoofed_api = api_release();
        spoofed_api["published_at"] = Value::Null;
        spoofed_api["metadata_source"] = "github-pages".into();
        assert!(validate_api_release(&spoofed_api).is_err());
    }

    #[tokio::test]
    async fn published_json_and_anonymous_headers() {
        let (url, task) = server(
            response("200 OK", r#"{"draft":false,"prerelease":false}"#),
            Duration::ZERO,
        )
        .await;
        assert_eq!(
            fetch_from(&url, Duration::from_secs(1), true)
                .await
                .unwrap()
                .unwrap()["draft"],
            false
        );
        let request = task.await.unwrap().to_lowercase();
        assert!(request.contains("get /latest"));
        assert!(request.contains("user-agent: castoricewish/"));
        assert!(request.contains("accept: application/vnd.github+json"));
        assert!(!request.contains("authorization"));
    }
    #[tokio::test]
    async fn not_found_is_distinct_from_failures_and_invalid_json() {
        for (status, body, expected) in [
            ("404 Not Found", "not found", "none"),
            ("403 Forbidden", "{}", "限制"),
            ("429 Too Many Requests", "{}", "限制"),
            ("500 Internal Server Error", "{}", "暂不可用"),
            ("200 OK", "<html>bad</html>", "响应异常"),
            ("200 OK", "null", "响应异常"),
            ("200 OK", "[]", "响应异常"),
        ] {
            let (url, task) = server(response(status, body), Duration::ZERO).await;
            let result = fetch_from(&url, Duration::from_secs(1), true).await;
            if expected == "none" {
                assert!(result.unwrap().is_none());
            } else {
                assert!(result.unwrap_err().contains(expected));
            }
            task.await.unwrap();
        }
    }
    #[tokio::test]
    async fn bounded_body_no_redirect_network_failure_and_timeout() {
        let huge = "a".repeat(LIMIT + 1);
        let (url, task) = server(response("200 OK", &huge), Duration::ZERO).await;
        assert!(fetch_from(&url, Duration::from_secs(5), true)
            .await
            .unwrap_err()
            .contains("过大"));
        task.await.unwrap();
        let (url, task) = server(
            "HTTP/1.1 302 Found\r\nLocation: https://example.invalid/\r\nContent-Length: 0\r\n\r\n"
                .into(),
            Duration::ZERO,
        )
        .await;
        assert!(fetch_from(&url, Duration::from_secs(1), true)
            .await
            .unwrap_err()
            .contains("暂不可用"));
        task.await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        drop(listener);
        assert!(fetch_from(&url, Duration::from_secs(5), true)
            .await
            .unwrap_err()
            .contains("无法连接"));
        let (url, task) = server(response("200 OK", "{}"), Duration::from_millis(150)).await;
        assert!(fetch_from(&url, Duration::from_millis(30), true)
            .await
            .unwrap_err()
            .contains("超时"));
        task.abort();
    }
}
