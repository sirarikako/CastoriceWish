use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

pub(super) fn png() -> Vec<u8> {
    let image = image::RgbaImage::from_pixel(32, 24, image::Rgba([70, 50, 120, 255]));
    let mut bytes = std::io::Cursor::new(Vec::new());
    image.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    bytes.into_inner()
}
pub(super) fn work(id: &str) -> Artwork {
    Artwork {
        id: id.into(),
        title: "合成作品".into(),
        artist: "合成画师".into(),
        small: format!("https://i.pximg.net/{id}-small.png"),
        regular: format!("https://i.pximg.net/{id}-regular.png"),
        fetched: now(),
    }
}
pub(super) fn disk(data: &Path) -> Disk {
    Disk {
        root: data.join("gallery-cache"),
        initialized: false,
        index: Index::default(),
        leases: HashMap::new(),
        handoff: HashMap::new(),
        transient: HashMap::new(),
        budget: BUDGET,
    }
}
fn request(key: &str) -> tauri::http::Request<Vec<u8>> {
    tauri::http::Request::builder()
        .uri(format!("http://cw-gallery.localhost/{key}"))
        .body(Vec::new())
        .unwrap()
}

#[test]
fn parses_plain_ids_bom_duplicates_invalid_and_bounds() {
    assert_eq!(parse_list("\u{feff}107783792\r\n 129684815 \n\n107783792\n-1\n0\n001\n1e3\n１２３\nhttps://pixiv.net/123\n#hi\n").unwrap(), ["107783792", "129684815"]);
    assert_eq!(parse_list(SEED).unwrap().len(), 5);
    assert!(parse_list("\n0\nwrong\n999999999999999999").is_err());
    assert!(parse_list(&"1\n".repeat(2001)).is_err());
    assert!(parse_list(&"9".repeat(LIST_LIMIT + 1)).is_err());
}

#[test]
fn metadata_rejects_bad_json_restricted_animation_and_untrusted_urls() {
    let metadata = |extra: Value| {
        let mut body = serde_json::json!({"id":"123", "title":"合成作品", "userName":"画师", "xRestrict":0, "illustType":0, "urls":{"small":"https://i.pximg.net/small.jpg"}});
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        serde_json::to_vec(&serde_json::json!({"error":false,"body":body})).unwrap()
    };
    let pages = br#"{"error":false,"body":[{"urls":{"regular":"https://i.pximg.net/regular.jpg","original":"https://i.pximg.net/original.jpg"}}]}"#;
    let valid = artwork("123", &metadata(serde_json::json!({})), pages).unwrap();
    assert!(valid.regular.ends_with("regular.jpg"));
    assert_eq!(valid.artist, "画师");
    for extra in [
        serde_json::json!({"id":"124"}),
        serde_json::json!({"xRestrict":1}),
        serde_json::json!({"illustType":2}),
        serde_json::json!({"urls":{"small":"https://i.pximg.net.evil/small.jpg"}}),
    ] {
        assert!(artwork("123", &metadata(extra), pages).is_err());
    }
    for bytes in [
        b"{bad".as_slice(),
        b"<html>login</html>",
        br#"{"error":true,"body":null}"#,
    ] {
        assert!(artwork("123", bytes, pages).is_err());
    }
    assert!(artwork(
        "123",
        &metadata(serde_json::json!({})),
        br#"{"error":false,"body":[]}"#
    )
    .is_err());
    for url in [
        "file:///image.png",
        "https://user@i.pximg.net/a.png",
        "https://i.pximg.net/a.png?token=x",
        "https://i.pximg.net:444/a.png",
    ] {
        assert!(image_url(url).is_err());
    }
}

