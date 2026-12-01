//! Anonymous official item image directories. Independent of wish/banner data and accounts.
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, time::Duration};
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, String>;
const MAX_JSON: usize = 15 * 1024 * 1024;
const FRESH: u64 = 24 * 60 * 60;
const RETRY: u64 = 10 * 60;
const MAX_PAGES: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Game {
    Genshin,
    Starrail,
}
impl Game {
    fn index(self) -> usize {
        if self == Self::Genshin {
            0
        } else {
            1
        }
    }
    fn name(self) -> &'static str {
        if self == Self::Genshin {
            "genshin"
        } else {
            "starrail"
        }
    }
}

pub struct Item<'a> {
    pub game: Game,
    pub category: &'a str,
    pub id: &'a str,
}
impl<'a> Item<'a> {
    pub fn parse(source: &'a str) -> Result<Self> {
        let parts: Vec<_> = source.split(':').collect();
        if parts.len() != 4 || parts[0] != "cw-item" {
            return Err("物品图片标识无效。".into());
        }
        let game = match parts[1] {
            "genshin" => Game::Genshin,
            "starrail" => Game::Starrail,
            _ => return Err("图片游戏无效。".into()),
        };
        let category = parts[2];
        let id = parts[3];
        if !(category == "character" || game == Game::Genshin && category == "weapon")
            || id.is_empty()
            || id.len() > 12
            || !id.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("物品图片 ID 或类别无效。".into());
        }
        Ok(Self { game, category, id })
    }
    fn key(&self) -> String {
        format!("{}:{}", self.category, self.id)
    }
}

type Items = BTreeMap<String, Vec<String>>;
#[derive(Default, Serialize, Deserialize)]
struct Snapshot {
    fetched_at: u64,
    items: Items,
}
#[derive(Default)]
struct Region {
    snapshot: Snapshot,
    attempted: Option<u64>,
}
#[derive(Default)]
struct Directory {
    loaded: bool,
    regions: [Region; 2],
}

