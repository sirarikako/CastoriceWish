//! Persistent remote image cache, independent of archives and WebView caches.
use crate::official_images::{Item, Service};
use reqwest::{redirect::Policy, Client};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};
use tokio::sync::{Mutex, Semaphore};
use url::Url;

type Result<T> = std::result::Result<T, String>;
const MAX_BYTES: usize = 10 * 1024 * 1024;
const THUMB_EDGE: u32 = 256;
const THUMB_DIRECTORY: &str = "thumbnails-v1";
const THUMB_BUDGET: u64 = 32 * 1024 * 1024;

// Only known full-art light cones are transformed. Custom avatars and Genshin stay intact.
fn light_cone(url: &Url) -> bool {
    url.host_str() == Some("enka.network")
        && url.query().is_none()
        && url.fragment().is_none()
        && url
            .path()
            .strip_prefix("/ui/hsr/SpriteOutput/LightConeMaxFigures/")
            .and_then(|s| s.strip_suffix(".png"))
            .is_some_and(|id| id.len() == 5 && id.bytes().all(|b| b.is_ascii_digit()))
}
fn thumbnail_key(source: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("cw-thumb:png:fit:256:lanczos3:v1\n{source}"))
    )
}

pub struct Cache {
    client: Client,
    downloads: Semaphore,
    transforms: Semaphore,
    // Fixed stripes merge same-source work without a growing map of remote URLs.
    sources: [Mutex<()>; 32],
    official: Service,
    items: [Mutex<()>; 32],
    failures: Mutex<std::collections::HashMap<String, std::time::Instant>>,
}
impl Cache {
    pub fn new() -> Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(30))
                .user_agent("CastoriceWish image cache")
                .build()
                .map_err(|_| "无法初始化图片下载。")?,
            downloads: Semaphore::new(6),
            transforms: Semaphore::new(2),
            sources: std::array::from_fn(|_| Mutex::new(())),
            official: Service::new()?,
            items: std::array::from_fn(|_| Mutex::new(())),
            failures: Mutex::new(std::collections::HashMap::new()),
        })
    }

    pub async fn resolve(&self, directory: &Path, source: &str, repair: bool) -> Result<String> {
        if source.starts_with("cw-item:") {
            return self.resolve_item(directory, source, repair).await;
        }
        self.resolve_primary(directory, source, repair).await
    }

    async fn resolve_item(&self, directory: &Path, source: &str, repair: bool) -> Result<String> {
        let item = Item::parse(source)?;
        let digest = Sha256::digest(source.as_bytes());
        let key = format!("{digest:x}");
        let _item = self.items[digest[0] as usize % self.items.len()]
            .lock()
            .await;
        tokio::fs::create_dir_all(directory)
            .await
            .map_err(|_| "无法创建图片缓存。")?;
        checked_directory(directory)?;
        let file = directory.join(format!("{key}.image"));
        if !repair {
            if cached_exists(&file)? {
                return Ok(key);
            }
            // Hash aliases read existing images in place; never contact retired sources.
            static LEGACY: std::sync::OnceLock<std::collections::BTreeMap<String, String>> =
                std::sync::OnceLock::new();
            let aliases = LEGACY.get_or_init(|| {
                serde_json::from_str(include_str!("legacy_image_keys.json"))
                    .expect("checked legacy image keys")
            });
            if let Some(old) = aliases.get(source) {
                if cached_exists(&directory.join(format!("{old}.image")))? {
                    return Ok(old.clone());
                }
            }
        }
        {
            let mut failures = self.failures.lock().await;
            failures.retain(|_, time| time.elapsed() < Duration::from_secs(600));
            if failures.contains_key(source) {
                return Err("物品图片暂不可用，请稍后重试。".into());
            }
        }
        // Source snapshots stay separate; an international supplement cannot replace CN entries.
        let mut attempted_urls = std::collections::HashSet::new();
        for global in [false, true] {
            for refresh in [false, true] {
                let candidates = if refresh {
                    self.official
                        .refresh_after_failure(directory, &item, global)
                        .await
                } else {
                    self.official.candidates(directory, &item, global).await
                };
                if candidates.is_empty() {
                    break;
                }
                for url in candidates {
                    // An unchanged or throttled directory must not redownload a bad URL.
                    if !attempted_urls.insert(url.clone()) {
                        continue;
                    }
                    let Ok(url) = Url::parse(&url) else { continue };
                    if let Ok(bytes) = self.download(url, Duration::from_secs(8)).await {
                        let checked = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
                            if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                                return Err("官方图片格式异常。".into());
                            }
                            let mut reader = image::ImageReader::with_format(
                                std::io::Cursor::new(&bytes),
                                image::ImageFormat::Png,
                            );
                            let mut limits = image::Limits::default();
                            limits.max_image_width = Some(4096);
                            limits.max_image_height = Some(4096);
                            limits.max_alloc = Some(64 * 1024 * 1024);
                            reader.limits(limits);
                            reader.decode().map_err(|_| "官方图片像素损坏。")?;
                            Ok(bytes)
                        })
                        .await;
                        if let Ok(Ok(bytes)) = checked {
                            checked_directory(directory)?;
                            checked_file(&file)?;
                            crate::storage::atomic_write(&file, &bytes)?;
                            return Ok(key);
                        }
                    }
                }
            }
        }
        self.failures
            .lock()
            .await
            .insert(source.to_owned(), std::time::Instant::now());
        Err("两个官方来源均未提供可用图片。".into())
    }

    async fn resolve_primary(
        &self,
        directory: &Path,
        source: &str,
        repair: bool,
    ) -> Result<String> {
        let url = Url::parse(source).map_err(|_| "图片链接无效。")?;
        let local_test = cfg!(test)
            && url.scheme() == "http"
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
        if !(url.scheme() == "https" || local_test)
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || source.len() > 4000
            || source.to_lowercase().contains("authkey")
            || url
                .query_pairs()
                .any(|(key, _)| key.to_lowercase().contains("authkey"))
        {
            return Err("图片必须使用没有授权信息的 HTTPS 链接。".into());
        }
        let digest = Sha256::digest(source.as_bytes());
        let key = format!("{digest:x}");
        let _source = self.sources[digest[0] as usize % self.sources.len()]
            .lock()
            .await;
        tokio::fs::create_dir_all(directory)
            .await
            .map_err(|_| "无法创建图片缓存。")?;
        checked_directory(directory)?;
        let filename = directory.join(format!("{key}.image"));
        let thumbnail = light_cone(&url).then(|| thumbnail_key(source));
        if let Some(ref thumb_key) = thumbnail {
            let folder = directory.join(THUMB_DIRECTORY);
            tokio::fs::create_dir_all(&folder)
                .await
                .map_err(|_| "无法创建缩略图缓存。")?;
            checked_directory(&folder)?;
            let thumb = folder.join(format!("{thumb_key}.image"));
            if !repair && cached_thumbnail_exists(&thumb)? {
                return Ok(thumb_key.clone());
            }
            // Repair derivative pixels from the preserved original, including while offline.
            if let Some(bytes) = read_cached(&filename)? {
                if self.thumbnail(&folder, thumb_key, bytes).await.is_ok() {
                    return Ok(thumb_key.clone());
                }
            }
        }
        if thumbnail.is_none() && !repair && cached_exists(&filename)? {
            return Ok(key);
        }
        let bytes = self.download(url, Duration::from_secs(30)).await?;
        checked_directory(directory)?;
        checked_file(&filename)?;
        crate::storage::atomic_write(&filename, &bytes)?;
        if let Some(thumb_key) = thumbnail {
            self.thumbnail(&directory.join(THUMB_DIRECTORY), &thumb_key, bytes)
                .await?;
            Ok(thumb_key)
        } else {
            Ok(key)
        }
    }

    async fn download(&self, url: Url, timeout: Duration) -> Result<Vec<u8>> {
        let _permit = self
            .downloads
            .acquire()
            .await
            .map_err(|_| "图片下载已结束。")?;
        let mut response = self
            .client
            .get(url)
            .timeout(timeout)
            .send()
            .await
            .map_err(|_| "图片下载失败，请稍后重试。")?;
        if !response.status().is_success() {
            return Err("图片服务器未返回有效图片。".into());
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_BYTES as u64)
        {
            return Err("图片超过 10 MiB。".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "图片下载中断。")? {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err("图片超过 10 MiB。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        image_mime(&bytes)?;
        Ok(bytes)
    }

    async fn thumbnail(&self, folder: &Path, key: &str, bytes: Vec<u8>) -> Result<()> {
        let _permit = self
            .transforms
            .acquire()
            .await
            .map_err(|_| "缩略图处理已结束。")?;
        let folder = folder.to_owned();
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut reader = image::ImageReader::with_format(
                std::io::Cursor::new(bytes),
                image::ImageFormat::Png,
            );
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(4096);
            limits.max_image_height = Some(4096);
            limits.max_alloc = Some(64 * 1024 * 1024);
            reader.limits(limits);
            let original = reader.decode().map_err(|_| "光锥原图损坏或尺寸过大。")?;
            let thumb = original.resize(
                THUMB_EDGE,
                THUMB_EDGE,
                image::imageops::FilterType::Lanczos3,
            );
            let mut encoded = std::io::Cursor::new(Vec::new());
            thumb
                .write_to(&mut encoded, image::ImageFormat::Png)
                .map_err(|_| "无法编码缩略图。")?;
            checked_directory(&folder)?;
            let file = folder.join(format!("{key}.image"));
            checked_file(&file)?;
            crate::storage::atomic_write(&file, encoded.get_ref())?;
            prune_thumbnails(&folder, &file)?;
            Ok(())
        })
        .await
        .map_err(|_| "缩略图处理失败。")?
    }
}