#[test]
fn persisted_access_ttl_boundary_clock_rollback_and_daily_interval() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let image = cache.put(work("1"), false, png(), "image/png").unwrap();
    cache.leases.clear();
    cache.index.entries.get_mut(&image.key).unwrap().last_access = 100;
    cache.prune(100 + 30 * DAY, 0).unwrap();
    assert!(cache.bytes(&image.key).is_ok());
    cache.prune(50, 0).unwrap();
    assert!(cache.bytes(&image.key).is_ok());
    cache.index.last_check = 100;
    cache.save().unwrap();
    let mut reopened = disk(data.path());
    assert_eq!(reopened.daily(100 + DAY - 1).unwrap(), 1);
    let hit = reopened.hit("1", false).unwrap().unwrap();
    assert!(reopened.index.entries[&image.key].last_access >= now() - 1);
    reopened
        .index
        .entries
        .get_mut(&image.key)
        .unwrap()
        .last_access = 100;
    reopened.prune(101 + 30 * DAY, 0).unwrap();
    assert!(
        reopened.bytes(&image.key).is_ok(),
        "正在显示的过期图仍受保护"
    );
    reopened.leases.remove(&hit.lease);
    reopened.prune(101 + 30 * DAY, 0).unwrap();
    assert!(reopened.bytes(&image.key).is_err());
}

#[test]
fn quota_lru_and_pin_refuse_new_image_when_every_file_is_in_use() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let size = png().len() as u64;
    cache.budget = CONTROL_RESERVE + size * 2;
    let first = cache.put(work("1"), false, png(), "image/png").unwrap();
    cache.leases.clear();
    let second = cache.put(work("2"), false, png(), "image/png").unwrap();
    cache.leases.clear();
    cache.index.entries.get_mut(&first.key).unwrap().last_access = now() - 10;
    cache
        .index
        .entries
        .get_mut(&second.key)
        .unwrap()
        .last_access = now() - 20;
    let third = cache.put(work("3"), false, png(), "image/png").unwrap();
    assert!(cache.bytes(&second.key).is_err());
    assert!(cache.bytes(&first.key).is_ok());
    let pinned = cache.hit("1", false).unwrap().unwrap();
    assert!(cache.put(work("4"), false, png(), "image/png").is_err());
    assert!(cache.bytes(&pinned.key).is_ok());
    assert!(cache.bytes(&third.key).is_ok());
    let total: u64 = fs::read_dir(&cache.root)
        .unwrap()
        .map(|f| f.unwrap().metadata().unwrap().len())
        .sum();
    assert!(total <= cache.budget);
}