pub struct Service {
    client: Client,
    games: [Mutex<Directory>; 2],
    endpoints: [String; 4],
}
impl Service {
    pub fn new() -> Result<Self> {
        Ok(Self {
            client: Client::builder().redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(8)).user_agent("CastoriceWish official item images")
                .build().map_err(|_| "无法初始化官方图片目录。")?,
            games: std::array::from_fn(|_| Mutex::new(Directory::default())),
            endpoints: [
                "https://api-takumi.mihoyo.com/event/platsimulator/config?gids=2&game=hk4e".into(),
                "https://sg-public-api.hoyolab.com/event/simulatoros/config?lang=zh-cn".into(),
                "https://api-takumi.mihoyo.com/event/rpgsimulator/config?game=hkrpg".into(),
                "https://sg-public-api.hoyolab.com/event/rpgcalc/avatar/list?game=hkrpg&lang=zh-cn&tab_from=TabAll&size=100".into(),
            ],
        })
    }

    pub async fn candidates(&self, directory: &Path, item: &Item<'_>, global: bool) -> Vec<String> {
        self.lookup(directory, item, global, false).await
    }

    pub async fn refresh_after_failure(
        &self,
        directory: &Path,
        item: &Item<'_>,
        global: bool,
    ) -> Vec<String> {
        self.lookup(directory, item, global, true).await
    }

    async fn lookup(
        &self,
        directory: &Path,
        item: &Item<'_>,
        global: bool,
        image_failed: bool,
    ) -> Vec<String> {
        let mut state = self.games[item.game.index()].lock().await;
        if !state.loaded {
            for (i, region) in state.regions.iter_mut().enumerate() {
                let file = directory.join(format!("official-{}-{i}.json", item.game.name()));
                if super::images::checked_file(&file).is_ok() {
                    if let Ok(bytes) = crate::storage::read_bounded(&file, MAX_JSON as u64) {
                        if let Ok(snapshot) = serde_json::from_slice::<Snapshot>(&bytes) {
                            if valid_snapshot(&snapshot) {
                                region.snapshot = snapshot;
                            }
                        }
                    }
                }
            }
            state.loaded = true;
        }
        let region = &mut state.regions[usize::from(global)];
        let now = now();
        let key = item.key();
        let missing = !region.snapshot.items.contains_key(&key);
        // New items must not wait a day. Share the retry gate across all IDs;
        // a persisted successful fetch also keeps that gate after a restart.
        let last_attempt = region.attempted.unwrap_or(region.snapshot.fetched_at);
        // A cached URL can expire while the directory is still fresh. A failed
        // image permits early lookup, sharing the same per-source retry gate.
        if (image_failed || missing || now.saturating_sub(region.snapshot.fetched_at) >= FRESH)
            && now.saturating_sub(last_attempt) >= RETRY
        {
            region.attempted = Some(now);
            // A whole source refresh is bounded, including every international page.
            if let Ok(Ok(items)) =
                tokio::time::timeout(Duration::from_secs(20), self.fetch(item.game, global)).await
            {
                let snapshot = Snapshot {
                    fetched_at: now,
                    items,
                };
                let file = directory.join(format!(
                    "official-{}-{}.json",
                    item.game.name(),
                    usize::from(global)
                ));
                // Failed refresh/save never clears a valid in-memory or persisted directory.
                if super::images::checked_directory(directory).is_ok()
                    && super::images::checked_file(&file).is_ok()
                {
                    if let Ok(bytes) = serde_json::to_vec(&snapshot) {
                        let _ = crate::storage::atomic_write(&file, &bytes);
                    }
                }
                region.snapshot = snapshot;
            }
        }
        region.snapshot.items.get(&key).cloned().unwrap_or_default()
    }

    async fn json(&self, url: &str) -> Result<Value> {
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| "官方目录请求失败。")?;
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|n| n > MAX_JSON as u64)
        {
            return Err("官方目录 HTTP 错误或过大。".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "官方目录下载中断。")? {
            if bytes.len() + chunk.len() > MAX_JSON {
                return Err("官方目录过大。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "官方目录 JSON 异常。")?;
        if value["retcode"].as_i64() != Some(0) || !value["data"].is_object() {
            return Err("官方目录返回错误。".into());
        }
        Ok(value["data"].clone())
    }

    async fn fetch(&self, game: Game, global: bool) -> Result<Items> {
        let endpoint = &self.endpoints[game.index() * 2 + usize::from(global)];
        let mut items = Items::new();
        if game == Game::Starrail && global {
            let mut seen = std::collections::BTreeSet::new();
            for page in 1..=MAX_PAGES {
                let data = self.json(&format!("{endpoint}&page={page}")).await?;
                let rows = data["list"].as_array().ok_or("国际服角色分页结构异常。")?;
                if rows.len() > 100 {
                    return Err("国际服角色分页过大。".into());
                }
                // Detect ignored page parameters/repeated pages; never publish a partial refresh.
                if !seen.insert(serde_json::to_string(rows).unwrap()) {
                    return Err("国际服角色分页重复。".into());
                }
                add_rows(&mut items, game, global, "character", rows)?;
                if rows.len() < 100 {
                    return nonempty(items);
                }
            }
            return Err("国际服角色分页超限。".into());
        }
        let data = self.json(endpoint).await?;
        let groups: &[(&str, &str)] = if game == Game::Genshin {
            &[("all_avatar", "character"), ("all_weapon", "weapon")]
        } else {
            &[("avatar", "character")]
        };
        for (field, category) in groups {
            let rows = data[field]
                .as_array()
                .filter(|rows| !rows.is_empty())
                .ok_or("官方物品目录结构异常。")?;
            let before = items.len();
            add_rows(&mut items, game, global, category, rows)?;
            if items.len() == before {
                return Err("官方目录没有有效图片。".into());
            }
        }
        nonempty(items)
    }
}

fn nonempty(items: Items) -> Result<Items> {
    if items.is_empty() {
        Err("官方目录为空。".into())
    } else {
        Ok(items)
    }
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn valid_snapshot(snapshot: &Snapshot) -> bool {
    snapshot.fetched_at <= now()
        && !snapshot.items.is_empty()
        && snapshot.items.iter().all(|(key, urls)| {
            let mut parts = key.split(':');
            matches!(parts.next(), Some("character" | "weapon"))
                && parts.next().is_some_and(|id| {
                    !id.is_empty() && id.len() <= 12 && id.bytes().all(|b| b.is_ascii_digit())
                })
                && parts.next().is_none()
                && !urls.is_empty()
                && urls.len() <= 2
                && urls.iter().all(|url| image_url(url))
        })
}
fn image_url(source: &str) -> bool {
    url::Url::parse(source).is_ok_and(|url| {
        (url.scheme() == "https"
            || cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && source.len() <= 4000
            && !source.to_lowercase().contains("authkey")
            && !url
                .query_pairs()
                .any(|(key, _)| key.to_lowercase().contains("authkey"))
    })
}
fn add_rows(
    items: &mut Items,
    game: Game,
    global: bool,
    category: &str,
    rows: &[Value],
) -> Result<()> {
    for row in rows {
        let raw = &row[if game == Game::Genshin {
            "id"
        } else {
            "item_id"
        }];
        let id = raw
            .as_str()
            .map(String::from)
            .or_else(|| raw.as_u64().map(|n| n.to_string()))
            .ok_or("官方物品 ID 异常。")?;
        if id.is_empty() || id.len() > 12 || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("官方物品 ID 异常。".into());
        }
        let fields: &[&str] = if game == Game::Starrail {
            &["icon_url", "item_url"]
        } else if global && category == "character" {
            &["head_icon"]
        } else {
            &["icon"]
        };
        let mut urls = Vec::new();
        for field in fields {
            if let Some(url) = row[field].as_str().filter(|url| image_url(url)) {
                if !urls.iter().any(|existing| existing == url) {
                    urls.push(url.to_owned());
                }
            }
        }
        // Traveler element variants share an ID: first valid portrait wins deterministically.
        if !urls.is_empty() {
            items.entry(format!("{category}:{id}")).or_insert(urls);
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    type Routes = Arc<StdMutex<BTreeMap<String, (u16, Vec<u8>)>>>;

    pub struct Server {
        pub base: String,
        pub calls: Arc<StdMutex<Vec<String>>>,
        pub routes: Routes,
        task: tokio::task::JoinHandle<()>,
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
    impl Server {
        pub fn json(&self, path: &str, value: Value) {
            self.reply(path, 200, serde_json::to_vec(&value).unwrap());
        }
        pub fn reply(&self, path: &str, status: u16, body: Vec<u8>) {
            self.routes
                .lock()
                .unwrap()
                .insert(path.into(), (status, body));
        }
        pub fn service(&self) -> Service {
            let mut service = Service::new().unwrap();
            service.endpoints = [
                "/genshin-cn",
                "/genshin-global",
                "/starrail-cn",
                "/starrail-global?size=100",
            ]
            .map(|path| format!("{}{path}", self.base));
            service.client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_millis(100))
                .build()
                .unwrap();
            service
        }
    }
    pub async fn server() -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(StdMutex::new(Vec::new()));
        let routes = Arc::new(StdMutex::new(BTreeMap::<String, (u16, Vec<u8>)>::new()));
        let (request_log, responses) = (calls.clone(), routes.clone());
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let (calls, routes) = (request_log.clone(), responses.clone());
                tokio::spawn(async move {
                    let mut buffer = [0; 8192];
                    let n = stream.read(&mut buffer).await.unwrap();
                    let request = String::from_utf8_lossy(&buffer[..n]);
                    let path = request.split_whitespace().nth(1).unwrap_or("");
                    calls.lock().unwrap().push(path.to_owned());
                    // A timeout route intentionally never responds within the client's deadline.
                    if path == "/timeout" {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        return;
                    }
                    let (status, body) = routes
                        .lock()
                        .unwrap()
                        .get(path)
                        .cloned()
                        .unwrap_or((404, vec![]));
                    let header = format!(
                        "HTTP/1.1 {status} Mock\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                });
            }
        });
        Server {
            base,
            calls,
            routes,
            task,
        }
    }

    #[test]
    fn maps_official_ids_fields_and_duplicate_travelers_without_using_global_portrait_art() {
        let mut items = Items::new();
        add_rows(&mut items, Game::Genshin, false, "character", &[
            serde_json::json!({"id":10000005,"icon":"https://cn.example/boy.png","head_icon":"https://wrong.example/boy.png"}),
            serde_json::json!({"id":"10000005","icon":"https://cn.example/boy-other-element.png"}),
            serde_json::json!({"id":10000007,"icon":"https://cn.example/girl.png"}),
        ]).unwrap();
        assert_eq!(items["character:10000005"], ["https://cn.example/boy.png"]);
        assert_eq!(items.len(), 2);
        let rows = vec![
            serde_json::json!({"id":10000002,"icon":"https://global.example/full-art.png","head_icon":"https://global.example/head.png"}),
            serde_json::json!({"id":10000003,"icon":"https://global.example/full-art-only.png"}),
        ];
        add_rows(&mut items, Game::Genshin, true, "character", &rows).unwrap();
        assert_eq!(
            items["character:10000002"],
            ["https://global.example/head.png"]
        );
        assert!(!items.contains_key("character:10000003"));
        add_rows(
            &mut items,
            Game::Genshin,
            true,
            "weapon",
            &[serde_json::json!({"id":"11501","icon":"https://global.example/weapon.png"})],
        )
        .unwrap();
        assert_eq!(items["weapon:11501"], ["https://global.example/weapon.png"]);
        add_rows(&mut items, Game::Starrail, false, "character", &[
            serde_json::json!({"item_id":"1310","icon_url":"https://cn.example/icon.png","item_url":"https://cn.example/item.png"}),
            serde_json::json!({"item_id":1308,"icon_url":"","item_url":"https://cn.example/alternate.png"})
        ]).unwrap();
        assert_eq!(
            items["character:1310"],
            ["https://cn.example/icon.png", "https://cn.example/item.png"]
        );
        assert_eq!(
            items["character:1308"],
            ["https://cn.example/alternate.png"]
        );
        for source in [
            "cw-item:starrail:weapon:23001",
            "cw-item:genshin:character:../state",
            "cw-item:other:character:1",
            "cw-item:genshin:character:1:extra",
        ] {
            assert!(Item::parse(source).is_err());
        }
    }

    #[tokio::test]
    async fn global_pagination_accumulates_every_page_and_rejects_partial_or_repeated_pages() {
        let server = server().await;
        let rows: Vec<_> = (1000..1100)
            .map(
                |id| serde_json::json!({"item_id":id,"icon_url":"https://global.example/head.png"}),
            )
            .collect();
        server.json(
            "/starrail-global?size=100&page=1",
            serde_json::json!({"retcode":0,"data":{"list":rows}}),
        );
        server.json("/starrail-global?size=100&page=2", serde_json::json!({"retcode":0,"data":{"list":[{"item_id":"1310","item_url":"https://global.example/final.png"}]}}));
        let service = server.service();
        assert_eq!(
            service.fetch(Game::Starrail, true).await.unwrap().len(),
            101
        );
        server.json(
            "/starrail-global?size=100&page=2",
            serde_json::json!({"retcode":0,"data":{"list":rows}}),
        );
        assert!(service.fetch(Game::Starrail, true).await.is_err());
        server.json(
            "/starrail-global?size=100&page=2",
            serde_json::json!({"retcode":0,"data":{"bad":[]}}),
        );
        assert!(service.fetch(Game::Starrail, true).await.is_err());
        server.json(
            "/starrail-global?size=100&page=2",
            serde_json::json!({"retcode":-1,"data":{"list":[]}}),
        );
        assert!(service.fetch(Game::Starrail, true).await.is_err());
        server.json(
            "/starrail-global?size=100&page=2",
            serde_json::json!({"retcode":0,"data":{"list":[]}}),
        );
        assert_eq!(
            service.fetch(Game::Starrail, true).await.unwrap().len(),
            100
        );
    }

    #[tokio::test]
    async fn bad_http_json_retcode_and_timeout_preserve_persisted_directory_and_throttle_refresh() {
        let server = server().await;
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("official-genshin-0.json");
        let old = serde_json::to_vec(&serde_json::json!({"fetched_at":1,"items":{"character:10000002":["https://cn.example/head.png"]}})).unwrap();
        std::fs::write(&file, &old).unwrap();
        for (status, body) in [
            (500, vec![]),
            (200, b"bad json".to_vec()),
            (200, br#"{"retcode":-1,"data":{}}"#.to_vec()),
            (200, br#"{"retcode":0,"data":{"all_avatar":[]}}"#.to_vec()),
        ] {
            server.reply("/genshin-cn", status, body);
            let service = server.service();
            let item = Item::parse("cw-item:genshin:character:10000002").unwrap();
            let before = server.calls.lock().unwrap().len();
            for _ in 0..12 {
                assert_eq!(
                    service.candidates(directory.path(), &item, false).await,
                    ["https://cn.example/head.png"]
                );
            }
            assert_eq!(server.calls.lock().unwrap().len(), before + 1);
            assert_eq!(std::fs::read(&file).unwrap(), old);
        }
        let mut service = server.service();
        service.endpoints[0] = format!("{}/timeout", server.base);
        assert_eq!(
            service
                .candidates(
                    directory.path(),
                    &Item::parse("cw-item:genshin:character:10000002").unwrap(),
                    false
                )
                .await,
            ["https://cn.example/head.png"]
        );
        assert_eq!(std::fs::read(&file).unwrap(), old);
    }

    #[tokio::test]
    async fn fresh_directory_missing_items_refreshes_before_daily_expiry_and_merges_requests() {
        let server = server().await;
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("official-genshin-0.json");
        let fetched_at = now() - RETRY;
        std::fs::write(
            &file,
            serde_json::to_vec(&serde_json::json!({
                "fetched_at": fetched_at,
                "items": {"character:1":["https://cn.example/old.png"]}
            }))
            .unwrap(),
        )
        .unwrap();
        server.json("/genshin-cn", serde_json::json!({"retcode":0,"data":{
            "all_avatar":[{"id":1,"icon":"https://cn.example/old.png"},{"id":2,"icon":"https://cn.example/new.png"}],
            "all_weapon":[{"id":3,"icon":"https://cn.example/weapon.png"}]
        }}));
        let service = server.service();
        let old = Item::parse("cw-item:genshin:character:1").unwrap();
        let character = Item::parse("cw-item:genshin:character:2").unwrap();
        let weapon = Item::parse("cw-item:genshin:weapon:3").unwrap();
        assert_eq!(
            service.candidates(directory.path(), &old, false).await,
            ["https://cn.example/old.png"]
        );
        assert!(server.calls.lock().unwrap().is_empty());
        let (a, b, c) = tokio::join!(
            service.candidates(directory.path(), &character, false),
            service.candidates(directory.path(), &weapon, false),
            service.candidates(directory.path(), &character, false)
        );
        assert_eq!(a, ["https://cn.example/new.png"]);
        assert_eq!(b, ["https://cn.example/weapon.png"]);
        assert_eq!(c, a);
        assert_eq!(*server.calls.lock().unwrap(), ["/genshin-cn"]);
        let saved: Snapshot = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert!(saved.fetched_at > fetched_at);
        assert_eq!(saved.items.len(), 3);
        assert_eq!(
            server
                .service()
                .candidates(directory.path(), &character, false)
                .await,
            a
        );
        assert_eq!(server.calls.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn missing_items_share_short_cooldown_across_ids_and_successful_restart() {
        let server = server().await;
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("official-genshin-0.json");
        let seed = |fetched_at| {
            serde_json::to_vec(&serde_json::json!({
                "fetched_at":fetched_at,"items":{"character:1":["https://cn.example/old.png"]}
            }))
            .unwrap()
        };
        std::fs::write(&file, seed(now() - RETRY + 60)).unwrap();
        server.json(
            "/genshin-cn",
            serde_json::json!({"retcode":0,"data":{
                "all_avatar":[{"id":1,"icon":"https://cn.example/old.png"}],
                "all_weapon":[{"id":3,"icon":"https://cn.example/weapon.png"}]
            }}),
        );
        let character = Item::parse("cw-item:genshin:character:2").unwrap();
        let weapon = Item::parse("cw-item:genshin:weapon:4").unwrap();
        assert!(server
            .service()
            .candidates(directory.path(), &character, false)
            .await
            .is_empty());
        assert!(
            server.calls.lock().unwrap().is_empty(),
            "a recent successful fetch also supplies the restart cooldown"
        );
        std::fs::write(&file, seed(now() - RETRY)).unwrap();
        let service = server.service();
        for _ in 0..12 {
            assert!(service
                .candidates(directory.path(), &character, false)
                .await
                .is_empty());
            assert!(service
                .candidates(directory.path(), &weapon, false)
                .await
                .is_empty());
        }
        assert!(server
            .service()
            .candidates(directory.path(), &character, false)
            .await
            .is_empty());
        assert_eq!(*server.calls.lock().unwrap(), ["/genshin-cn"]);
        // Advance only this isolated service's timestamps; never change the system clock.
        {
            let mut state = service.games[0].lock().await;
            state.regions[0].snapshot.fetched_at = now() - RETRY;
            state.regions[0].attempted = Some(now() - RETRY);
        }
        assert!(service
            .candidates(directory.path(), &weapon, false)
            .await
            .is_empty());
        assert_eq!(
            server.calls.lock().unwrap().len(),
            2,
            "retry after ten minutes, without waiting a day"
        );
    }

    #[tokio::test]
    async fn failed_early_refresh_preserves_fresh_directory_and_throttles_all_missing_items() {
        let server = server().await;
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("official-starrail-0.json");
        let original = serde_json::to_vec(&serde_json::json!({
            "fetched_at":now() - RETRY,"items":{"character:1":["https://cn.example/old.png"]}
        }))
        .unwrap();
        std::fs::write(&file, &original).unwrap();
        server.reply("/starrail-cn", 503, vec![]);
        let service = server.service();
        for id in ["2", "3", "4", "2"] {
            let item = Item {
                game: Game::Starrail,
                category: "character",
                id,
            };
            assert!(service
                .candidates(directory.path(), &item, false)
                .await
                .is_empty());
        }
        assert_eq!(*server.calls.lock().unwrap(), ["/starrail-cn"]);
        assert_eq!(std::fs::read(&file).unwrap(), original);
        assert_eq!(
            service
                .candidates(
                    directory.path(),
                    &Item::parse("cw-item:starrail:character:1").unwrap(),
                    false
                )
                .await,
            ["https://cn.example/old.png"]
        );
        assert_eq!(server.calls.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn daily_refresh_discovers_new_items_persists_and_keeps_cn_and_global_separate() {
        let server = server().await;
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("official-genshin-0.json"),
            br#"{"fetched_at":1,"items":{"character:1":["https://cn.example/old.png"]}}"#,
        )
        .unwrap();
        server.json("/genshin-cn", serde_json::json!({"retcode":0,"data":{"all_avatar":[{"id":2,"icon":"https://cn.example/new.png"}],"all_weapon":[{"id":3,"icon":"https://cn.example/weapon.png"}]}}));
        server.json("/genshin-global", serde_json::json!({"retcode":0,"data":{"all_avatar":[{"id":2,"head_icon":"https://global.example/new.png"}],"all_weapon":[{"id":3,"icon":"https://global.example/weapon.png"}]}}));
        let service = server.service();
        let item = Item::parse("cw-item:genshin:character:2").unwrap();
        assert_eq!(
            service.candidates(directory.path(), &item, false).await,
            ["https://cn.example/new.png"]
        );
        assert_eq!(
            service.candidates(directory.path(), &item, true).await,
            ["https://global.example/new.png"]
        );
        assert_eq!(
            service.candidates(directory.path(), &item, false).await,
            ["https://cn.example/new.png"]
        );
        let before = server.calls.lock().unwrap().len();
        let restarted = server.service();
        assert_eq!(
            restarted.candidates(directory.path(), &item, false).await,
            ["https://cn.example/new.png"]
        );
        assert_eq!(server.calls.lock().unwrap().len(), before);
    }
}
