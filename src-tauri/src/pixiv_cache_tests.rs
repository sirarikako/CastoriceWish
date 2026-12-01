//! Real-sized synthetic PNGs in isolated directories; no Pixiv network or user data.
use super::{
    tests::{disk, png, work},
    *,
};

fn sized_png(size: usize) -> Vec<u8> {
    let mut bytes = png();
    let end = bytes.split_off(bytes.len() - 12); // IEND
    let padding = size - bytes.len() - end.len() - 12;
    bytes.extend_from_slice(&(padding as u32).to_be_bytes());
    let start = bytes.len();
    bytes.extend_from_slice(b"npAD"); // Valid, private ancillary chunk, ignored by decoders.
    bytes.resize(bytes.len() + padding, 0);
    let table: [u32; 256] = std::array::from_fn(|n| {
        let mut value = n as u32;
        for _ in 0..8 {
            value = (value >> 1) ^ (0xedb88320u32.wrapping_mul(value & 1));
        }
        value
    });
    let crc = bytes[start..].iter().fold(u32::MAX, |crc, b| {
        table[((crc ^ u32::from(*b)) & 255) as usize] ^ (crc >> 8)
    });
    bytes.extend_from_slice(&(!crc).to_be_bytes());
    bytes.extend_from_slice(&end);
    assert_eq!(bytes.len(), size);
    bytes
}

// Seed only: hard links save test disk space. Each cache path still has its full,
// real logical size and production eviction/atomic writes operate on those paths.
fn seed(cache: &mut Disk, id: u32, regular: bool, bytes: &[u8], age: u64) -> String {
    cache.init().unwrap();
    let work = work(&id.to_string());
    let key = Disk::key(&work, regular);
    let fixture = cache
        .root
        .parent()
        .unwrap()
        .join(format!("fixture-{}.png", bytes.len()));
    if !fixture.exists() {
        let decoded = image::load_from_memory(bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (32, 24));
        fs::write(&fixture, bytes).unwrap();
    }
    fs::hard_link(fixture, cache.root.join(format!("{key}.image"))).unwrap();
    cache.index.works.insert(work.id.clone(), work);
    cache.index.entries.insert(
        key.clone(),
        Entry {
            bytes: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
            mime: "image/png".into(),
            last_access: now() - age,
            width: 32,
            height: 24,
            kind: Some(CacheKind::from_regular(regular)),
        },
    );
    key
}

fn usage(cache: &Disk, kind: Option<CacheKind>) -> u64 {
    cache
        .index
        .entries
        .iter()
        .filter(|(_, e)| kind.is_none() || e.kind == kind)
        .map(|(key, _)| {
            fs::metadata(cache.root.join(format!("{key}.image")))
                .unwrap()
                .len()
        })
        .sum()
}

fn request(key: &str) -> tauri::http::Request<Vec<u8>> {
    tauri::http::Request::builder()
        .uri(format!("http://cw-gallery.localhost/{key}"))
        .body(Vec::new())
        .unwrap()
}

#[test]
fn retention_47_hours_48_hour_boundary_30_days_and_active_leases() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let regular = seed(&mut cache, 1, true, &png(), 47 * 3600);
    let expired = seed(&mut cache, 2, true, &png(), 2 * DAY + 1);
    let thumbnail = seed(&mut cache, 3, false, &png(), 29 * DAY);
    let pinned_regular = seed(&mut cache, 4, true, &png(), 0);
    let pinned_thumbnail = seed(&mut cache, 5, false, &png(), 0);
    let large = cache.hit("4", true).unwrap().unwrap();
    let small = cache.hit("5", false).unwrap().unwrap();
    let time = now();
    cache.index.entries.get_mut(&regular).unwrap().last_access = time - 47 * 3600;
    cache.index.entries.get_mut(&expired).unwrap().last_access = time - 2 * DAY - 1;
    cache
        .index
        .entries
        .get_mut(&pinned_regular)
        .unwrap()
        .last_access = time - 3 * DAY;
    cache
        .index
        .entries
        .get_mut(&pinned_thumbnail)
        .unwrap()
        .last_access = time - 31 * DAY;
    cache.prune(time, 0).unwrap();
    for key in [&regular, &thumbnail, &pinned_regular, &pinned_thumbnail] {
        assert!(cache.bytes(key).is_ok());
    }
    assert!(!cache.index.entries.contains_key(&expired));
    cache.index.entries.get_mut(&regular).unwrap().last_access = time - 2 * DAY;
    cache.index.entries.get_mut(&thumbnail).unwrap().last_access = time - 30 * DAY;
    cache.prune(time, 0).unwrap();
    assert!(cache.bytes(&regular).is_ok());
    assert!(cache.bytes(&thumbnail).is_ok());
    cache.prune(time + 1, 0).unwrap();
    assert!(cache.bytes(&regular).is_err());
    assert!(cache.bytes(&thumbnail).is_err());
    cache.release(&large.lease).unwrap();
    cache.release(&small.lease).unwrap();
    assert!(cache.index.entries[&pinned_regular].last_access >= time);
    assert!(cache.index.entries[&pinned_thumbnail].last_access >= time);
}