#[test]
fn broken_images_never_publish_and_orphan_temporary_cleanup_stays_in_gallery() {
    let data = tempfile::tempdir().unwrap();
    fs::create_dir(data.path().join("image-cache")).unwrap();
    fs::write(
        data.path().join("image-cache/keep.image"),
        b"original game cache",
    )
    .unwrap();
    let mut cache = disk(data.path());
    cache.init().unwrap();
    for (bytes, mime) in [
        (b"<html>403</html>".to_vec(), "image/jpeg"),
        (png()[..25].to_vec(), "image/png"),
        (png(), "image/jpeg"),
    ] {
        assert!(cache.put(work("1"), false, bytes, mime).is_err());
    }
    assert!(cache.index.entries.is_empty());
    fs::write(
        cache
            .root
            .join(format!(".write-{}.tmp", uuid::Uuid::new_v4())),
        b"unfinished",
    )
    .unwrap();
    fs::write(cache.root.join("foreign.txt"), b"preserve").unwrap();
    cache.prune(now(), 0).unwrap();
    assert!(cache.root.join("foreign.txt").exists());
    assert_eq!(
        fs::read(data.path().join("image-cache/keep.image")).unwrap(),
        b"original game cache"
    );
    assert!(fs::read_dir(&cache.root).unwrap().all(|row| !row
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}

#[cfg(windows)]
#[test]
fn windows_delete_failure_does_not_claim_success_or_advance_daily_check() {
    use std::os::windows::fs::OpenOptionsExt;
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let image = cache.put(work("1"), false, png(), "image/png").unwrap();
    cache.leases.clear();
    cache.index.entries.get_mut(&image.key).unwrap().last_access = 1;
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(cache.root.join(format!("{}.image", image.key)))
        .unwrap();
    assert!(cache.daily(now()).is_err());
    assert_eq!(cache.index.last_check, 0);
    assert!(cache.index.entries.contains_key(&image.key));
    drop(lock);
    cache.daily(now()).unwrap();
    assert!(!cache.index.entries.contains_key(&image.key));
}

#[tokio::test]
async fn concurrent_commits_reads_and_cleaning_keep_leased_files_complete() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let mut jobs = Vec::new();
    for id in 1..=8 {
        let service = service.clone();
        jobs.push(tokio::spawn(async move {
            let image = service
                .disk(move |cache| cache.put(work(&id.to_string()), false, png(), "image/png"))
                .await
                .unwrap();
            for _ in 0..5 {
                service
                    .disk(|cache| cache.prune(now() + 31 * DAY, 0))
                    .await
                    .unwrap();
                let response = service.serve(request(&image.key)).await;
                assert_eq!(response.status(), 200);
                assert_eq!(response.body(), &png());
                tokio::task::yield_now().await;
            }
            service.release(image.lease).await.unwrap();
        }));
    }
    for job in jobs {
        job.await.unwrap();
    }
    service
        .disk(|cache| {
            cache.prune(now() + 31 * DAY, 0)?;
            assert!(cache.index.entries.is_empty());
            Ok(())
        })
        .await
        .unwrap();
}

type Fault = (u16, Vec<u8>, String, u64);
#[tokio::test]
async fn github_list_uses_saved_text_on_failure_and_survives_restart() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    mock.fault(
        "/pixiv-gallery.txt",
        200,
        b"123\n456\n123\ninvalid\n",
        "text/plain",
        0,
    );
    let fresh = service
        .list(&uuid::Uuid::new_v4().to_string(), true)
        .await
        .unwrap();
    assert_eq!(fresh.ids, ["123", "456"]);
    assert_eq!(fresh.source, "remote");
    mock.fault("/pixiv-gallery.txt", 404, b"missing", "text/plain", 0);
    let restarted = mock.service(data.path());
    let saved = restarted
        .list(&uuid::Uuid::new_v4().to_string(), true)
        .await
        .unwrap();
    assert_eq!(saved.ids, ["123", "456"]);
    assert_eq!(saved.source, "local");
    mock.fault(
        "/pixiv-gallery.txt",
        200,
        b"<html>login</html>",
        "text/html",
        0,
    );
    assert_eq!(
        restarted
            .list(&uuid::Uuid::new_v4().to_string(), true)
            .await
            .unwrap()
            .ids,
        ["123", "456"]
    );
    for request in mock.requests.lock().unwrap().iter() {
        assert!(!request.to_lowercase().contains("referer:"));
        assert!(!request.to_lowercase().contains("authorization:"));
    }
}
pub(super) struct Mock {
    base: String,
    requests: Arc<Mutex<Vec<String>>>,
    faults: Arc<Mutex<HashMap<String, Fault>>>,
    maximum: Arc<AtomicUsize>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.server.abort();
    }
}
impl Mock {
    pub(super) async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let faults = Arc::new(Mutex::new(
            HashMap::<String, (u16, Vec<u8>, String, u64)>::new(),
        ));
        let active = Arc::new(AtomicUsize::new(0));
        let maximum = Arc::new(AtomicUsize::new(0));
        let (recorded, configured, origin, running, high) = (
            requests.clone(),
            faults.clone(),
            base.clone(),
            active.clone(),
            maximum.clone(),
        );
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (recorded, configured, origin, running, high) = (
                    recorded.clone(),
                    configured.clone(),
                    origin.clone(),
                    running.clone(),
                    high.clone(),
                );
                tokio::spawn(async move {
                    let mut buffer = Vec::new();
                    let mut chunk = [0; 2048];
                    loop {
                        let Ok(n) = socket.read(&mut chunk).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buffer.extend_from_slice(&chunk[..n]);
                        if buffer.windows(4).any(|s| s == b"\r\n\r\n") {
                            break;
                        }
                        if buffer.len() > 8192 {
                            return;
                        }
                    }
                    let request = String::from_utf8_lossy(&buffer).to_string();
                    let path = request.split_whitespace().nth(1).unwrap().to_owned();
                    recorded.lock().unwrap().push(request);
                    high.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    let custom = configured.lock().unwrap().get(&path).cloned();
                    let (status, bytes, mime, delay) = custom.unwrap_or_else(|| {
                        if path.ends_with("/pages") { (200, serde_json::to_vec(&serde_json::json!({"error":false,"body":[{"urls":{"regular":format!("{origin}/regular.png")}}]})).unwrap(), "application/json".into(), 5) }
                        else if path.starts_with("/ajax/illust/") { let id = path.rsplit('/').next().unwrap(); (200, serde_json::to_vec(&serde_json::json!({"error":false,"body":{"id":id,"title":"测试作品","userName":"测试画师","xRestrict":0,"illustType":0,"urls":{"small":format!("{origin}/small.png")}}})).unwrap(), "application/json".into(), 5) }
                        else { (200, png(), "image/png".into(), 5) }
                    });
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    let headers = format!("HTTP/1.1 {status} Test\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nRetry-After: 120\r\nConnection: close\r\n\r\n", bytes.len());
                    let _ = socket.write_all(headers.as_bytes()).await;
                    let _ = socket.write_all(&bytes).await;
                    running.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        Self {
            base,
            requests,
            faults,
            maximum,
            server,
        }
    }
    pub(super) fn service(&self, path: &Path) -> Service {
        let mut service = Service::new(path);
        service.client = Some(Service::client_builder().no_proxy().build().unwrap());
        service.api_base = self.base.clone();
        service.list_url = format!("{}/pixiv-gallery.txt", self.base);
        service.spacing = Duration::from_millis(5);
        service.timeout = Duration::from_secs(2);
        service
    }
    pub(super) fn fault(&self, path: &str, status: u16, bytes: &[u8], mime: &str, delay: u64) {
        self.faults
            .lock()
            .unwrap()
            .insert(path.into(), (status, bytes.into(), mime.into(), delay));
    }
    pub(super) fn count(&self, path: &str) -> usize {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.split_whitespace().nth(1) == Some(path))
            .count()
    }
}