fn cached_thumbnail_exists(file: &Path) -> Result<bool> {
    use std::io::Read;
    if !cached_exists(file)? {
        return Ok(false);
    }
    let mut header = [0; 24];
    if std::fs::File::open(file)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_err()
    {
        return Ok(false);
    }
    let width = u32::from_be_bytes(header[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(header[20..24].try_into().unwrap());
    Ok(header.starts_with(b"\x89PNG\r\n\x1a\n")
        && (1..=THUMB_EDGE).contains(&width)
        && (1..=THUMB_EDGE).contains(&height))
}

// Derivatives only: originals are never deleted. Oldest generated thumbnails are disposable.
fn prune_thumbnails(folder: &Path, keep: &Path) -> Result<()> {
    checked_directory(folder)?;
    let mut files = Vec::new();
    let mut total = 0;
    for entry in std::fs::read_dir(folder)
        .map_err(|_| "无法检查缩略图缓存。")?
        .flatten()
    {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.strip_suffix(".image").is_some_and(valid_key) {
            continue;
        }
        let metadata = std::fs::symlink_metadata(entry.path()).map_err(|_| "无法检查缩略图。")?;
        if !metadata.is_file() || !plain(&metadata) {
            continue;
        }
        total += metadata.len();
        files.push((
            metadata.modified().unwrap_or(std::time::UNIX_EPOCH),
            entry.path(),
            metadata.len(),
        ));
    }
    files.sort_by_key(|row| row.0);
    for (_, file, size) in files {
        if total <= THUMB_BUDGET {
            break;
        }
        if file != keep && std::fs::remove_file(&file).is_ok() {
            total -= size;
        }
    }
    Ok(())
}

fn valid_key(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn plain(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !metadata.file_type().is_symlink()
}
pub(crate) fn checked_directory(directory: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(directory).map_err(|_| "无法读取图片缓存目录。")?;
    if !metadata.is_dir() || !plain(&metadata) {
        return Err("图片缓存必须是普通目录。".into());
    }
    Ok(())
}
pub(crate) fn checked_file(filename: &Path) -> Result<()> {
    match std::fs::symlink_metadata(filename) {
        Ok(meta) if !meta.is_file() || !plain(&meta) => Err("图片缓存必须是普通文件。".into()),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err("无法检查图片缓存。".into())
        }
        _ => Ok(()),
    }
}
fn read_cached(filename: &Path) -> Result<Option<Vec<u8>>> {
    checked_file(filename)?;
    Ok(crate::storage::read_bounded(filename, MAX_BYTES as u64)
        .ok()
        .filter(|bytes| image_mime(bytes).is_ok()))
}
fn cached_exists(filename: &Path) -> Result<bool> {
    use std::io::Read;
    checked_file(filename)?;
    let Ok(file) = std::fs::File::open(filename) else {
        return Ok(false);
    };
    let size = file.metadata().map_err(|_| "无法检查图片大小。")?.len();
    if size == 0 || size > MAX_BYTES as u64 {
        return Ok(false);
    }
    // The protocol reads the full binary once. Resolving its key needs only size and signature.
    let mut header = Vec::with_capacity(12);
    file.take(12)
        .read_to_end(&mut header)
        .map_err(|_| "无法读取图片签名。")?;
    Ok(image_mime(&header).is_ok())
}
fn image_mime(bytes: &[u8]) -> Result<&'static str> {
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(&[255, 216, 255]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return Err("服务器返回的内容不是 PNG、JPEG、GIF 或 WebP 图片。".into());
    };
    Ok(mime)
}

/** No arbitrary paths, URL decoding, directory listings, network access or archive access. */
pub fn serve(
    directory: &Path,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let response = (|| -> Result<Vec<u8>> {
        let uri = request.uri();
        if request.method() != tauri::http::Method::GET
            || !matches!(uri.host(), Some("localhost" | "cw-image.localhost"))
            || uri.query().is_some_and(|query| {
                !query.strip_prefix("retry=").is_some_and(|value| {
                    !value.is_empty()
                        && value.len() <= 20
                        && value.bytes().all(|b| b.is_ascii_digit())
                })
            })
        {
            return Err("无效的图片请求。".into());
        }
        let key = uri.path().strip_prefix('/').ok_or("无效的图片摘要。")?;
        if !valid_key(key) {
            return Err("无效的图片摘要。".into());
        }
        checked_directory(directory)?;
        if let Some(bytes) = read_cached(&directory.join(format!("{key}.image")))? {
            return Ok(bytes);
        }
        let folder = directory.join(THUMB_DIRECTORY);
        checked_directory(&folder)?;
        read_cached(&folder.join(format!("{key}.image")))?.ok_or("图片缓存不存在或已损坏。".into())
    })();
    match response {
        Ok(bytes) => tauri::http::Response::builder()
            .header("Content-Type", image_mime(&bytes).unwrap())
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    fn offline_cache() -> Cache {
        let mut cache = Cache::new().unwrap();
        cache.client = Client::builder()
            .proxy(reqwest::Proxy::all("http://127.0.0.1:1").unwrap())
            .timeout(Duration::from_millis(200))
            .build()
            .unwrap();
        cache
    }
    fn full_art(seed: u8) -> Vec<u8> {
        let pixels =
            image::RgbaImage::from_fn(904, 1260, |x, y| image::Rgba([x as u8, y as u8, seed, 255]));
        let mut bytes = std::io::Cursor::new(Vec::new());
        pixels
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        bytes.into_inner()
    }
    #[test]
    fn transforms_only_canonical_light_cone_sources_and_keys_include_recipe() {
        for source in [
            "https://example.com/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png",
            "https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png?custom=1",
            "https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/../23024.png",
            "https://enka.network/ui/UI_EquipIcon_Sword_Dawn.png",
        ] {
            assert!(!light_cone(&Url::parse(source).unwrap()));
        }
        let source = "https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png";
        assert!(light_cone(&Url::parse(source).unwrap()));
        assert_ne!(
            thumbnail_key(source),
            format!("{:x}", Sha256::digest(source))
        );
    }
    #[tokio::test]
    async fn thumbnails_reuse_old_originals_merge_requests_restart_and_repair_offline() {
        let directory = tempfile::tempdir().unwrap();
        for (id, seed) in [(23001, 40), (23002, 80), (23024, 120)] {
            let source =
                format!("https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/{id}.png");
            let raw = directory
                .path()
                .join(format!("{:x}.image", Sha256::digest(source.as_bytes())));
            let bytes = full_art(seed);
            std::fs::write(&raw, &bytes).unwrap();
            let cache = offline_cache();
            let (a, b, c) = tokio::join!(
                cache.resolve(directory.path(), &source, false),
                cache.resolve(directory.path(), &source, false),
                cache.resolve(directory.path(), &source, false)
            );
            let key = a.unwrap();
            assert_eq!(b.unwrap(), key);
            assert_eq!(c.unwrap(), key);
            let file = directory
                .path()
                .join(THUMB_DIRECTORY)
                .join(format!("{key}.image"));
            let encoded = std::fs::read(&file).unwrap();
            let thumb = image::load_from_memory(&encoded).unwrap();
            assert_eq!((thumb.width(), thumb.height()), (184, 256));
            assert_eq!(std::fs::read(&raw).unwrap(), bytes);
            let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
            std::fs::write(&raw, "original temporarily unavailable").unwrap();
            assert_eq!(
                offline_cache()
                    .resolve(directory.path(), &source, false)
                    .await
                    .unwrap(),
                key
            );
            assert_eq!(
                std::fs::metadata(&file).unwrap().modified().unwrap(),
                modified
            );
            std::fs::write(&raw, &bytes).unwrap();
            for (damage, repair) in [
                (b"broken".to_vec(), false),
                (b"\x89PNG\r\n\x1a\ninvalid pixels".to_vec(), true),
            ] {
                std::fs::write(&file, damage).unwrap();
                cache
                    .resolve(directory.path(), &source, repair)
                    .await
                    .unwrap();
                assert_eq!(std::fs::read(&file).unwrap(), encoded);
            }
            std::fs::remove_file(&file).unwrap();
            cache
                .resolve(directory.path(), &source, false)
                .await
                .unwrap();
            let request = tauri::http::Request::builder()
                .uri(format!("http://cw-image.localhost/{key}"))
                .body(Vec::new())
                .unwrap();
            assert_eq!(serve(directory.path(), &request).body(), &encoded);
        }
        assert_eq!(
            std::fs::read_dir(directory.path().join(THUMB_DIRECTORY))
                .unwrap()
                .count(),
            3
        );
    }
    #[tokio::test]
    async fn failed_thumbnail_repair_preserves_original_and_existing_derivative() {
        let directory = tempfile::tempdir().unwrap();
        let source = "https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png";
        let raw = directory
            .path()
            .join(format!("{:x}.image", Sha256::digest(source.as_bytes())));
        let oversized = image::RgbaImage::new(4097, 1);
        let mut bytes = std::io::Cursor::new(Vec::new());
        oversized
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        std::fs::write(&raw, bytes.get_ref()).unwrap();
        let folder = directory.path().join(THUMB_DIRECTORY);
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join(format!("{}.image", thumbnail_key(source)));
        std::fs::write(&file, "keep broken evidence").unwrap();
        assert!(offline_cache()
            .resolve(directory.path(), source, true)
            .await
            .is_err());
        assert_eq!(std::fs::read(raw).unwrap(), bytes.into_inner());
        assert_eq!(std::fs::read(file).unwrap(), b"keep broken evidence");
    }
    #[tokio::test]
    async fn official_item_reuses_legacy_square_cache_without_network_or_rewriting_it() {
        let directory = tempfile::tempdir().unwrap();
        let aliases: std::collections::BTreeMap<String, String> =
            serde_json::from_str(include_str!("legacy_image_keys.json")).unwrap();
        let key = &aliases["cw-item:starrail:character:1003"];
        image::RgbaImage::new(256, 256)
            .save_with_format(
                directory.path().join(format!("{key}.image")),
                image::ImageFormat::Png,
            )
            .unwrap();
        let file = directory.path().join(format!("{key}.image"));
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        assert_eq!(
            offline_cache()
                .resolve(directory.path(), "cw-item:starrail:character:1003", false)
                .await
                .unwrap(),
            *key
        );
        assert_eq!(
            std::fs::metadata(&file).unwrap().modified().unwrap(),
            modified
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn official_cn_priority_merges_concurrent_requests_and_survives_restart_offline() {
        let server = crate::official_images::tests::server().await;
        let directory = tempfile::tempdir().unwrap();
        server.json("/starrail-cn", serde_json::json!({"retcode":0,"data":{"avatar":[{"item_id":"1999","icon_url":format!("{}/head.png", server.base)}]}}));
        server.reply(
            "/head.png",
            200,
            include_bytes!("../../public/game-icons/starrail.png").to_vec(),
        );
        let mut cache = Cache::new().unwrap();
        cache.official = server.service();
        let source = "cw-item:starrail:character:1999";
        let (a, b, c) = tokio::join!(
            cache.resolve(directory.path(), source, false),
            cache.resolve(directory.path(), source, false),
            cache.resolve(directory.path(), source, false)
        );
        let key = a.unwrap();
        assert_eq!(b.unwrap(), key);
        assert_eq!(c.unwrap(), key);
        assert_eq!(*server.calls.lock().unwrap(), ["/starrail-cn", "/head.png"]);
        let file = directory.path().join(format!("{key}.image"));
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        drop(server);
        assert_eq!(
            offline_cache()
                .resolve(directory.path(), source, false)
                .await
                .unwrap(),
            key
        );
        assert_eq!(
            std::fs::metadata(&file).unwrap().modified().unwrap(),
            modified
        );
    }

    #[tokio::test]
    async fn official_missing_id_bad_cn_image_and_bad_pixels_fall_back_per_item_with_stable_cache()
    {
        for bad in ["missing", "http", "html", "pixels", "format"] {
            let server = crate::official_images::tests::server().await;
            let directory = tempfile::tempdir().unwrap();
            let cn_id = if bad == "missing" { "1998" } else { "1999" };
            server.json("/starrail-cn", serde_json::json!({"retcode":0,"data":{"avatar":[{"item_id":cn_id,"icon_url":format!("{}/cn.png", server.base)}]}}));
            let body = match bad {
                "pixels" => b"\x89PNG\r\n\x1a\nbroken pixels".to_vec(),
                "format" => b"GIF89aunsupported official format".to_vec(),
                _ => b"<html>unavailable</html>".to_vec(),
            };
            server.reply("/cn.png", if bad == "http" { 404 } else { 200 }, body);
            server.json("/starrail-global?size=100&page=1", serde_json::json!({"retcode":0,"data":{"list":[{"item_id":"1999","icon_url":format!("{}/global.png", server.base)}]}}));
            let image = include_bytes!("../../public/game-icons/starrail.png").to_vec();
            server.reply("/global.png", 200, image.clone());
            let mut cache = Cache::new().unwrap();
            cache.official = server.service();
            let source = "cw-item:starrail:character:1999";
            let key = cache
                .resolve(directory.path(), source, false)
                .await
                .unwrap();
            assert_eq!(key, format!("{:x}", Sha256::digest(source)));
            assert_eq!(
                std::fs::read(directory.path().join(format!("{key}.image"))).unwrap(),
                image
            );
            let before = server.calls.lock().unwrap().len();
            for _ in 0..15 {
                assert_eq!(
                    cache
                        .resolve(directory.path(), source, false)
                        .await
                        .unwrap(),
                    key
                );
            }
            assert_eq!(server.calls.lock().unwrap().len(), before);
            let cn: serde_json::Value = serde_json::from_slice(
                &std::fs::read(directory.path().join("official-starrail-0.json")).unwrap(),
            )
            .unwrap();
            assert!(cn["items"][format!("character:{cn_id}")][0]
                .as_str()
                .unwrap()
                .ends_with("/cn.png"));
        }
    }

    #[tokio::test]
    async fn stale_official_urls_refresh_before_a_day_without_changing_item_ids() {
        for (game, category, id, endpoint, field) in [
            (
                "genshin",
                "character",
                "10000136",
                "/genshin-cn",
                "all_avatar",
            ),
            ("genshin", "weapon", "14525", "/genshin-cn", "all_weapon"),
            ("starrail", "character", "1308", "/starrail-cn", "avatar"),
        ] {
            let server = crate::official_images::tests::server().await;
            let directory = tempfile::tempdir().unwrap();
            let fetched_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs()
                - 3600;
            let key = format!("{category}:{id}");
            let old = serde_json::json!({"fetched_at":fetched_at,"items":{(key):[format!("{}/old.png", server.base)]}});
            std::fs::write(
                directory.path().join(format!("official-{game}-0.json")),
                serde_json::to_vec(&old).unwrap(),
            )
            .unwrap();
            let row = if game == "genshin" {
                serde_json::json!({"id":id,"icon":format!("{}/new.png", server.base)})
            } else {
                serde_json::json!({"item_id":id,"icon_url":format!("{}/new.png", server.base)})
            };
            let mut data = if game == "genshin" {
                serde_json::json!({"all_avatar":[{"id":"10000046","icon":format!("{}/unused.png", server.base)}],"all_weapon":[{"id":"11501","icon":format!("{}/unused.png", server.base)}]})
            } else {
                serde_json::json!({"avatar":[]})
            };
            data[field] = serde_json::json!([row]);
            server.json(endpoint, serde_json::json!({"retcode":0,"data":data}));
            server.reply("/old.png", 404, vec![]);
            server.reply(
                "/new.png",
                200,
                include_bytes!("../../public/game-icons/genshin.png").to_vec(),
            );
            let mut cache = Cache::new().unwrap();
            cache.official = server.service();
            let source = format!("cw-item:{game}:{category}:{id}");
            let resolved = cache
                .resolve(directory.path(), &source, false)
                .await
                .unwrap();
            assert_eq!(resolved, format!("{:x}", Sha256::digest(&source)));
            assert_eq!(
                *server.calls.lock().unwrap(),
                ["/old.png", endpoint, "/new.png"]
            );
            cache
                .resolve(directory.path(), &source, false)
                .await
                .unwrap();
            assert_eq!(server.calls.lock().unwrap().len(), 3);
        }
    }

    #[tokio::test]
    async fn official_both_sources_fail_no_repeat_storm_and_failed_repair_preserves_old_bytes() {
        let server = crate::official_images::tests::server().await;
        let directory = tempfile::tempdir().unwrap();
        let mut cache = Cache::new().unwrap();
        cache.official = server.service();
        let source = "cw-item:genshin:character:1999";
        for _ in 0..20 {
            assert!(cache
                .resolve(directory.path(), source, false)
                .await
                .is_err());
        }
        assert_eq!(
            *server.calls.lock().unwrap(),
            ["/genshin-cn", "/genshin-global"]
        );
        let key = format!("{:x}", Sha256::digest(source));
        let file = directory.path().join(format!("{key}.image"));
        let image = include_bytes!("../../public/game-icons/genshin.png");
        std::fs::write(&file, image).unwrap();
        assert_eq!(
            cache
                .resolve(directory.path(), source, false)
                .await
                .unwrap(),
            key
        );
        assert!(cache.resolve(directory.path(), source, true).await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), image);
    }

    #[tokio::test]
    async fn official_genshin_characters_and_weapons_share_one_directory_and_image_requests() {
        let server = crate::official_images::tests::server().await;
        let directory = tempfile::tempdir().unwrap();
        server.json("/genshin-cn", serde_json::json!({"retcode":0,"data":{"all_avatar":[{"id":999,"icon":format!("{}/head.png", server.base)}],"all_weapon":[{"id":"888","icon":format!("{}/weapon.png", server.base)}]}}));
        for path in ["/head.png", "/weapon.png"] {
            server.reply(
                path,
                200,
                include_bytes!("../../public/game-icons/genshin.png").to_vec(),
            );
        }
        let mut cache = Cache::new().unwrap();
        cache.official = server.service();
        for _ in 0..5 {
            for source in [
                "cw-item:genshin:character:999",
                "cw-item:genshin:weapon:888",
            ] {
                cache
                    .resolve(directory.path(), source, false)
                    .await
                    .unwrap();
            }
        }
        assert_eq!(
            *server.calls.lock().unwrap(),
            ["/genshin-cn", "/head.png", "/weapon.png"]
        );
    }

    #[tokio::test]
    async fn official_cn_directory_errors_fall_back_to_global_genshin_head_and_weapon_icons() {
        for (status, body) in [
            (503, vec![]),
            (200, br#"{"retcode":-1,"data":{}}"#.to_vec()),
            (200, b"invalid JSON".to_vec()),
        ] {
            let server = crate::official_images::tests::server().await;
            let directory = tempfile::tempdir().unwrap();
            server.reply("/genshin-cn", status, body);
            server.json("/genshin-global", serde_json::json!({"retcode":0,"data":{"all_avatar":[{"id":"999","head_icon":format!("{}/head.png", server.base),"icon":format!("{}/wrong-full-art.png", server.base)}],"all_weapon":[{"id":888,"icon":format!("{}/weapon.png", server.base)}]}}));
            for path in ["/head.png", "/weapon.png"] {
                server.reply(
                    path,
                    200,
                    include_bytes!("../../public/game-icons/genshin.png").to_vec(),
                );
            }
            let mut cache = Cache::new().unwrap();
            cache.official = server.service();
            for source in [
                "cw-item:genshin:character:999",
                "cw-item:genshin:weapon:888",
            ] {
                cache
                    .resolve(directory.path(), source, false)
                    .await
                    .unwrap();
            }
            assert_eq!(
                *server.calls.lock().unwrap(),
                ["/genshin-cn", "/genshin-global", "/head.png", "/weapon.png"]
            );
        }
    }
    #[test]
    fn derivative_budget_prunes_only_old_thumbnails() {
        let directory = tempfile::tempdir().unwrap();
        let raw = directory.path().join(format!("{}.image", "a".repeat(64)));
        std::fs::write(&raw, "old original").unwrap();
        let folder = directory.path().join(THUMB_DIRECTORY);
        std::fs::create_dir(&folder).unwrap();
        let mut keep = folder.join("unused");
        for n in 0..34 {
            keep = folder.join(format!("{n:064x}.image"));
            std::fs::File::create(&keep)
                .unwrap()
                .set_len(1024 * 1024)
                .unwrap();
        }
        prune_thumbnails(&folder, &keep).unwrap();
        assert!(keep.exists());
        assert_eq!(std::fs::read(raw).unwrap(), b"old original");
        let total: u64 = std::fs::read_dir(folder)
            .unwrap()
            .map(|e| e.unwrap().metadata().unwrap().len())
            .sum();
        assert!(total <= THUMB_BUDGET);
    }
    async fn server(body: Vec<u8>, headers: &str) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source = format!("http://{}/test.png", listener.local_addr().unwrap());
        let header = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n{headers}\r\n");
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            assert!(stream.read(&mut buffer).await.unwrap() > 0);
            stream.write_all(header.as_bytes()).await.unwrap();
            let _ = stream.write_all(&body).await;
        });
        (source, task)
    }
    #[tokio::test]
    async fn first_download_is_persistent_and_new_instance_works_without_server() {
        let directory = tempfile::tempdir().unwrap();
        let image = include_bytes!("../../public/game-icons/starrail.png").to_vec();
        let (source, server) = server(
            image.clone(),
            &format!("Content-Length: {}\r\n", image.len()),
        )
        .await;
        let first = Cache::new()
            .unwrap()
            .resolve(directory.path(), &source, false)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(
            Cache::new()
                .unwrap()
                .resolve(directory.path(), &source, false)
                .await
                .unwrap(),
            first
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }
    #[tokio::test]
    async fn invalid_or_oversized_download_never_becomes_cache() {
        let directory = tempfile::tempdir().unwrap();
        for (body, header) in [
            (b"<html>error</html>".to_vec(), "Content-Length: 18\r\n"),
            (vec![], "Content-Length: 10485761\r\n"),
        ] {
            let (source, server) = server(body, header).await;
            assert!(Cache::new()
                .unwrap()
                .resolve(directory.path(), &source, false)
                .await
                .is_err());
            server.await.unwrap();
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }
    #[tokio::test]
    async fn damaged_cache_is_replaced_after_successful_download() {
        let directory = tempfile::tempdir().unwrap();
        let image = include_bytes!("../../public/game-icons/genshin.png").to_vec();
        let (source, server) = server(
            image.clone(),
            &format!("Content-Length: {}\r\n", image.len()),
        )
        .await;
        let filename = directory
            .path()
            .join(format!("{:x}.image", Sha256::digest(source.as_bytes())));
        std::fs::write(&filename, b"broken").unwrap();
        Cache::new()
            .unwrap()
            .resolve(directory.path(), &source, false)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(std::fs::read(filename).unwrap(), image);
    }
    #[tokio::test]
    async fn rejects_non_https_and_authorized_sources() {
        let directory = tempfile::tempdir().unwrap();
        for source in [
            "http://example.com/a.png",
            "file:///a.png",
            "https://user:secret@example.com/a.png",
            "https://example.com/a.png?%61uthkey=secret",
        ] {
            assert!(Cache::new()
                .unwrap()
                .resolve(directory.path(), source, false)
                .await
                .is_err());
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn concurrent_requests_download_once_and_protocol_serves_only_image_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let image = include_bytes!("../../public/game-icons/genshin.png").to_vec();
        let (source, server) = server(
            image.clone(),
            &format!("Content-Length: {}\r\n", image.len()),
        )
        .await;
        let cache = Cache::new().unwrap();
        let (a, b, c) = tokio::join!(
            cache.resolve(directory.path(), &source, false),
            cache.resolve(directory.path(), &source, false),
            cache.resolve(directory.path(), &source, false)
        );
        let key = a.unwrap();
        assert_eq!(b.unwrap(), key);
        assert_eq!(c.unwrap(), key);
        assert_eq!(key.len(), 64);
        server.await.unwrap(); // listener accepted exactly one connection and then closed
        let request = tauri::http::Request::builder()
            .uri(format!("http://cw-image.localhost/{key}"))
            .body(Vec::new())
            .unwrap();
        let response = serve(directory.path(), &request);
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.body(), &image);
    }

    #[test]
    fn protocol_rejects_paths_queries_non_images_and_oversized_files() {
        let directory = tempfile::tempdir().unwrap();
        let key = "a".repeat(64);
        let filename = directory.path().join(format!("{key}.image"));
        let request = |path: &str| {
            tauri::http::Request::builder()
                .uri(format!("http://cw-image.localhost/{path}"))
                .body(Vec::new())
                .unwrap()
        };
        for path in [
            "../state.json",
            "%2e%2e%2fstate.json",
            "C:/Windows/win.ini",
            "",
            "a.image",
            "nested/image",
            &format!("{key}?path=state.json"),
            &format!("{key}?retry=../"),
            &"A".repeat(64),
        ] {
            assert_eq!(serve(directory.path(), &request(path)).status(), 404);
        }
        for bytes in [b"<svg></svg>".to_vec(), vec![0; MAX_BYTES + 1], Vec::new()] {
            std::fs::write(&filename, bytes).unwrap();
            assert_eq!(serve(directory.path(), &request(&key)).status(), 404);
        }
        std::fs::write(
            &filename,
            include_bytes!("../../public/game-icons/starrail.png"),
        )
        .unwrap();
        assert_eq!(
            serve(directory.path(), &request(&format!("{key}?retry=123"))).status(),
            200
        );
        let post = tauri::http::Request::builder()
            .method("POST")
            .uri(format!("http://cw-image.localhost/{key}"))
            .body(Vec::new())
            .unwrap();
        assert_eq!(serve(directory.path(), &post).status(), 404);
        let host = tauri::http::Request::builder()
            .uri(format!("http://other.localhost/{key}"))
            .body(Vec::new())
            .unwrap();
        assert_eq!(serve(directory.path(), &host).status(), 404);
    }

    #[tokio::test]
    async fn explicit_pixel_repair_replaces_file_but_failed_repair_preserves_previous_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let image = include_bytes!("../../public/game-icons/genshin.png").to_vec();
        let (source, server) = server(
            image.clone(),
            &format!("Content-Length: {}\r\n", image.len()),
        )
        .await;
        let filename = directory
            .path()
            .join(format!("{:x}.image", Sha256::digest(source.as_bytes())));
        std::fs::write(&filename, b"\x89PNG\r\n\x1a\ndamaged pixels").unwrap();
        let cache = Cache::new().unwrap();
        cache
            .resolve(directory.path(), &source, true)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(std::fs::read(&filename).unwrap(), image);
        assert!(cache
            .resolve(directory.path(), &source, true)
            .await
            .is_err());
        assert_eq!(std::fs::read(&filename).unwrap(), image);
        assert!(cache
            .resolve(directory.path(), &source, false)
            .await
            .is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn protocol_rejects_directory_junctions_and_file_reparse_points() {
        use std::os::windows::fs::symlink_file;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let key = "b".repeat(64);
        let file = outside.path().join("private.png");
        std::fs::write(&file, include_bytes!("../../public/game-icons/genshin.png")).unwrap();
        let request = tauri::http::Request::builder()
            .uri(format!("http://cw-image.localhost/{key}"))
            .body(Vec::new())
            .unwrap();
        let link = root.path().join(format!("{key}.image"));
        // Symlink creation needs developer mode on Windows; junctions do not.
        if symlink_file(&file, &link).is_ok() {
            assert_eq!(serve(root.path(), &request).status(), 404);
        }
        let junction = root.path().join("cache-junction");
        let status = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&junction)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(status.status.success());
        assert_eq!(serve(&junction, &request).status(), 404);
        assert!(checked_directory(&junction).is_err());
        std::fs::remove_dir(&junction).unwrap();
        let thumbnails = root.path().join(THUMB_DIRECTORY);
        let status = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&thumbnails)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(status.status.success());
        assert_eq!(
            serve(
                root.path(),
                &tauri::http::Request::builder()
                    .uri(format!("http://cw-image.localhost/{}", "c".repeat(64)))
                    .body(Vec::new())
                    .unwrap()
            )
            .status(),
            404
        );
        std::fs::remove_dir(&thumbnails).unwrap();
    }
}