#[test]
fn regular_148_mb_plus_5_mb_evicts_lru_and_respects_active_and_expired_files() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let five = sized_png(5_000_000);
    for id in 1..=29 {
        seed(&mut cache, id, true, &five, 1000 - u64::from(id));
    }
    seed(&mut cache, 30, true, &sized_png(3_000_000), 0);
    let pinned = cache.hit("1", true).unwrap().unwrap();
    cache
        .index
        .entries
        .get_mut(&pinned.key)
        .unwrap()
        .last_access = now() - 2000;
    let lru = Disk::key(&work("2"), true);
    let incoming = cache
        .put(work("31"), true, five.clone(), "image/png")
        .unwrap();
    assert!(cache.bytes(&lru).is_err());
    assert!(cache.bytes(&pinned.key).is_ok());
    assert!(cache.bytes(&incoming.key).is_ok());
    assert_eq!(usage(&cache, Some(CacheKind::Regular)), 148_000_000);
    cache.release(&incoming.lease).unwrap();
    let old = Disk::key(&work("3"), true);
    cache.index.entries.get_mut(&old).unwrap().last_access = now() - 3 * DAY;
    cache.put(work("32"), true, five, "image/png").unwrap();
    assert!(cache.bytes(&old).is_err());
    assert_eq!(usage(&cache, Some(CacheKind::Regular)), 148_000_000);
}

#[test]
fn thumbnail_280_mb_shares_space_and_regular_grows_to_80_mb_only_as_requested() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let ten = sized_png(10_000_000);
    for id in 1..=28 {
        seed(&mut cache, id, false, &ten, 1000 - u64::from(id));
    }
    let five = sized_png(5_000_000);
    for id in 101..=116 {
        let image = cache
            .put(work(&id.to_string()), true, five.clone(), "image/png")
            .unwrap();
        cache.release(&image.lease).unwrap();
        if id == 101 {
            assert_eq!(
                usage(&cache, Some(CacheKind::Thumbnail)),
                280_000_000,
                "无需预留完整保障额度"
            );
        }
        assert!(usage(&cache, None) + CONTROL_RESERVE <= BUDGET);
    }
    assert_eq!(usage(&cache, Some(CacheKind::Regular)), REGULAR_FLOOR);
    assert_eq!(usage(&cache, Some(CacheKind::Thumbnail)), 210_000_000);
    assert!(cache.bytes(&Disk::key(&work("1"), false)).is_err());
    assert!(cache.bytes(&Disk::key(&work("28"), false)).is_ok());
}

#[test]
fn global_pressure_evicts_regular_above_floor_before_older_valid_thumbnails() {
    for incoming_regular in [false, true] {
        let data = tempfile::tempdir().unwrap();
        let mut cache = disk(data.path());
        let five = sized_png(5_000_000);
        let ten = sized_png(10_000_000);
        for id in 1..=20 {
            seed(&mut cache, id, true, &five, u64::from(21 - id));
        }
        for id in 101..=119 {
            seed(&mut cache, id, false, &ten, 20 * DAY);
        }
        cache
            .put(work("200"), incoming_regular, five, "image/png")
            .unwrap();
        assert_eq!(
            usage(&cache, Some(CacheKind::Thumbnail)),
            if incoming_regular {
                190_000_000
            } else {
                195_000_000
            }
        );
        assert_eq!(
            usage(&cache, Some(CacheKind::Regular)),
            if incoming_regular {
                100_000_000
            } else {
                95_000_000
            }
        );
        assert!(cache.bytes(&Disk::key(&work("1"), true)).is_err());
        assert!(usage(&cache, None) + CONTROL_RESERVE <= BUDGET);
    }
}