#[tokio::test]
async fn network_403_404_redirect_and_429_do_not_retry_and_5xx_retry_is_bounded() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    for status in [403, 404, 302, 500] {
        let path = format!("/status{status}");
        mock.fault(&path, status, b"failure", "text/html", 0);
        assert!(service
            .get(&format!("{}{path}", mock.base), true, 1000)
            .await
            .is_err());
        assert_eq!(mock.count(&path), if status == 500 { 2 } else { 1 });
    }
    mock.fault("/limited", 429, b"limited", "text/html", 0);
    assert!(service
        .get(&format!("{}/limited", mock.base), true, 1000)
        .await
        .is_err());
    assert!(service
        .get(&format!("{}/small.png", mock.base), true, 1000)
        .await
        .is_err());
    assert_eq!(mock.count("/small.png"), 0);
}

#[tokio::test]
async fn request_timeout_and_body_size_limit_return_without_publishing() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let mut service = mock.service(data.path());
    service.timeout = Duration::from_millis(40);
    mock.fault("/slow", 200, b"slow", "image/png", 150);
    let start = std::time::Instant::now();
    assert!(service
        .get(&format!("{}/slow", mock.base), true, 1000)
        .await
        .is_err());
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_eq!(mock.count("/slow"), 2);
    assert!(service
        .get(&format!("{}/small.png", mock.base), true, 10)
        .await
        .is_err());
    assert!(service.disk.lock().unwrap().index.entries.is_empty());
}

#[tokio::test]
async fn downloads_deduplicate_set_referer_and_cache_hits_work_offline() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    let (task_a, task_b) = (
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    );
    let (a, b) = tokio::join!(
        service.resolve("123", false, &task_a),
        service.resolve("123", false, &task_b)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.key, b.key);
    assert_ne!(a.lease, b.lease);
    assert_eq!(mock.count("/ajax/illust/123"), 1);
    assert_eq!(mock.count("/small.png"), 1);
    assert_eq!(mock.count("/regular.png"), 0);
    for request in mock.requests.lock().unwrap().iter() {
        let lower = request.to_lowercase();
        assert!(lower.contains("referer: https://www.pixiv.net/"));
        assert!(lower.contains("user-agent: castoricewish/"));
        assert!(!lower.contains("cookie:"));
        assert!(!lower.contains("authorization:"));
    }
    mock.server.abort();
    let cached = service
        .resolve("123", false, &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(cached.key, a.key);
    service.shutdown().await.unwrap();
    assert!(service.disk.lock().unwrap().leases.is_empty());
}

