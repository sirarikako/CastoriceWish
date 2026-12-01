//! Anonymous Pixiv gallery. Network, disk/decoding and renderer lifetimes are independent.
use crate::{
    diagnostics,
    images::{checked_directory, checked_file},
    storage,
};
use reqwest::{redirect::Policy, Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex as AsyncMutex, RwLock as AsyncRwLock, Semaphore};
use tokio_util::sync::CancellationToken;
use url::Url;

type Result<T> = std::result::Result<T, String>;
#[path = "pixiv_discovery.rs"]
mod discovery;
pub const LIST_URL: &str =
    "https://raw.githubusercontent.com/sirarikako/CastoriceWish.Releases/main/pixiv-gallery.txt";
const SEED: &str = include_str!("../../pixiv-gallery.txt");
const DAY: u64 = 86_400;
const BUDGET: u64 = 300_000_000;
// Space for old + new atomic control files. Images and abandoned temporaries are counted separately.
const CONTROL_RESERVE: u64 = 8 * 1024 * 1024;
const INDEX_LIMIT: u64 = 2 * 1024 * 1024;
const LIST_LIMIT: usize = 64 * 1024;
const IMAGE_LIMIT: usize = 16 * 1024 * 1024;
const REGULAR_BUDGET: u64 = 150_000_000;
const REGULAR_FLOOR: u64 = 80_000_000;
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 15
        && !id.starts_with('0')
        && id.bytes().all(|b| b.is_ascii_digit())
}
fn valid_key(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn parse_list(text: &str) -> Result<Vec<String>> {
    if text.len() > LIST_LIMIT || text.lines().count() > 2000 {
        return Err("画廊列表过大。".into());
    }
    let mut seen = HashSet::new();
    let ids: Vec<_> = text
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|id| valid_id(id) && seen.insert((*id).to_owned()))
        .take(1001)
        .map(str::to_owned)
        .collect();
    if ids.is_empty() || ids.len() > 1000 {
        return Err("画廊列表中没有有效作品，或作品超过 1000 件。".into());
    }
    Ok(ids)
}
fn image_url(source: &str) -> Result<String> {
    let url = Url::parse(source).map_err(|_| "Pixiv 图片地址无效。")?;
    #[cfg(test)]
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        return Ok(source.into());
    }
    if url.scheme() != "https"
        || !matches!(url.host_str(), Some("i.pximg.net" | "i-cf.pximg.net"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || source.len() > 2000
    {
        return Err("Pixiv 图片来源不可用。".into());
    }
    Ok(url.into())
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Artwork {
    pub id: String,
    pub title: String,
    pub artist: String,
    small: String,
    regular: String,
    fetched: u64,
}
fn public_body(bytes: &[u8]) -> Result<Value> {
    let json: Value = serde_json::from_slice(bytes).map_err(|_| "Pixiv 返回的作品信息无效。")?;
    if json["error"] != false {
        return Err("此作品无法匿名查看。".into());
    }
    json.get("body").cloned().ok_or("作品信息缺失。".into())
}
fn artwork(id: &str, metadata: &[u8], pages: &[u8]) -> Result<Artwork> {
    let body = public_body(metadata)?;
    if body["id"].as_str() != Some(id)
        || body["xRestrict"].as_u64() != Some(0)
        || !matches!(body["illustType"].as_u64(), Some(0 | 1))
    {
        return Err("此作品不支持公开静态预览。".into());
    }
    let pages = public_body(pages)?;
    let text = |key: &str| body[key].as_str().unwrap_or("").chars().take(200).collect();
    Ok(Artwork {
        id: id.into(),
        title: text("title"),
        artist: text("userName"),
        small: image_url(body["urls"]["small"].as_str().ok_or("缩略图缺失。")?)?,
        regular: image_url(pages[0]["urls"]["regular"].as_str().ok_or("大图缺失。")?)?,
        fetched: now(),
    })
}
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum CacheKind {
    Thumbnail,
    Regular,
}
impl CacheKind {
    fn retention(self) -> u64 {
        match self {
            Self::Thumbnail => 30 * DAY,
            Self::Regular => 2 * DAY,
        }
    }
    fn from_regular(regular: bool) -> Self {
        if regular {
            Self::Regular
        } else {
            Self::Thumbnail
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    bytes: u64,
    sha256: String,
    mime: String,
    last_access: u64,
    width: u32,
    height: u32,
    #[serde(default)]
    kind: Option<CacheKind>,
}
#[derive(Default, Serialize, Deserialize)]
struct Index {
    last_check: u64,
    entries: BTreeMap<String, Entry>,
    works: BTreeMap<String, Artwork>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub key: String,
    pub lease: String,
    pub width: u32,
    pub height: u32,
}
#[derive(Serialize)]
pub struct List {
    pub ids: Vec<String>,
    pub source: &'static str,
    pub candidates: Vec<discovery::Candidate>,
    pub recent: Vec<String>,
    pub cached: Vec<String>,
    pub pending: Vec<String>,
}
struct Disk {
    root: PathBuf,
    initialized: bool,
    index: Index,
    leases: HashMap<String, String>,
    // Authenticated bytes, bounded to 16 MiB across all keys; never trust mtime.
    // Disk handoffs are one-shot; transient previews last until the final lease ends.
    handoff: HashMap<String, Vec<u8>>,
    // Metadata only; transient regular images share the same 16 MiB handoff budget.
    // Their authenticated bytes remain available until the final lease is released.
    transient: HashMap<String, Entry>,
    budget: u64,
}
struct CacheRoom {
    available: bool,
    deletion_failed: bool,
}
impl Disk {
    fn timing(&self, event: &str, elapsed: Duration, mut metrics: Value) {
        metrics["ms"] = serde_json::json!(elapsed.as_secs_f64() * 1000.0);
        if let Some(directory) = self.root.parent() {
            diagnostics::record(directory, event, metrics);
        }
    }
    fn remember(&mut self, key: &str, bytes: Vec<u8>) {
        let used: usize = self.handoff.values().map(Vec::len).sum();
        if !self.handoff.contains_key(key) && used.saturating_add(bytes.len()) <= IMAGE_LIMIT {
            self.handoff.insert(key.into(), bytes);
        }
    }
    /// Cheap selection hints only. The selected files still pass full SHA verification.
    fn cached_thumbnail(&self, id: &str) -> Option<String> {
        let work = self.index.works.get(id)?;
        let key = Self::key(work, false);
        let entry = self.index.entries.get(&key)?;
        let file = self.root.join(format!("{key}.image"));
        (checked_file(&file).is_ok() && fs::metadata(file).is_ok_and(|m| m.len() == entry.bytes))
            .then_some(key)
    }
    fn cached_thumbnails(&self) -> Vec<String> {
        self.index
            .works
            .keys()
            .filter(|id| self.cached_thumbnail(id).is_some())
            .cloned()
            .collect()
    }
    fn init(&mut self) -> Result<()> {
        checked_directory(self.root.parent().ok_or("画廊目录无效。")?)?;
        match fs::symlink_metadata(&self.root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&self.root).map_err(|e| e.to_string())?
            }
            _ => {}
        }
        checked_directory(&self.root)?;
        if !self.initialized {
            let file = self.root.join("index.json");
            checked_file(&file)?;
            self.index = storage::read_bounded(&file, INDEX_LIMIT)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default();
            self.index.entries.retain(|key, e| {
                valid_key(key) && valid_key(&e.sha256) && e.bytes <= IMAGE_LIMIT as u64
            });
            self.index.works.retain(|id, w| {
                valid_id(id)
                    && w.id == *id
                    && w.title.len() <= 800
                    && w.artist.len() <= 800
                    && image_url(&w.small).is_ok()
                    && image_url(&w.regular).is_ok()
            });
            // Older indexes had no kind. Reconstruct it from the unchanged key format.
            let kinds: HashMap<_, _> = self
                .index
                .works
                .values()
                .flat_map(|work| {
                    [
                        (Self::key(work, false), CacheKind::Thumbnail),
                        (Self::key(work, true), CacheKind::Regular),
                    ]
                })
                .collect();
            let mut migrated = false;
            for (key, entry) in &mut self.index.entries {
                if entry.kind.is_none() {
                    migrated = true;
                    // Lost/evicted artwork metadata must not bypass the regular cap.
                    entry.kind = Some(kinds.get(key).copied().unwrap_or(CacheKind::Regular));
                }
            }
            if migrated {
                // Apply the new retention/quota once at startup, even if the old
                // policy ran recently. Discovery/refill daily gates are separate.
                self.index.last_check = 0;
            }
            self.initialized = true;
        }
        Ok(())
    }
    fn save(&self) -> Result<()> {
        let bytes = serde_json::to_vec(&self.index).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > INDEX_LIMIT {
            return Err("画廊索引过大。".into());
        }
        let file = self.root.join("index.json");
        checked_file(&file)?;
        storage::atomic_write(&file, &bytes)
    }
    fn pinned(&self, key: &str) -> bool {
        self.leases.values().any(|value| value == key)
    }
    fn release(&mut self, lease: &str) -> Result<()> {
        if let Some(key) = self.leases.remove(lease) {
            if !self.pinned(&key) {
                self.handoff.remove(&key);
                self.transient.remove(&key);
            }
            self.init()?;
            if let Some(entry) = self.index.entries.get_mut(&key) {
                entry.last_access = entry.last_access.max(now());
            }
            self.save()?;
        }
        Ok(())
    }
    fn remove(&mut self, key: &str) -> Result<()> {
        if self.pinned(key) {
            return Err("画廊图片仍在使用。".into());
        }
        let file = self.root.join(format!("{key}.image"));
        checked_file(&file)?;
        match fs::remove_file(file) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        self.index.entries.remove(key);
        self.handoff.remove(key);
        Ok(())
    }
    fn prune(&mut self, time: u64, reserve: u64) -> Result<()> {
        let room = self.make_room(time, reserve, CacheKind::Thumbnail)?;
        if !room.available {
            return Err("画廊缓存空间不足，正在使用的图片已保留。".into());
        }
        if room.deletion_failed {
            return Err("部分画廊缓存暂时无法删除，将在下次检查重试。".into());
        }
        Ok(())
    }
    fn make_room(&mut self, time: u64, reserve: u64, incoming: CacheKind) -> Result<CacheRoom> {
        self.init()?;
        let initial_entries = self.index.entries.len();
        let mut total = 0u64;
        let mut controls = 0u64;
        let mut regular = 0u64;
        let mut failed = false;
        let mut files = HashSet::new();
        let mut candidates = Vec::new();
        let mut temporaries = Vec::new();
        // Finish validating the directory before deleting anything. Actual file sizes,
        // foreign files and undeletable temporaries all consume the global budget.
        for row in fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let row = row.map_err(|e| e.to_string())?;
            let name = row.file_name().to_string_lossy().into_owned();
            let path = row.path();
            if checked_file(&path).is_err() {
                return Err("画廊缓存包含非普通文件，已停止清理。".into());
            }
            let size = fs::metadata(&path).map_err(|e| e.to_string())?.len();
            if matches!(
                name.as_str(),
                "index.json"
                    | "pixiv-gallery.txt"
                    | "discovery.json"
                    | "discovery.backup.json"
                    | "recent.json"
                    | "recent.backup.json"
                    | "refill.json"
                    | "refill.backup.json"
            ) {
                controls = controls.saturating_add(size);
                continue;
            }
            total = total.saturating_add(size);
            let key = name.strip_suffix(".image").filter(|key| valid_key(key));
            if let Some(key) = key {
                files.insert(key.to_owned());
                let entry = self.index.entries.get(key);
                let kind = entry.and_then(|e| e.kind).unwrap_or(CacheKind::Regular);
                if kind == CacheKind::Regular {
                    regular = regular.saturating_add(size);
                }
                if !self.pinned(key) {
                    let expired =
                        entry.is_none_or(|e| time.saturating_sub(e.last_access) > kind.retention());
                    candidates.push((
                        entry.map_or(0, |e| e.last_access),
                        key.to_owned(),
                        size,
                        kind,
                        expired,
                    ));
                }
            }
            let temporary = name
                .strip_prefix(".write-")
                .and_then(|name| name.strip_suffix(".tmp"))
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok());
            if temporary {
                temporaries.push((path, size));
            }
        }
        total = total.saturating_add(controls.saturating_add(INDEX_LIMIT).max(CONTROL_RESERVE));
        let pinned: HashSet<_> = self.leases.values().cloned().collect();
        self.index
            .entries
            .retain(|key, _| files.contains(key) || pinned.contains(key));
        for (path, size) in temporaries {
            if fs::remove_file(path).is_ok() {
                total = total.saturating_sub(size);
            } else {
                failed = true;
            }
        }
        candidates.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
        let regular_reserve = if incoming == CacheKind::Regular {
            reserve
        } else {
            0
        };
        // Each pass visits LRU order. The floor is a preference, never a reservation
        // of empty disk space, and the final pass prevents thumbnail starvation.
        // Include the verified incoming regular when protecting the resulting floor.
        for pass in 0..5 {
            if pass == 2
                && incoming == CacheKind::Regular
                && regular.saturating_add(regular_reserve) > REGULAR_BUDGET
            {
                break;
            }
            for (_, key, size, kind, expired) in &candidates {
                if !files.contains(key) {
                    continue;
                }
                let global_full = total.saturating_add(reserve) > self.budget;
                let selected = match pass {
                    0 => *expired,
                    1 => {
                        *kind == CacheKind::Regular
                            && regular.saturating_add(regular_reserve) > REGULAR_BUDGET
                    }
                    2 => {
                        global_full
                            && *kind == CacheKind::Regular
                            && regular
                                .saturating_add(regular_reserve)
                                .saturating_sub(*size)
                                >= REGULAR_FLOOR
                    }
                    3 => global_full && *kind == CacheKind::Thumbnail,
                    _ => global_full && *kind == CacheKind::Regular,
                };
                if !selected {
                    continue;
                }
                // Do not retry a Windows sharing violation multiple times in one scan.
                files.remove(key);
                if self.remove(key).is_ok() {
                    total = total.saturating_sub(*size);
                    if *kind == CacheKind::Regular {
                        regular = regular.saturating_sub(*size);
                    }
                } else {
                    failed = true;
                }
            }
        }
        // Persist removals even when there is still insufficient room or deletion failed.
        if self.index.entries.len() != initial_entries {
            self.save()?;
        }
        Ok(CacheRoom {
            available: total.saturating_add(reserve) <= self.budget
                && (incoming != CacheKind::Regular
                    || regular.saturating_add(regular_reserve) <= REGULAR_BUDGET),
            deletion_failed: failed,
        })
    }
    fn daily(&mut self, time: u64) -> Result<u64> {
        self.init()?;
        let elapsed = time.saturating_sub(self.index.last_check);
        if self.index.last_check == 0 || elapsed >= DAY {
            self.prune(time, 0)?;
            self.index.last_check = time;
            self.save()?;
            return Ok(DAY);
        }
        Ok(DAY - elapsed)
    }
    fn list(&mut self) -> Result<Vec<String>> {
        self.init()?;
        let file = self.root.join("pixiv-gallery.txt");
        checked_file(&file)?;
        storage::read_bounded(&file, LIST_LIMIT as u64)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
            .and_then(|s| parse_list(&s).ok())
            .ok_or("没有本地作品列表。".into())
    }
    fn key(work: &Artwork, regular: bool) -> String {
        format!(
            "{:x}",
            Sha256::digest(format!(
                "{}:{}:{}",
                work.id,
                regular,
                if regular { &work.regular } else { &work.small }
            ))
        )
    }
    fn bytes(&self, key: &str) -> Result<Vec<u8>> {
        let entry = self
            .transient
            .get(key)
            .or_else(|| self.index.entries.get(key))
            .ok_or("图片缓存不存在。")?;
        let bytes = if self.transient.contains_key(key) {
            self.handoff.get(key).cloned().ok_or("临时预览已释放。")?
        } else {
            let file = self.root.join(format!("{key}.image"));
            checked_file(&file)?;
            storage::read_bounded(&file, IMAGE_LIMIT as u64)?
        };
        if bytes.len() as u64 != entry.bytes
            || format!("{:x}", Sha256::digest(&bytes)) != entry.sha256
        {
            return Err("画廊缓存校验失败。".into());
        }
        Ok(bytes)
    }
    fn lease(&mut self, work: &Artwork, key: &str) -> Result<Image> {
        if self.leases.len() >= 32 {
            return Err("画廊同时使用的图片过多。".into());
        }
        let entry = self
            .transient
            .get_mut(key)
            .or_else(|| self.index.entries.get_mut(key))
            .ok_or("图片缓存不存在。")?;
        entry.last_access = entry.last_access.max(now());
        let (width, height) = (entry.width, entry.height);
        self.save()?;
        let lease = uuid::Uuid::new_v4().to_string();
        self.leases.insert(lease.clone(), key.into());
        Ok(Image {
            id: work.id.clone(),
            title: work.title.clone(),
            artist: work.artist.clone(),
            key: key.into(),
            lease,
            width,
            height,
        })
    }
    fn hit(&mut self, id: &str, regular: bool) -> Result<Option<Image>> {
        let started = Instant::now();
        self.init()?;
        let Some(work) = self.index.works.get(id).cloned() else {
            self.timing(
                "gallery.cache.miss",
                started.elapsed(),
                serde_json::json!({"code": u8::from(regular)}),
            );
            return Ok(None);
        };
        let key = Self::key(&work, regular);
        let bytes = match self.bytes(&key) {
            Ok(bytes) => bytes,
            Err(_) => {
                if !regular {
                    self.invalidate_pending(id)?;
                }
                self.timing(
                    "gallery.cache.miss",
                    started.elapsed(),
                    serde_json::json!({"code": u8::from(regular)}),
                );
                return Ok(None);
            }
        };
        let image = self.lease(&work, &key)?;
        self.timing(
            "gallery.cache.hit",
            started.elapsed(),
            serde_json::json!({"bytes": bytes.len(), "code": u8::from(regular)}),
        );
        self.remember(&key, bytes);
        Ok(Some(image))
    }
    fn put(&mut self, work: Artwork, regular: bool, bytes: Vec<u8>, mime: &str) -> Result<Image> {
        self.init()?;
        if bytes.len() > IMAGE_LIMIT {
            return Err("画廊图片过大。".into());
        }
        let key = Self::key(&work, regular);
        if self.pinned(&key) {
            return self.lease(&work, &key);
        }
        let decoding = Instant::now();
        let format = image::guess_format(&bytes).map_err(|_| "图片格式无效。")?;
        let expected = match format {
            image::ImageFormat::Jpeg => "image/jpeg",
            image::ImageFormat::Png => "image/png",
            image::ImageFormat::WebP => "image/webp",
            _ => return Err("图片格式不支持。".into()),
        };
        if mime.split(';').next().unwrap_or("").trim() != expected {
            return Err("图片类型与内容不符。".into());
        }
        let mut reader = image::ImageReader::with_format(std::io::Cursor::new(&bytes), format);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(64 * 1024 * 1024);
        reader.limits(limits);
        let decoded = reader.decode().map_err(|_| "图片损坏或尺寸过大。")?;
        let (width, height) = (decoded.width(), decoded.height());
        drop(decoded);
        self.timing(
            "gallery.decode",
            decoding.elapsed(),
            serde_json::json!({"bytes": bytes.len(), "width": width, "height": height}),
        );
        let kind = CacheKind::from_regular(regular);
        let room = self.make_room(now(), bytes.len() as u64, kind)?;
        let entry = Entry {
            bytes: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            mime: expected.into(),
            last_access: now(),
            width,
            height,
            kind: Some(kind),
        };
        if room.available {
            let file = self.root.join(format!("{key}.image"));
            checked_file(&file)?;
            storage::atomic_write(&file, &bytes)?;
            self.index.entries.insert(key.clone(), entry);
        } else if regular {
            // Disk-backed handoffs can be re-read safely. Reclaim only those optional
            // copies, never another transient preview's sole authenticated bytes.
            self.handoff
                .retain(|key, _| self.transient.contains_key(key));
            let used: usize = self.handoff.values().map(Vec::len).sum();
            if used.saturating_add(bytes.len()) > IMAGE_LIMIT {
                return Err("画廊临时预览空间不足，请关闭其他大图后重试。".into());
            }
            self.transient.insert(key.clone(), entry);
        } else {
            return Err("画廊缓存空间不足，正在使用的图片已保留。".into());
        }
        if self.index.works.len() >= 1000 && !self.index.works.contains_key(&work.id) {
            if let Some(old) = self
                .index
                .works
                .values()
                .min_by_key(|w| w.fetched)
                .map(|w| w.id.clone())
            {
                self.index.works.remove(&old);
            }
        }
        self.index.works.insert(work.id.clone(), work.clone());
        let image = match self.lease(&work, &key) {
            Ok(image) => image,
            Err(error) => {
                self.transient.remove(&key);
                return Err(error);
            }
        };
        self.remember(&key, bytes);
        Ok(image)
    }
}
struct Task {
    token: CancellationToken,
    active: bool,
    created: std::time::Instant,
}
type Tasks = Arc<Mutex<HashMap<String, Task>>>;
struct Request {
    id: String,
    token: CancellationToken,
    tasks: Tasks,
}
impl Drop for Request {
    fn drop(&mut self) {
        self.tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}
#[derive(Clone)]
pub struct Service {
    client: Option<Client>,
    disk: Arc<Mutex<Disk>>,
    downloads: Arc<Semaphore>,
    discovery_gate: Arc<AsyncMutex<()>>,
    refill_gate: Arc<AsyncMutex<()>>,
    image_priority: Arc<AsyncRwLock<()>>,
    refill_task: Arc<Mutex<Option<String>>>,
    sources: Arc<[AsyncMutex<()>; 32]>,
    rate: Arc<AsyncMutex<tokio::time::Instant>>,
    blocked: Arc<Mutex<Option<tokio::time::Instant>>>,
    tasks: Tasks,
    stop: CancellationToken,
    timeout: Duration,
    spacing: Duration,
    #[cfg(test)]
    api_base: String,
    #[cfg(test)]
    list_url: String,
}
impl Service {
    fn client_builder() -> reqwest::ClientBuilder {
        Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(35))
            .user_agent(concat!(
                "CastoriceWish/",
                env!("CARGO_PKG_VERSION"),
                " Pixiv gallery (anonymous)"
            ))
    }
    pub fn new(data: &Path) -> Self {
        Self {
            client: Self::client_builder().build().ok(),
            disk: Arc::new(Mutex::new(Disk {
                root: data.join("gallery-cache"),
                initialized: false,
                index: Index::default(),
                leases: HashMap::new(),
                handoff: HashMap::new(),
                transient: HashMap::new(),
                budget: BUDGET,
            })),
            downloads: Arc::new(Semaphore::new(2)),
            discovery_gate: Arc::new(AsyncMutex::new(())),
            refill_gate: Arc::new(AsyncMutex::new(())),
            image_priority: Arc::new(AsyncRwLock::new(())),
            refill_task: Arc::new(Mutex::new(None)),
            sources: Arc::new(std::array::from_fn(|_| AsyncMutex::new(()))),
            rate: Arc::new(AsyncMutex::new(tokio::time::Instant::now())),
            blocked: Arc::new(Mutex::new(None)),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            stop: CancellationToken::new(),
            timeout: Duration::from_secs(35),
            spacing: Duration::from_secs(1),
            #[cfg(test)]
            api_base: "https://www.pixiv.net".into(),
            #[cfg(test)]
            list_url: LIST_URL.into(),
        }
    }
    fn api_url(&self, id: &str) -> String {
        #[cfg(test)]
        let base = &self.api_base;
        #[cfg(not(test))]
        let base = "https://www.pixiv.net";
        format!("{base}/ajax/illust/{id}")
    }
    fn begin(&self, id: &str) -> Result<Request> {
        uuid::Uuid::parse_str(id).map_err(|_| "画廊请求标识无效。")?;
        if self.stop.is_cancelled() {
            return Err("画廊已停止。".into());
        }
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if tasks.values().filter(|t| t.active).count() >= 12 {
            return Err("画廊请求过多，请稍后重试。".into());
        }
        let task = tasks.entry(id.into()).or_insert_with(|| Task {
            token: CancellationToken::new(),
            active: false,
            created: std::time::Instant::now(),
        });
        if task.active || task.token.is_cancelled() {
            return Err("画廊请求已取消。".into());
        }
        task.active = true;
        Ok(Request {
            id: id.into(),
            token: task.token.clone(),
            tasks: self.tasks.clone(),
        })
    }
    pub fn cancel(&self, id: &str) {
        if uuid::Uuid::parse_str(id).is_err() {
            return;
        }
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if tasks.len() >= 128 {
            if let Some(old) = tasks
                .iter()
                .filter(|(_, t)| !t.active)
                .min_by_key(|(_, t)| t.created)
                .map(|(id, _)| id.clone())
            {
                tasks.remove(&old);
            }
        }
        tasks
            .entry(id.into())
            .or_insert_with(|| Task {
                token: CancellationToken::new(),
                active: false,
                created: std::time::Instant::now(),
            })
            .token
            .cancel();
    }
    pub fn stop(&self) {
        self.stop.cancel();
    }
    async fn disk<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Disk) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let disk = self.disk.clone();
        tokio::task::spawn_blocking(move || {
            operation(&mut disk.lock().unwrap_or_else(|e| e.into_inner()))
        })
        .await
        .map_err(|_| "画廊缓存任务失败。".to_owned())?
    }
    pub async fn shutdown(&self) -> Result<()> {
        self.stop();
        self.disk(|disk| {
            let leases: Vec<_> = disk.leases.keys().cloned().collect();
            for lease in leases {
                let _ = disk.release(&lease);
            }
            Ok(())
        })
        .await
    }
    pub async fn maintenance(&self) {
        loop {
            if self.stop.is_cancelled() {
                break;
            }
            let stop = self.stop.clone();
            let wait = self
                .disk(move |disk| {
                    if stop.is_cancelled() {
                        Ok(DAY)
                    } else {
                        disk.daily(now())
                    }
                })
                .await
                .unwrap_or(3600);
            tokio::select! { _ = self.stop.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(wait)) => {} }
        }
    }
    async fn get(&self, url: &str, pixiv: bool, maximum: usize) -> Result<(Vec<u8>, String)> {
        let client = self.client.as_ref().ok_or("画廊网络服务不可用。")?;
        let _permit = self.downloads.acquire().await.map_err(|_| "画廊已停止。")?;
        for attempt in 0..2 {
            if pixiv
                && self
                    .blocked
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some_and(|until| until > tokio::time::Instant::now())
            {
                return Err("Pixiv 暂时限制访问，请稍后重试。".into());
            }
            if pixiv {
                let mut next = self.rate.lock().await;
                tokio::time::sleep_until(*next).await;
                *next = tokio::time::Instant::now() + self.spacing;
            }
            if pixiv
                && self
                    .blocked
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some_and(|until| until > tokio::time::Instant::now())
            {
                return Err("Pixiv 暂时限制访问，请稍后重试。".into());
            }
            let transfer = async {
                let mut request = client
                    .get(url)
                    .timeout(self.timeout)
                    .header("Accept", "*/*");
                if pixiv {
                    request = request.header("Referer", "https://www.pixiv.net/");
                }
                let mut response = request
                    .send()
                    .await
                    .map_err(|_| (true, "画廊网络请求超时或连接失败。".to_owned()))?;
                let status = response.status();
                if status == StatusCode::TOO_MANY_REQUESTS && pixiv {
                    let retry = response
                        .headers()
                        .get("retry-after")
                        .and_then(|h| h.to_str().ok())
                        .and_then(|s| {
                            s.parse::<u64>().ok().or_else(|| {
                                chrono::DateTime::parse_from_rfc2822(s)
                                    .ok()
                                    .map(|t| (t.timestamp().max(0) as u64).saturating_sub(now()))
                            })
                        })
                        .unwrap_or(60)
                        .max(60);
                    *self.blocked.lock().unwrap_or_else(|e| e.into_inner()) =
                        tokio::time::Instant::now().checked_add(Duration::from_secs(retry));
                }
                if status != StatusCode::OK {
                    return Err((
                        status.is_server_error(),
                        format!("画廊服务器返回 HTTP {}。", status.as_u16()),
                    ));
                }
                if response
                    .headers()
                    .get("cf-mitigated")
                    .is_some_and(|v| v == "challenge")
                {
                    return Err((false, "Pixiv 要求访问验证，已停止请求。".into()));
                }
                let mime = response
                    .headers()
                    .get("content-type")
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                if response
                    .content_length()
                    .is_some_and(|length| length > maximum as u64)
                {
                    return Err((false, "画廊响应过大。".into()));
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| (true, "画廊下载中断或超时。".to_owned()))?
                {
                    if bytes.len() + chunk.len() > maximum {
                        return Err((false, "画廊响应过大。".into()));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok((bytes, mime))
            }
            .await;
            match transfer {
                Ok(value) => return Ok(value),
                Err((true, _)) if attempt == 0 => {
                    tokio::time::sleep(Duration::from_millis(600)).await
                }
                Err((_, error)) => return Err(error),
            }
        }
        unreachable!()
    }
    pub async fn list(&self, task_id: &str, refresh: bool) -> Result<List> {
        let request = self.begin(task_id)?;
        let work = async {
            if !refresh {
                return self.disk(|disk| disk.gallery_list("local")).await;
            }
            #[cfg(test)]
            let list_url = &self.list_url;
            #[cfg(not(test))]
            let list_url = LIST_URL;
            if let Ok((bytes, _)) = self.get(list_url, false, LIST_LIMIT).await {
                if let Ok(ids) = std::str::from_utf8(&bytes)
                    .map_err(|_| "列表编码无效。".to_owned())
                    .and_then(parse_list)
                {
                    let saved = ids.clone();
                    let stop = self.stop.clone();
                    let token = request.token.clone();
                    self.disk(move |disk| {
                        if stop.is_cancelled() || token.is_cancelled() {
                            return Err("画廊已停止。".into());
                        }
                        disk.init()?;
                        let file = disk.root.join("pixiv-gallery.txt");
                        checked_file(&file)?;
                        storage::atomic_write(&file, saved.join("\n").as_bytes())
                    })
                    .await?;
                    return self.disk(|disk| disk.gallery_list("remote")).await;
                }
            }
            self.disk(|disk| disk.gallery_list("local")).await
        };
        tokio::select! { biased; _ = self.stop.cancelled() => Err("画廊已停止。".into()), _ = request.token.cancelled() => Err("画廊请求已取消。".into()), result = work => result }
    }
    pub async fn resolve(&self, id: &str, regular: bool, task_id: &str) -> Result<Image> {
        self.resolve_mode(id, regular, task_id, false).await
    }
    pub async fn resolve_cached(&self, id: &str, regular: bool, task_id: &str) -> Result<Image> {
        self.resolve_mode(id, regular, task_id, true).await
    }
    async fn resolve_mode(
        &self,
        id: &str,
        regular: bool,
        task_id: &str,
        cached_only: bool,
    ) -> Result<Image> {
        if let Some(task) = self
            .refill_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            self.cancel(task);
        }
        let _priority = tokio::select! { biased; _ = self.stop.cancelled() => return Err("画廊已停止。".into()), guard = self.image_priority.read() => guard };
        let result = self.resolve_image(id, regular, task_id, cached_only).await;
        // Transient network errors and anonymous access restrictions are not evidence of deletion.
        let unavailable = result.as_ref().err().is_some_and(|error| {
            error == "画廊服务器返回 HTTP 404。" || error == "画廊服务器返回 HTTP 410。"
        });
        if unavailable || result.is_ok() {
            let id = id.to_owned();
            let _ = self
                .disk(move |disk| disk.candidate_status(&id, unavailable))
                .await;
        }
        result
    }
    async fn resolve_image(
        &self,
        id: &str,
        regular: bool,
        task_id: &str,
        cached_only: bool,
    ) -> Result<Image> {
        if !valid_id(id) {
            return Err("作品 ID 无效。".into());
        }
        let request = self.begin(task_id)?;
        self.resolve_request(id, regular, &request, cached_only)
            .await
    }
    async fn resolve_request(
        &self,
        id: &str,
        regular: bool,
        request: &Request,
        cached_only: bool,
    ) -> Result<Image> {
        let digest = Sha256::digest(id.as_bytes());
        let _source = tokio::select! { biased; _ = self.stop.cancelled() => return Err("画廊已停止。".into()), _ = request.token.cancelled() => return Err("画廊请求已取消。".into()), guard = self.sources[digest[0] as usize % self.sources.len()].lock() => guard };
        // Disk futures are awaited even on cancel: late leases are explicitly released below.
        let stop = self.stop.clone();
        let token = request.token.clone();
        let owned_id = id.to_owned();
        let hit = self
            .disk(move |disk| {
                if stop.is_cancelled() || token.is_cancelled() {
                    return Err("画廊请求已取消。".into());
                }
                disk.hit(&owned_id, regular)
            })
            .await?;
        if let Some(hit) = hit {
            return self.finish(hit, request).await;
        }
        if cached_only {
            return Err("图片缓存不存在或校验失败。".into());
        }
        let work = async {
            let id_owned = id.to_owned();
            let existing = self
                .disk(move |disk| {
                    disk.init()?;
                    Ok(disk
                        .index
                        .works
                        .get(&id_owned)
                        .filter(|w| now().saturating_sub(w.fetched) < DAY)
                        .cloned())
                })
                .await?;
            let work = if let Some(work) = existing {
                work
            } else {
                let (metadata, mime) = self.get(&self.api_url(id), true, 512 * 1024).await?;
                if !mime.starts_with("application/json") {
                    return Err("Pixiv 未返回公开作品信息。".into());
                }
                let body = public_body(&metadata)?;
                if body["xRestrict"] != 0 || !matches!(body["illustType"].as_u64(), Some(0 | 1)) {
                    return Err("此作品不支持公开静态预览。".into());
                }
                let (pages, mime) = self
                    .get(&format!("{}/pages", self.api_url(id)), true, 512 * 1024)
                    .await?;
                if !mime.starts_with("application/json") {
                    return Err("Pixiv 未返回公开图片信息。".into());
                }
                artwork(id, &metadata, &pages)?
            };
            let downloading = Instant::now();
            let (bytes, mime) = self
                .get(
                    if regular { &work.regular } else { &work.small },
                    true,
                    IMAGE_LIMIT,
                )
                .await?;
            Ok::<_, String>((work, bytes, mime, downloading.elapsed()))
        };
        let (work, bytes, mime, download_time) = tokio::select! { biased; _ = self.stop.cancelled() => return Err("画廊已停止。".into()), _ = request.token.cancelled() => return Err("画廊请求已取消。".into()), result = work => result? };
        let stop = self.stop.clone();
        let token = request.token.clone();
        let image = self
            .disk(move |disk| {
                if stop.is_cancelled() || token.is_cancelled() {
                    return Err("画廊请求已取消。".into());
                }
                disk.timing(
                    "gallery.download",
                    download_time,
                    serde_json::json!({"bytes": bytes.len(), "code": u8::from(regular)}),
                );
                disk.put(work, regular, bytes, &mime)
            })
            .await?;
        self.finish(image, request).await
    }
    async fn finish(&self, image: Image, request: &Request) -> Result<Image> {
        if self.stop.is_cancelled() || request.token.is_cancelled() {
            self.release(image.lease).await?;
            return Err("画廊请求已取消。".into());
        }
        Ok(image)
    }
    pub async fn release(&self, lease: String) -> Result<()> {
        self.disk(move |disk| disk.release(&lease)).await
    }
    pub async fn serve(
        &self,
        request: tauri::http::Request<Vec<u8>>,
    ) -> tauri::http::Response<Vec<u8>> {
        let key = request
            .uri()
            .path()
            .strip_prefix('/')
            .unwrap_or("")
            .to_owned();
        let valid = request.method() == tauri::http::Method::GET
            && matches!(
                request.uri().host(),
                Some("localhost" | "cw-gallery.localhost")
            )
            && request.uri().query().is_none()
            && valid_key(&key);
        let result = if valid {
            self.disk(move |disk| {
                let started = Instant::now();
                disk.init()?;
                if !disk.pinned(&key) {
                    return Err("画廊图片未被使用。".into());
                }
                // Serve the exact authenticated snapshot from hit/put once. External
                // disk mutation cannot change these bytes. Later reads recheck SHA.
                let transient = disk.transient.contains_key(&key);
                if !transient {
                    checked_file(&disk.root.join(format!("{key}.image")))?;
                }
                let prepared = if transient {
                    None
                } else {
                    disk.handoff.remove(&key)
                };
                let reused = prepared.is_some();
                let bytes = match prepared {
                    Some(bytes) => bytes,
                    None => disk.bytes(&key)?,
                };
                let mime = disk
                    .transient
                    .get(&key)
                    .or_else(|| disk.index.entries.get(&key))
                    .ok_or("图片缓存不存在。")?
                    .mime
                    .clone();
                disk.timing(
                    "gallery.serve",
                    started.elapsed(),
                    serde_json::json!({"bytes": bytes.len(), "present": u8::from(reused)}),
                );
                Ok((bytes, mime))
            })
            .await
        } else {
            Err("无效画廊请求。".into())
        };
        match result {
            Ok((bytes, mime)) => tauri::http::Response::builder()
                .header("Content-Type", mime)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(bytes)
                .unwrap(),
            Err(_) => tauri::http::Response::builder()
                .status(404)
                .body(Vec::new())
                .unwrap(),
        }
    }
}

#[cfg(test)]
#[path = "pixiv_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "pixiv_cache_tests.rs"]
mod cache_tests;