#[test]
fn regular_floor_prefers_thumbnail_lru_but_cannot_starve_new_thumbnails() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let five = sized_png(5_000_000);
    let ten = sized_png(10_000_000);
    for id in 1..=16 {
        seed(&mut cache, id, true, &five, 100);
    }
    for id in 101..=121 {
        seed(&mut cache, id, false, &ten, u64::from(1000 - id));
    }
    // A new regular may replace an old regular while keeping the resulting 80 MB.
    let image = cache
        .put(work("199"), true, five.clone(), "image/png")
        .unwrap();
    cache.release(&image.lease).unwrap();
    assert_eq!(usage(&cache, Some(CacheKind::Regular)), REGULAR_FLOOR);
    assert_eq!(usage(&cache, Some(CacheKind::Thumbnail)), 210_000_000);
    let image = cache
        .put(work("200"), false, five.clone(), "image/png")
        .unwrap();
    cache.release(&image.lease).unwrap();
    assert_eq!(usage(&cache, Some(CacheKind::Regular)), REGULAR_FLOOR);
    assert!(cache.bytes(&Disk::key(&work("101"), false)).is_err());
    let keys: Vec<_> = cache
        .index
        .entries
        .iter()
        .filter(|(_, e)| e.kind == Some(CacheKind::Thumbnail))
        .map(|(key, _)| key.clone())
        .collect();
    for key in keys {
        cache.leases.insert(uuid::Uuid::new_v4().to_string(), key);
    }
    cache.budget = usage(&cache, None) + CONTROL_RESERVE;
    cache.put(work("201"), false, five, "image/png").unwrap();
    assert_eq!(
        usage(&cache, Some(CacheKind::Regular)),
        REGULAR_FLOOR - 5_000_000
    );
    assert!(usage(&cache, None) + CONTROL_RESERVE <= cache.budget);
}

#[test]
fn expired_files_precede_capacity_eviction_and_removals_survive_failed_admission() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let regular = seed(&mut cache, 1, true, &png(), 3 * DAY);
    let thumbnail = seed(&mut cache, 2, false, &png(), 31 * DAY);
    let valid = seed(&mut cache, 3, false, &png(), 0);
    cache.save().unwrap();
    // Deliberately impossible reservation, including the management allowance.
    assert!(
        !cache
            .make_room(now(), BUDGET, CacheKind::Regular)
            .unwrap()
            .available
    );
    let mut restarted = disk(data.path());
    restarted.init().unwrap();
    assert!(!restarted.index.entries.contains_key(&regular));
    assert!(!restarted.index.entries.contains_key(&thumbnail));
    // Also repair stale index entries for missing files.
    let missing = seed(&mut restarted, 4, false, &png(), 0);
    fs::remove_file(restarted.root.join(format!("{missing}.image"))).unwrap();
    restarted.prune(now(), 0).unwrap();
    let persisted: Index =
        serde_json::from_slice(&fs::read(restarted.root.join("index.json")).unwrap()).unwrap();
    assert!(!persisted.entries.contains_key(&missing));
    assert!(persisted.entries.contains_key(&valid)); // A blocked regular cap need not evict thumbnails.
}

#[test]
fn pinned_regular_cap_uses_transient_preview_and_legacy_excess_cannot_block_thumbnails() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let ten = sized_png(10_000_000);
    for id in 1..=15 {
        let key = seed(&mut cache, id, true, &ten, 0);
        cache.leases.insert(uuid::Uuid::new_v4().to_string(), key);
    }
    let thumbnail = seed(&mut cache, 100, false, &png(), 0);
    let image = cache.put(work("101"), true, png(), "image/png").unwrap();
    assert!(cache.transient.contains_key(&image.key));
    assert!(cache.bytes(&thumbnail).is_ok());
    cache.release(&image.lease).unwrap();
    let key = seed(&mut cache, 16, true, &ten, 0);
    cache.leases.insert(uuid::Uuid::new_v4().to_string(), key);
    let image = cache.put(work("102"), false, png(), "image/png").unwrap();
    assert!(cache.index.entries.contains_key(&image.key));
    assert_eq!(
        usage(&cache, Some(CacheKind::Regular)),
        160_000_000,
        "旧缓存的活跃文件不能强删或继续扩充"
    );
    cache.release(&image.lease).unwrap();
    cache.leases.clear();
    cache.prune(now(), 0).unwrap();
    assert!(usage(&cache, Some(CacheKind::Regular)) <= REGULAR_BUDGET);
}

