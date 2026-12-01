//! public/v1 manifest first, then changed game bytes. No upstream private paths.
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;
use url::Url;

pub fn manifest_url(raw: &str) -> Result<String, String> {
    let mut url = Url::parse(raw.trim()).map_err(|_| "卡池数据地址无效。")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if raw.len() > 2000
        || !(url.scheme() == "https" || url.scheme() == "http" && local)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || raw.to_lowercase().contains("authkey")
    {
        return Err("请填写不含授权信息、查询参数的 HTTPS 卡池地址（本机镜像可用 HTTP）。".into());
    }
    if url.host_str() == Some("github.com") {
        let parts: Vec<_> = url.path().split('/').collect();
        if parts.len() > 4 && parts[3] == "blob" {
            let path = format!("/{}/{}/{}", parts[1], parts[2], parts[4..].join("/"));
            url.set_host(Some("raw.githubusercontent.com"))
                .map_err(|_| "卡池数据地址无效。")?;
            url.set_path(&path);
        }
    }
    if !url.path().ends_with("/manifest.json") {
        url.set_path(&format!(
            "{}/manifest.json",
            url.path().trim_end_matches('/')
        ));
    }
    Ok(url.to_string())
}
pub fn settings_manifest_url(raw: &str) -> Result<String, String> {
    let url = manifest_url(raw)?;
    Ok(if matches!(url.as_str(), "https://raw.githubusercontent.com/sirarikako/CastoriceWishBannerData/main/public/v1/manifest.json" | "https://raw.githubusercontent.com/sirarikako/PolyciaBannerData/main/public/v1/manifest.json") {
        "https://raw.githubusercontent.com/sirarikako/PolyxiaBannerData/main/public/v1/manifest.json".into()
    } else { url })
}
pub(crate) fn github_api_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || url.host_str() != Some("raw.githubusercontent.com")
        || url.port().is_some()
    {
        return None;
    }
    let parts: Vec<_> = url.path_segments()?.collect();
    if parts.len() < 4 || parts[..3].iter().any(|s| s.is_empty()) {
        return None;
    }
    let mut api = Url::parse("https://api.github.com/").ok()?;
    {
        let mut path = api.path_segments_mut().ok()?;
        path.clear()
            .extend(["repos", parts[0], parts[1], "contents"]);
        path.extend(parts[3..].iter().copied());
    }
    api.query_pairs_mut().append_pair("ref", parts[2]);
    Some(api)
}
fn request(
    client: &Client,
    url: &str,
    token: Option<&str>,
) -> Result<reqwest::RequestBuilder, String> {
    let target = token.and_then(|_| github_api_url(url));
    let mut request = client
        .get(target.as_ref().map_or(url, |u| u.as_str()))
        .header(
            "Accept",
            if target.is_some() {
                "application/vnd.github.raw+json"
            } else {
                "application/json"
            },
        )
        .header("Cache-Control", "no-cache")
        .header("User-Agent", "CastoriceWish");
    if let (Some(_), Some(token)) = (target, token) {
        let mut header = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| "GitHub Token 格式无效。")?;
        header.set_sensitive(true);
        request = request
            .header(reqwest::header::AUTHORIZATION, header)
            .header("X-GitHub-Api-Version", "2022-11-28");
    }
    Ok(request)
}
// GitHub redirects renamed/transferred repositories from /repos/... to the
// numeric /repositories/... endpoint. Keep the file and ref unchanged and
// never forward the authenticated request to another origin.
fn contents_path(url: &Url) -> Option<&str> {
    let (repository, path) = url.path().split_once("/contents/")?;
    let parts: Vec<_> = repository.split('/').collect();
    let valid_repository = match parts.as_slice() {
        ["", "repos", owner, name] => !owner.is_empty() && !name.is_empty(),
        ["", "repositories", id] => !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()),
        _ => false,
    };
    (valid_repository && !path.is_empty()).then_some(path)
}
fn allowed_redirect(from: &Url, to: &Url) -> bool {
    from.origin() == to.origin()
        && to.username().is_empty()
        && to.password().is_none()
        && to.fragment().is_none()
        && to.as_str().len() <= 2000
        && (from.host_str() != Some("api.github.com")
            || contents_path(from).is_some_and(|path| contents_path(to) == Some(path))
                && from.query() == to.query())
}
fn banner_client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 5 {
                attempt.error("卡池地址重定向次数过多。")
            } else if attempt
                .previous()
                .last()
                .is_some_and(|from| allowed_redirect(from, attempt.url()))
            {
                attempt.follow()
            } else {
                attempt.error("卡池地址重定向目标不受支持。")
            }
        }))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "无法初始化网络服务。".into())
}
async fn get(
    client: &Client,
    url: &str,
    maximum: usize,
    token: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut response = request(client, url, token)?.send().await.map_err(|error| {
        if error.is_redirect() {
            "卡池地址重定向不受支持或次数过多，请检查数据地址；原有数据已保留。"
        } else {
            "卡池下载超时或网络不可用，原有数据已保留。"
        }
    })?;
    if !response.status().is_success() {
        if response.status().as_u16() == 401 {
            return Err("GitHub Token 无效或已过期，请在设置中重新填写。".into());
        }
        if response.status().as_u16() == 429
            || response.status().as_u16() == 403
                && response
                    .headers()
                    .get("x-ratelimit-remaining")
                    .is_some_and(|h| h == "0")
        {
            return Err("GitHub 请求已限流，请等待额度恢复后重试；可配置 Token 提高额度。".into());
        }
        if token.is_some()
            && github_api_url(url).is_some()
            && matches!(response.status().as_u16(), 403 | 404)
        {
            return Err("GitHub 仓库或文件不可访问，请检查地址及 Token 的目标仓库 Contents 只读权限（HTTP 403/404）。".into());
        }
        return Err(format!(
            "卡池下载失败（HTTP {}），原有数据已保留。",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|n| n > maximum as u64)
    {
        return Err("卡池数据文件过大。".into());
    }
    let mut bytes = vec![];
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "卡池下载中断，原有数据已保留。")?
    {
        if bytes.len() + chunk.len() > maximum {
            return Err("卡池数据文件过大。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
fn schema_version(value: &Value) -> Result<(), String> {
    if value["schemaVersion"].as_u64() != Some(1) {
        return Err(
            "卡池数据 schemaVersion 不受支持；当前仅支持 1，已忽略数据并保留本地卡池。".into(),
        );
    }
    Ok(())
}
fn valid_time(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 25 && s.ends_with("+08:00") && DateTime::parse_from_rfc3339(s).is_ok()
    })
}
fn valid_hash(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
pub(crate) fn validate_manifest(value: &Value) -> Result<(), String> {
    schema_version(value)?;
    let fail = || "卡池 manifest.json 不符合 v1 Schema，原有数据已保留。".to_string();
    let object = value.as_object().ok_or_else(fail)?;
    let games = value["games"].as_object().ok_or_else(fail)?;
    if object.len() != 3 || !valid_time(&value["generatedAt"]) || games.is_empty() {
        return Err(fail());
    }
    for (game, meta) in games {
        if !matches!(game.as_str(), "genshin" | "starrail")
            || meta.as_object().is_none_or(|m| m.len() != 3)
            || meta["path"] != format!("{game}.json")
            || !valid_hash(&meta["sha256"])
            || meta["bannerCount"].as_u64().is_none_or(|n| n > 10000)
        {
            return Err(fail());
        }
    }
    Ok(())
}
async fn download(
    client: &Client,
    manifest_url: &str,
    cached: &Value,
    token: Option<&str>,
) -> Result<Value, String> {
    let manifest: Value =
        serde_json::from_slice(&get(client, manifest_url, 128 * 1024, token).await?)
            .map_err(|_| "卡池 manifest.json 不是有效 JSON。")?;
    validate_manifest(&manifest)?;
    let base = Url::parse(manifest_url).map_err(|_| "卡池数据地址无效。")?;
    let mut updates = vec![];
    let mut errors = vec![];
    for game in ["genshin", "starrail"] {
        let Some(meta) = manifest["games"].get(game) else {
            continue;
        };
        if valid_hash(&cached[game]) && cached[game] == meta["sha256"] {
            continue;
        }
        let attempt = async {
            let url = base
                .join(meta["path"].as_str().unwrap())
                .map_err(|_| "卡池文件路径无效。")?;
            let bytes = get(client, url.as_str(), 16 * 1024 * 1024, token).await?;
            if format!("{:x}", Sha256::digest(&bytes)) != meta["sha256"].as_str().unwrap() {
                return Err("卡池 SHA-256 校验失败，原有数据已保留。".to_string());
            }
            let data: Value =
                serde_json::from_slice(&bytes).map_err(|_| "卡池数据不是有效 UTF-8 JSON。")?;
            schema_version(&data)?;
            if data["game"] != game
                || data["banners"].as_array().is_none_or(|rows| {
                    rows.is_empty() || Some(rows.len() as u64) != meta["bannerCount"].as_u64()
                })
            {
                return Err("卡池游戏或 bannerCount 不匹配，或数据为空。".into());
            }
            Ok(json!({"game":game,"sha256":meta["sha256"],"data":data}))
        }
        .await;
        match attempt {
            Ok(update) => updates.push(update),
            Err(error) => errors.push(format!(
                "{}：{error}",
                if game == "genshin" {
                    "原神"
                } else {
                    "星铁"
                }
            )),
        }
    }
    Ok(
        json!({"manifest":manifest,"updates":updates,"errors":errors,"checkedAt":Utc::now().to_rfc3339_opts(SecondsFormat::Millis,true)}),
    )
}
pub async fn fetch_banner_updates(
    source: &str,
    cached: &Value,
    token: Option<&str>,
) -> Result<Value, String> {
    let source = manifest_url(source)?;
    let client = banner_client()?;
    tokio::time::timeout(
        Duration::from_secs(90),
        download(&client, &source, cached, token),
    )
    .await
    .map_err(|_| "卡池检查超时，原有数据已保留。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    async fn server(manifest: Value, game: String) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let paths = Arc::new(Mutex::new(vec![]));
        let capture = paths.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut bytes = [0; 4096];
                let n = socket.read(&mut bytes).await.unwrap();
                let request = String::from_utf8_lossy(&bytes[..n]);
                let path = request.split_whitespace().nth(1).unwrap().to_string();
                capture.lock().unwrap().push(path.clone());
                let body = if path.ends_with("manifest.json") {
                    manifest.to_string()
                } else {
                    game.clone()
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        (format!("http://{addr}/public/v1/manifest.json"), paths)
    }
    fn manifest(bytes: &str) -> Value {
        json!({"schemaVersion":1,"generatedAt":"2026-10-15T20:00:00+08:00","games":{"genshin":{"path":"genshin.json","sha256":format!("{:x}",Sha256::digest(bytes.as_bytes())),"bannerCount":1}}})
    }
    #[test]
    fn repository_redirects_keep_origin_contents_and_ref() {
        let from = Url::parse(
            "https://api.github.com/repos/old/repo/contents/public/v1/manifest.json?ref=main",
        )
        .unwrap();
        let canonical = "https://api.github.com/repositories/1420808394/contents/public/v1/manifest.json?ref=main";
        assert!(allowed_redirect(&from, &Url::parse(canonical).unwrap()));
        assert!(allowed_redirect(
            &from,
            &Url::parse(
                "https://api.github.com/repos/new/repo/contents/public/v1/manifest.json?ref=main"
            )
            .unwrap()
        ));
        for target in [
            canonical.replace("api.github.com", "mirror.example"),
            canonical.replace("api.github.com", "api.github.com.evil.example"),
            canonical.replace("https:", "http:"),
            canonical.replace("api.github.com", "api.github.com:444"),
            canonical.replace("api.github.com", "user:pass@api.github.com"),
            canonical.replace("/contents/", "/issues/"),
            canonical.replace("manifest.json", "secrets.json"),
            canonical.replace("ref=main", "ref=other"),
            canonical.replace("1420808394", "not-an-id"),
            format!("{canonical}#fragment"),
        ] {
            assert!(
                !allowed_redirect(&from, &Url::parse(&target).unwrap()),
                "{target}"
            );
        }
    }
    #[tokio::test]
    async fn follows_manifest_and_game_redirects_and_keeps_hash_cache() {
        let game = json!({"schemaVersion":1,"game":"genshin","banners":[{"name":"重定向卡池"}]})
            .to_string();
        let m = manifest(&game);
        let hash = m["games"]["genshin"]["sha256"].clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let paths = Arc::new(Mutex::new(vec![]));
        let capture = paths.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut bytes = [0; 4096];
                let n = socket.read(&mut bytes).await.unwrap();
                let request = String::from_utf8_lossy(&bytes[..n]);
                assert!(!request.to_lowercase().contains("authorization:"));
                let path = request.split_whitespace().nth(1).unwrap().to_string();
                capture.lock().unwrap().push(path.clone());
                let response = if !path.starts_with("/canonical/") {
                    format!("HTTP/1.1 301 Moved Permanently\r\nLocation: /canonical{path}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                } else {
                    let body = if path.ends_with("manifest.json") {
                        m.to_string()
                    } else {
                        game.clone()
                    };
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let url = format!("http://{addr}/public/v1/manifest.json");
        let first = fetch_banner_updates(&url, &json!({}), Some("synthetic-token"))
            .await
            .unwrap();
        assert_eq!(first["updates"].as_array().unwrap().len(), 1);
        assert_eq!(first["errors"], json!([]));
        let second = fetch_banner_updates(&url, &json!({"genshin":hash}), None)
            .await
            .unwrap();
        assert_eq!(second["updates"], json!([]));
        assert_eq!(
            *paths.lock().unwrap(),
            vec![
                "/public/v1/manifest.json",
                "/canonical/public/v1/manifest.json",
                "/public/v1/genshin.json",
                "/canonical/public/v1/genshin.json",
                "/public/v1/manifest.json",
                "/canonical/public/v1/manifest.json"
            ]
        );
    }
    #[tokio::test]
    async fn rejects_cross_origin_and_looping_redirects() {
        for cross_origin in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let count = Arc::new(Mutex::new(0));
            let capture = count.clone();
            tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let mut bytes = [0; 4096];
                    if socket.read(&mut bytes).await.unwrap() == 0 {
                        continue;
                    }
                    *capture.lock().unwrap() += 1;
                    let target = if cross_origin {
                        format!("http://localhost:{}/public/v1/manifest.json", addr.port())
                    } else {
                        "/public/v1/manifest.json".into()
                    };
                    let response = format!("HTTP/1.1 301 Moved Permanently\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    socket.write_all(response.as_bytes()).await.unwrap();
                }
            });
            let error = fetch_banner_updates(
                &format!("http://{addr}/public/v1/manifest.json"),
                &json!({}),
                None,
            )
            .await
            .unwrap_err();
            assert!(error.contains("重定向") && error.contains("保留"));
            assert_eq!(*count.lock().unwrap(), if cross_origin { 1 } else { 6 });
        }
    }
    #[tokio::test]
    async fn manifest_every_start_downloads_only_changed_game_bytes() {
        let game = json!({"schemaVersion":1,"game":"genshin","banners":[{"name":"中文原始字节"}]})
            .to_string();
        let manifest = manifest(&game);
        let hash = manifest["games"]["genshin"]["sha256"].clone();
        let (url, paths) = server(manifest, game).await;
        let result = fetch_banner_updates(&url, &json!({}), None).await.unwrap();
        assert_eq!(result["updates"].as_array().unwrap().len(), 1);
        let result = fetch_banner_updates(&url, &json!({"genshin":hash}), None)
            .await
            .unwrap();
        assert_eq!(result["updates"], json!([]));
        assert_eq!(
            *paths.lock().unwrap(),
            vec![
                "/public/v1/manifest.json",
                "/public/v1/genshin.json",
                "/public/v1/manifest.json"
            ]
        );
    }
    #[tokio::test]
    async fn rejects_versions_hash_count_and_path_without_cache_mutation() {
        let bytes = json!({"schemaVersion":1,"game":"genshin","banners":[{}]}).to_string();
        for scenario in ["manifest-version", "data-version", "hash", "count", "path"] {
            let mut m = manifest(&bytes);
            let mut data = bytes.clone();
            match scenario {
                "manifest-version" => m["schemaVersion"] = json!(2),
                "data-version" => {
                    data = bytes.replace("\"schemaVersion\":1", "\"schemaVersion\":2");
                    m = manifest(&data);
                }
                "hash" => data.push(' '),
                "count" => m["games"]["genshin"]["bannerCount"] = json!(2),
                _ => m["games"]["genshin"]["path"] = json!("../secret"),
            }
            let (url, paths) = server(m, data).await;
            let result = fetch_banner_updates(&url, &json!({}), None).await;
            if matches!(scenario, "manifest-version" | "path") {
                assert!(result.is_err());
                assert_eq!(paths.lock().unwrap().len(), 1);
            } else {
                let result = result.unwrap();
                assert_eq!(result["updates"], json!([]));
                assert_eq!(result["errors"].as_array().unwrap().len(), 1);
            }
        }
    }
    #[test]
    fn github_auth_is_only_sent_to_official_contents_api_and_debug_redacts_it() {
        let client = Client::new();
        let token = "synthetic-test-token";
        let raw = "https://raw.githubusercontent.com/owner/repo/main/public/v1/manifest.json";
        let authenticated = request(&client, raw, Some(token)).unwrap().build().unwrap();
        assert_eq!(
            authenticated.url().as_str(),
            "https://api.github.com/repos/owner/repo/contents/public/v1/manifest.json?ref=main"
        );
        assert_eq!(
            authenticated.headers()["authorization"],
            "Bearer synthetic-test-token"
        );
        assert_eq!(
            authenticated.headers()["accept"],
            "application/vnd.github.raw+json"
        );
        assert!(!format!("{authenticated:?}").contains(token));
        for source in [
            "https://mirror.example/public/v1/manifest.json",
            "http://127.0.0.1:8000/public/v1/manifest.json",
            "https://raw.githubusercontent.com.evil.example/a/b/main/public/v1/manifest.json",
        ] {
            assert!(request(&client, source, Some(token))
                .unwrap()
                .build()
                .unwrap()
                .headers()
                .get("authorization")
                .is_none());
        }
        assert!(request(&client, raw, None)
            .unwrap()
            .build()
            .unwrap()
            .headers()
            .get("authorization")
            .is_none());
    }
    #[test]
    fn source_normalization_is_public_and_has_no_credentials() {
        assert_eq!(
            manifest_url("https://github.com/a/b/blob/main/public/v1/manifest.json").unwrap(),
            "https://raw.githubusercontent.com/a/b/main/public/v1/manifest.json"
        );
        for url in [
            "file:///secret",
            "https://user:pass@example.com/public/v1/",
            "http://example.com/v1/",
            "https://example.com/?authkey=secret",
        ] {
            assert!(manifest_url(url).is_err());
        }
    }
    #[tokio::test]
    #[ignore = "显式联网核验公开仓库的真实 301；不使用真实 Token。"]
    async fn live_renamed_repository_public_files() {
        let client = banner_client().unwrap();
        let base = Url::parse("https://raw.githubusercontent.com/sirarikako/PolyciaBannerData/main/public/v1/manifest.json").unwrap();
        // Exercise the production authenticated API request and redirect policy,
        // removing the synthetic header before sending to this public repository.
        async fn public_bytes(client: &Client, url: &Url) -> Vec<u8> {
            let mut request = request(client, url.as_str(), Some("synthetic-unused-token"))
                .unwrap()
                .build()
                .unwrap();
            request.headers_mut().remove(reqwest::header::AUTHORIZATION);
            let response = client.execute(request).await.unwrap();
            assert!(response.status().is_success(), "{}", response.status());
            println!("公开 Contents API 最终地址：{}", response.url());
            response.bytes().await.unwrap().to_vec()
        }
        let manifest: Value = serde_json::from_slice(&public_bytes(&client, &base).await).unwrap();
        validate_manifest(&manifest).unwrap();
        for (game, meta) in manifest["games"].as_object().unwrap() {
            let bytes =
                public_bytes(&client, &base.join(meta["path"].as_str().unwrap()).unwrap()).await;
            assert_eq!(
                format!("{:x}", Sha256::digest(&bytes)),
                meta["sha256"].as_str().unwrap()
            );
            let data: Value = serde_json::from_slice(&bytes).unwrap();
            schema_version(&data).unwrap();
            assert_eq!(data["game"], game.as_str());
            assert_eq!(
                data["banners"].as_array().unwrap().len() as u64,
                meta["bannerCount"].as_u64().unwrap()
            );
            println!(
                "{game}：{} 条卡池，SHA-256 {}",
                meta["bannerCount"], meta["sha256"]
            );
        }
    }
}