#[tokio::test]
async fn concurrency_is_at_most_two_and_wrong_json_does_not_create_cache() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    let mut jobs = Vec::new();
    for id in 1..=6 {
        let service = service.clone();
        let url = format!("{}/concurrent{id}", mock.base);
        jobs.push(tokio::spawn(async move {
            service.get(&url, true, 10000).await.unwrap();
        }));
    }
    for job in jobs {
        job.await.unwrap();
    }
    assert!(mock.maximum.load(Ordering::SeqCst) <= 2);
    mock.fault("/ajax/illust/123", 200, b"{wrong", "application/json", 0);
    assert!(service
        .resolve("123", false, &uuid::Uuid::new_v4().to_string())
        .await
        .is_err());
    assert_eq!(mock.count("/ajax/illust/123/pages"), 0);
    assert!(service.disk.lock().unwrap().index.entries.is_empty());
}

#[tokio::test]
async fn close_preview_and_shutdown_cancel_downloads_without_leases_or_partial_files() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    let thumb = service
        .resolve("123", false, &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    service.release(thumb.lease).await.unwrap();
    mock.fault("/regular.png", 200, &png(), "image/png", 1000);
    let id = uuid::Uuid::new_v4().to_string();
    let (worker, task) = (service.clone(), id.clone());
    let pending = tokio::spawn(async move { worker.resolve("123", true, &task).await });
    tokio::time::timeout(Duration::from_secs(1), async {
        while mock.count("/regular.png") == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    service.cancel(&id);
    assert!(tokio::time::timeout(Duration::from_millis(200), pending)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    let early = uuid::Uuid::new_v4().to_string();
    service.cancel(&early);
    assert!(service.resolve("123", true, &early).await.is_err());
    service.shutdown().await.unwrap();
    assert!(service
        .resolve("123", false, &uuid::Uuid::new_v4().to_string())
        .await
        .is_err());
    let disk = service.disk.lock().unwrap();
    assert!(disk.leases.is_empty());
    assert_eq!(disk.index.entries.len(), 1);
    assert!(fs::read_dir(&disk.root).unwrap().all(|row| !row
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}

#[tokio::test]
async fn protocol_rejects_unleased_images_path_traversal_and_tampered_bytes() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let image = service
        .disk(|disk| disk.put(work("1"), false, png(), "image/png"))
        .await
        .unwrap();
    assert_eq!(service.serve(request(&image.key)).await.status(), 200);
    for path in [
        "../state.json",
        "%2e%2e",
        "index.json",
        "invalid",
        &format!("{}?retry=1", image.key),
    ] {
        assert_eq!(service.serve(request(path)).await.status(), 404);
    }
    let root = service.disk.lock().unwrap().root.clone();
    fs::write(root.join(format!("{}.image", image.key)), b"tampered").unwrap();
    assert_eq!(service.serve(request(&image.key)).await.status(), 404);
    service.release(image.lease).await.unwrap();
    assert_eq!(service.serve(request(&image.key)).await.status(), 404);
}

#[tokio::test]
async fn local_cache_hints_and_cached_only_verify_selected_files_without_network() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    service
        .disk(|disk| {
            for id in ["1", "2", "3", "4"] {
                let image = disk.put(work(id), false, png(), "image/png")?;
                disk.release(&image.lease)?;
            }
            // A regular-only entry is not a thumbnail hit.
            let image = disk.put(work("5"), true, png(), "image/png")?;
            disk.release(&image.lease)?;
            let missing = Disk::key(&work("3"), false);
            fs::remove_file(disk.root.join(format!("{missing}.image"))).unwrap();
            let truncated = Disk::key(&work("4"), false);
            fs::write(disk.root.join(format!("{truncated}.image")), b"short").unwrap();
            let corrupt = Disk::key(&work("2"), false);
            let mut bytes = png();
            bytes[30] ^= 1;
            fs::write(disk.root.join(format!("{corrupt}.image")), bytes).unwrap();
            Ok(())
        })
        .await
        .unwrap();
    let list = service
        .list(&uuid::Uuid::new_v4().to_string(), false)
        .await
        .unwrap();
    assert_eq!(list.cached, ["1", "2"]); // Hints do not read/hash the entire cache.
    let good = service
        .resolve_cached("1", false, &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    for id in ["2", "3", "4", "5", "6"] {
        assert!(service
            .resolve_cached(id, false, &uuid::Uuid::new_v4().to_string())
            .await
            .is_err());
    }
    assert_eq!(service.serve(request(&good.key)).await.body(), &png());
    assert!(mock.requests.lock().unwrap().is_empty());
    service.shutdown().await.unwrap();
    let disk = service.disk.lock().unwrap();
    assert!(disk.leases.is_empty());
    assert!(disk.handoff.is_empty());
}

#[tokio::test]
async fn authenticated_handoff_serves_original_bytes_once_then_revalidates_disk() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let image = service
        .disk(|disk| {
            let image = disk.put(work("1"), false, png(), "image/png")?;
            disk.release(&image.lease)?; // The write's pending buffer must be discarded.
            assert!(disk.handoff.is_empty());
            let image = disk.hit("1", false)?.unwrap();
            assert!(disk.handoff.contains_key(&image.key));
            let mut bytes = png();
            bytes[30] ^= 1;
            fs::write(disk.root.join(format!("{}.image", image.key)), bytes).unwrap();
            Ok(image)
        })
        .await
        .unwrap();
    let response = service.serve(request(&image.key)).await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.body(),
        &png(),
        "只返回 SHA 已验证的原快照，不返回外部篡改的文件"
    );
    assert!(service.disk.lock().unwrap().handoff.is_empty());
    assert_eq!(service.serve(request(&image.key)).await.status(), 404);
    service.shutdown().await.unwrap();
}

#[test]
fn handoff_is_bounded_and_last_lease_release_discards_pending_bytes() {
    let data = tempfile::tempdir().unwrap();
    let mut disk = disk(data.path());
    let first = disk.put(work("1"), false, png(), "image/png").unwrap();
    let second = disk.hit("1", false).unwrap().unwrap();
    assert_eq!(disk.handoff.len(), 1);
    disk.release(&first.lease).unwrap();
    assert!(disk.handoff.contains_key(&second.key));
    disk.release(&second.lease).unwrap();
    assert!(disk.handoff.is_empty());
    disk.remember("a", vec![0; IMAGE_LIMIT - 1]);
    disk.remember("b", vec![0; 2]);
    assert_eq!(
        disk.handoff.values().map(Vec::len).sum::<usize>(),
        IMAGE_LIMIT - 1
    );
    assert!(!disk.handoff.contains_key("b"));
}

#[tokio::test]
async fn cached_thumbnail_finishes_while_slow_download_is_cancelled_on_shutdown() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    service
        .disk(|disk| {
            let image = disk.put(work("1"), false, png(), "image/png")?;
            disk.release(&image.lease)
        })
        .await
        .unwrap();
    mock.fault("/small.png", 200, &png(), "image/png", 1500);
    let worker = service.clone();
    let slow = tokio::spawn(async move {
        worker
            .resolve("123", false, &uuid::Uuid::new_v4().to_string())
            .await
    });
    tokio::time::timeout(Duration::from_secs(1), async {
        while mock.count("/small.png") == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let cached = tokio::time::timeout(
        Duration::from_millis(500),
        service.resolve_cached("1", false, &uuid::Uuid::new_v4().to_string()),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!slow.is_finished());
    assert_eq!(service.serve(request(&cached.key)).await.body(), &png());
    service.shutdown().await.unwrap();
    assert!(tokio::time::timeout(Duration::from_millis(500), slow)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    let disk = service.disk.lock().unwrap();
    assert!(disk.leases.is_empty());
    assert!(disk.handoff.is_empty());
    assert_eq!(disk.index.entries.len(), 1);
}