#[test]
fn old_index_migrates_both_kinds_without_clearing_and_unknown_keys_cannot_bypass_cap() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let regular = seed(&mut cache, 1, true, &png(), 47 * 3600);
    let thumbnail = seed(&mut cache, 2, false, &png(), 29 * DAY);
    let unknown = seed(&mut cache, 3, false, &png(), 3 * DAY);
    cache.index.works.remove("3");
    cache.index.last_check = now();
    let mut old = serde_json::to_value(&cache.index).unwrap();
    for entry in old["entries"].as_object_mut().unwrap().values_mut() {
        entry.as_object_mut().unwrap().remove("kind");
    }
    fs::write(
        cache.root.join("index.json"),
        serde_json::to_vec(&old).unwrap(),
    )
    .unwrap();
    let mut reopened = disk(data.path());
    reopened.init().unwrap();
    assert!(reopened.index.entries[&regular].kind == Some(CacheKind::Regular));
    assert!(reopened.index.entries[&thumbnail].kind == Some(CacheKind::Thumbnail));
    assert!(reopened.index.entries[&unknown].kind == Some(CacheKind::Regular));
    assert_eq!(reopened.index.last_check, 0);
    reopened.daily(now()).unwrap();
    assert!(reopened.hit("1", true).unwrap().is_some());
    assert!(reopened.hit("2", false).unwrap().is_some());
    assert!(!reopened.index.entries.contains_key(&unknown));
    let mut restarted = disk(data.path());
    restarted.init().unwrap();
    assert!(restarted.index.entries[&regular].kind == Some(CacheKind::Regular));
    assert!(restarted.index.entries[&thumbnail].kind == Some(CacheKind::Thumbnail));
}

#[tokio::test]
async fn sequential_120_regular_previews_remain_viewable_with_bounded_disk_usage() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let five = sized_png(5_000_000);
    let thumbnail = service
        .disk(|cache| cache.put(work("999"), false, png(), "image/png"))
        .await
        .unwrap();
    for id in 1..=120 {
        let bytes = five.clone();
        let image = service
            .disk(move |cache| {
                let image = cache.put(work(&id.to_string()), true, bytes, "image/png")?;
                assert!(usage(cache, Some(CacheKind::Regular)) <= REGULAR_BUDGET);
                assert!(usage(cache, None) + CONTROL_RESERVE <= BUDGET);
                assert!(!cache.transient.contains_key(&image.key));
                Ok(image)
            })
            .await
            .unwrap();
        let response = service.serve(request(&image.key)).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.body(), &five);
        service.release(image.lease).await.unwrap();
    }
    assert_eq!(service.serve(request(&thumbnail.key)).await.status(), 200);
    service.shutdown().await.unwrap();
    let mut restarted = disk(data.path());
    restarted.init().unwrap();
    assert_eq!(usage(&restarted, Some(CacheKind::Regular)), REGULAR_BUDGET);
    assert!(restarted.hit("120", true).unwrap().is_some());
    assert!(restarted.hit("999", false).unwrap().is_some());
}

