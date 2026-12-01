//! Enka player names. Only names are returned to the frontend; no showcase data is stored.
use reqwest::{redirect::Policy, Client};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, String>;
const MAX_BYTES: usize = 512 * 1024;
pub struct Service {
    client: Client,
    names: Mutex<HashMap<String, (String, Instant)>>,
}
impl Service {
    pub fn new() -> Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(8))
                .user_agent(concat!("CastoriceWish/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|_| "无法初始化用户名查询。")?,
            names: Mutex::new(HashMap::new()),
        })
    }
    pub async fn fetch(&self, game: &str, uid: &str) -> Result<String> {
        let url = endpoint(game, uid)?;
        let key = format!("{game}:{uid}");
        // Share concurrent queries and respect the upstream TTL for repeated reads.
        let mut names = self.names.lock().await;
        names.retain(|_, (_, expires)| *expires > Instant::now());
        if let Some((name, _)) = names.get(&key) {
            return Ok(name.clone());
        }
        let (name, ttl) = self.request(&url, game, uid).await?;
        if names.len() >= 2000 {
            names.clear();
        }
        names.insert(
            key,
            (name.clone(), Instant::now() + Duration::from_secs(ttl)),
        );
        Ok(name)
    }
    async fn request(&self, url: &str, game: &str, uid: &str) -> Result<(String, u64)> {
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| "Enka 用户名查询失败，请稍后重试。")?;
        if !response.status().is_success() {
            return Err(match response.status().as_u16() {
                404 => "Enka 暂未找到该账号。",
                429 => "Enka 查询频率受限，请稍后重试。",
                _ => "Enka 用户名服务暂不可用。",
            }
            .into());
        }
        if response
            .content_length()
            .is_some_and(|size| size > MAX_BYTES as u64)
        {
            return Err("Enka 响应过大。".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "Enka 响应读取失败。")? {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err("Enka 响应过大。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        parse_name(&bytes, game, uid)
    }
}
fn endpoint(game: &str, uid: &str) -> Result<String> {
    if !(9..=10).contains(&uid.len())
        || !uid.bytes().all(|c| c.is_ascii_digit())
        || uid.starts_with('0')
    {
        return Err("UID 格式不适用于 Enka 查询。".into());
    }
    match game {
        "genshin" => Ok(format!("https://enka.network/api/uid/{uid}/?info")),
        "starrail" => Ok(format!("https://enka.network/api/hsr/uid/{uid}")),
        _ => Err("无效的游戏类型。".into()),
    }
}
fn parse_name(bytes: &[u8], game: &str, uid: &str) -> Result<(String, u64)> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "Enka 响应格式无效。")?;
    let info = match game {
        "genshin" => &value["playerInfo"],
        "starrail" => &value["detailInfo"],
        _ => return Err("无效的游戏类型。".into()),
    };
    for id in [&value["uid"], &info["uid"]] {
        if !id.is_null()
            && id
                .as_str()
                .map(str::to_owned)
                .or_else(|| id.as_u64().map(|v| v.to_string()))
                .as_deref()
                != Some(uid)
        {
            return Err("Enka 返回的 UID 不匹配。".into());
        }
    }
    let name = info["nickname"].as_str().unwrap_or("").trim();
    if name.is_empty() || name.encode_utf16().count() > 80 || name.chars().any(char::is_control) {
        return Err("Enka 未返回有效用户名。".into());
    }
    Ok((
        name.to_owned(),
        value["ttl"].as_u64().unwrap_or(60).min(86400),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    #[test]
    fn fixed_game_endpoints_and_uid_validation() {
        assert_eq!(
            endpoint("genshin", "600000001").unwrap(),
            "https://enka.network/api/uid/600000001/?info"
        );
        assert_eq!(
            endpoint("starrail", "1000000001").unwrap(),
            "https://enka.network/api/hsr/uid/1000000001"
        );
        for uid in [
            "",
            "1",
            "060000001",
            "600000001/",
            "600000001?info",
            "60000000001",
        ] {
            assert!(endpoint("genshin", uid).is_err());
        }
        assert!(endpoint("unknown", "600000001").is_err());
    }
    #[test]
    fn both_games_parse_only_game_nickname_and_check_identity() {
        for (game, field) in [("genshin", "playerInfo"), ("starrail", "detailInfo")] {
            let mut value =
                json!({"uid":"600000001", "ttl":300, "owner":{"username":"不是游戏名"}});
            value[field] = json!({"uid":600000001,"nickname":"  合成旅行者🌸  "});
            assert_eq!(
                parse_name(&serde_json::to_vec(&value).unwrap(), game, "600000001").unwrap(),
                ("合成旅行者🌸".into(), 300)
            );
            value[field]["uid"] = json!(600000002);
            assert!(parse_name(&serde_json::to_vec(&value).unwrap(), game, "600000001").is_err());
        }
        for name in [
            json!(""),
            json!("  "),
            json!(42),
            json!("a\nb"),
            json!("🌸".repeat(41)),
        ] {
            assert!(parse_name(
                &serde_json::to_vec(&json!({"playerInfo":{"nickname":name}})).unwrap(),
                "genshin",
                "600000001"
            )
            .is_err());
        }
        assert!(parse_name(b"<html>error</html>", "genshin", "600000001").is_err());
    }
    async fn server(
        status: &str,
        body: &str,
        length: usize,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let response = format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nLocation: http://127.0.0.1:1/\r\nConnection: close\r\n\r\n{body}");
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 4096];
            let size = stream.read(&mut bytes).await.unwrap();
            let _ = stream.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&bytes[..size]).to_string()
        });
        (url, task)
    }
    #[tokio::test]
    async fn unexpired_names_are_reused_with_game_and_uid_isolation() {
        let service = Service::new().unwrap();
        let expires = Instant::now() + Duration::from_secs(60);
        {
            let mut names = service.names.lock().await;
            names.insert("genshin:600000001".into(), ("旅行者".into(), expires));
            names.insert("starrail:600000001".into(), ("开拓者".into(), expires));
            names.insert("starrail:600000002".into(), ("另一账号".into(), expires));
        }
        assert_eq!(
            service.fetch("genshin", "600000001").await.unwrap(),
            "旅行者"
        );
        assert_eq!(
            service.fetch("starrail", "600000001").await.unwrap(),
            "开拓者"
        );
        assert_eq!(
            service.fetch("starrail", "600000002").await.unwrap(),
            "另一账号"
        );
    }
    #[tokio::test]
    async fn http_success_errors_redirect_and_bounded_response() {
        let service = Service::new().unwrap();
        let body = r#"{"playerInfo":{"nickname":"合成名"},"ttl":300}"#;
        let (url, task) = server("200 OK", body, body.len()).await;
        assert_eq!(
            service
                .request(&url, "genshin", "600000001")
                .await
                .unwrap()
                .0,
            "合成名"
        );
        let request = task.await.unwrap().to_lowercase();
        assert!(request.contains("user-agent: castoricewish/"));
        assert!(!request.contains("authorization:"));
        for (status, body, length) in [
            ("429 Too Many Requests", "", 0),
            ("404 Not Found", "", 0),
            ("302 Found", "", 0),
            ("200 OK", "bad json", 8),
            ("200 OK", "", MAX_BYTES + 1),
        ] {
            let (url, task) = server(status, body, length).await;
            assert!(service.request(&url, "genshin", "600000001").await.is_err());
            task.await.unwrap();
        }
    }
}