#[tokio::test]
async fn full_pinned_disk_uses_authenticated_transient_preview_until_final_lease_and_shutdown() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let thumbnail = service
        .disk(|cache| {
            cache.budget = CONTROL_RESERVE + png().len() as u64;
            cache.put(work("1"), false, png(), "image/png")
        })
        .await
        .unwrap();
    let regular = service
        .disk(|cache| cache.put(work("2"), true, png(), "image/png"))
        .await
        .unwrap();
    let second = service
        .resolve_cached("2", true, &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    for _ in 0..3 {
        assert_eq!(service.serve(request(&regular.key)).await.body(), &png());
        assert_eq!(service.serve(request(&thumbnail.key)).await.body(), &png());
    }
    service
        .disk(|cache| {
            assert_eq!(cache.transient.len(), 1);
            assert!(!cache
                .index
                .entries
                .contains_key(&Disk::key(&work("2"), true)));
            assert_eq!(
                fs::read_dir(&cache.root)
                    .unwrap()
                    .filter(|row| row
                        .as_ref()
                        .unwrap()
                        .path()
                        .extension()
                        .is_some_and(|ext| ext == "image"))
                    .count(),
                1
            );
            Ok(())
        })
        .await
        .unwrap();
    service.release(regular.lease).await.unwrap();
    assert_eq!(service.serve(request(&second.key)).await.status(), 200);
    service.release(second.lease).await.unwrap();
    assert_eq!(service.serve(request(&second.key)).await.status(), 404);
    let regular = service
        .disk(|cache| cache.put(work("3"), true, png(), "image/png"))
        .await
        .unwrap();
    service.shutdown().await.unwrap();
    assert_eq!(service.serve(request(&regular.key)).await.status(), 404);
    let cache = service.disk.lock().unwrap();
    assert!(cache.transient.is_empty() && cache.handoff.is_empty() && cache.leases.is_empty());
    let mut restarted = disk(data.path());
    assert!(restarted.hit("3", true).unwrap().is_none());
    assert!(restarted.hit("1", false).unwrap().is_some());
}

#[tokio::test]
async fn transient_memory_has_16_mib_shared_bound_and_cancelled_completion_releases_bytes() {
    let data = tempfile::tempdir().unwrap();
    let service = Service::new(data.path());
    let full = sized_png(IMAGE_LIMIT);
    let image = service
        .disk(move |cache| {
            cache.budget = CONTROL_RESERVE;
            let image = cache.put(work("1"), true, full, "image/png")?;
            assert!(cache
                .put(work("2"), true, png(), "image/png")
                .err()
                .unwrap()
                .contains("临时预览空间不足"));
            assert_eq!(
                cache.handoff.values().map(Vec::len).sum::<usize>(),
                IMAGE_LIMIT
            );
            Ok(image)
        })
        .await
        .unwrap();
    assert_eq!(
        service.serve(request(&image.key)).await.body().len(),
        IMAGE_LIMIT
    );
    let pending = service.begin(&uuid::Uuid::new_v4().to_string()).unwrap();
    pending.token.cancel();
    assert!(service.finish(image, &pending).await.is_err());
    assert!(service.disk.lock().unwrap().transient.is_empty());
    let image = service
        .disk(|cache| cache.put(work("2"), true, png(), "image/png"))
        .await
        .unwrap();
    assert_eq!(service.serve(request(&image.key)).await.body(), &png());
    service.shutdown().await.unwrap();
    assert!(service.disk.lock().unwrap().handoff.is_empty());
}

#[cfg(windows)]
#[test]
fn windows_locked_temporary_and_control_space_are_counted_without_deleting_active_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    let thumbnail = cache.put(work("1"), false, png(), "image/png").unwrap();
    let temp = cache
        .root
        .join(format!(".write-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, sized_png(5_000_000)).unwrap();
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&temp)
        .unwrap();
    cache.budget = CONTROL_RESERVE + 5_000_000 + png().len() as u64;
    let regular = cache.put(work("2"), true, png(), "image/png").unwrap();
    assert!(cache.transient.contains_key(&regular.key));
    assert!(temp.exists());
    assert!(cache.bytes(&thumbnail.key).is_ok());
    assert_eq!(cache.index.entries.len(), 1);
    cache.release(&regular.lease).unwrap();
    drop(lock);
    let regular = cache.put(work("2"), true, png(), "image/png").unwrap();
    assert!(!temp.exists());
    assert!(cache.index.entries.contains_key(&regular.key));
    // Oversized/foreign management bytes cannot disappear from capacity accounting.
    fs::write(
        cache.root.join("discovery.backup.json"),
        vec![0; 9 * 1024 * 1024],
    )
    .unwrap();
    cache.budget = CONTROL_RESERVE + 2 * png().len() as u64;
    assert!(cache.put(work("3"), false, png(), "image/png").is_err());
    assert!(cache.bytes(&thumbnail.key).is_ok());
    assert!(cache.bytes(&regular.key).is_ok());
}
