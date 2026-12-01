use super::*;
use crate::pixiv::tests::{disk, png, work, Mock};

fn pool() -> Vec<Candidate> {
    (0..2)
        .flat_map(|game| {
            (0..3).flat_map(move |tier| {
                (0..4).map(move |artist| Candidate {
                    id: (100 + game * 100 + tier * 10 + artist).to_string(),
                    author: format!("artist-{artist}"),
                    sources: 1 << (game * 3 + tier),
                    ..Default::default()
                })
            })
        })
        .collect()
}
fn seed(data: &Path) {
    disk(data)
        .save_discovery(&DiscoveryState {
            candidates: pool(),
            ..Default::default()
        })
        .unwrap();
}
fn pending(cache: &mut Disk, count: usize) {
    let mut state = RefillState::default();
    for id in 1..=count {
        let image = cache
            .put(work(&id.to_string()), false, png(), "image/png")
            .unwrap();
        cache.release(&image.lease).unwrap();
        state.pending.push(Pending {
            id: image.id,
            key: image.key,
            added_at: now(),
        });
    }
    cache.save_refill(&state).unwrap();
}

#[test]
fn random_selection_balances_games_tiers_artists_excludes_cached_and_unknown_sources() {
    let mut candidates = pool();
    candidates.push(Candidate {
        id: "999".into(),
        ..Default::default()
    });
    candidates.push(Candidate {
        id: "998".into(),
        sources: 63,
        unavailable: true,
        ..Default::default()
    });
    let cached = vec!["100".into(), "210".into()];
    let mut batches = HashSet::new();
    for _ in 0..40 {
        let selected = select_refill(candidates.clone(), &cached, 12);
        let mut ids = HashSet::new();
        for (game, works) in selected.iter().enumerate() {
            assert_eq!(works.len(), 3);
            let chosen: Vec<_> = works
                .iter()
                .map(|id| candidates.iter().find(|c| c.id == *id).unwrap())
                .collect();
            assert_eq!(
                chosen
                    .iter()
                    .map(|c| c.tier())
                    .collect::<HashSet<_>>()
                    .len(),
                3
            );
            assert_eq!(
                chosen
                    .iter()
                    .map(|c| &c.author)
                    .collect::<HashSet<_>>()
                    .len(),
                3
            );
            for c in chosen {
                assert!(c.sources & (7 << (game * 3)) != 0);
                assert!(ids.insert(c.id.clone()));
                assert!(!cached.contains(&c.id));
            }
        }
        batches.insert(selected.concat());
    }
    assert!(batches.len() > 10, "不能总选文件最前面的候选");
}

#[test]
fn shared_provenance_and_short_pool_never_double_count_or_fill_with_cached_works() {
    let candidates = vec![
        Candidate {
            id: "1".into(),
            sources: 63,
            ..Default::default()
        },
        Candidate {
            id: "2".into(),
            sources: 7,
            ..Default::default()
        },
        Candidate {
            id: "3".into(),
            sources: 56,
            ..Default::default()
        },
    ];
    let selected = select_refill(candidates.clone(), &["2".into()], 12);
    assert_eq!(selected.concat().len(), 2);
    assert_eq!(
        selected.concat().into_iter().collect::<HashSet<_>>().len(),
        2
    );
    assert_eq!(select_refill(candidates, &[], 1).concat().len(), 1);
    for _ in 0..40 {
        let scarce = select_refill(
            vec![
                Candidate {
                    id: "1".into(),
                    sources: 9,
                    ..Default::default()
                },
                Candidate {
                    id: "2".into(),
                    sources: 1,
                    ..Default::default()
                },
            ],
            &[],
            6,
        );
        assert_eq!(scarce[0], ["2"]);
        assert_eq!(scarce[1], ["1"]);
    }
}

#[tokio::test]
async fn daily_round_persists_across_concurrent_calls_restarts_and_only_downloads_six_thumbnails() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    let service = mock.service(data.path());
    let task_a = uuid::Uuid::new_v4().to_string();
    let task_b = uuid::Uuid::new_v4().to_string();
    let (a, b) = tokio::join!(service.replenish(&task_a), service.replenish(&task_b));
    a.unwrap();
    b.unwrap();
    let mut cache = disk(data.path());
    let state = cache.refill_state().unwrap();
    assert_eq!(state.downloaded[0].len(), 3);
    assert_eq!(state.downloaded[1].len(), 3);
    assert_eq!(state.pending.len(), 6);
    assert_eq!(state.status, "completed");
    assert!(service.disk.lock().unwrap().leases.is_empty());
    assert!(service.disk.lock().unwrap().handoff.is_empty());
    for _ in 0..3 {
        mock.service(data.path())
            .replenish(&uuid::Uuid::new_v4().to_string())
            .await
            .unwrap();
    }
    assert_eq!(mock.count("/small.png"), 6);
    assert_eq!(mock.count("/regular.png"), 0);
    // No discovery/search call is made by top-up; the only network is metadata/pages/thumbnail.
    assert_eq!(mock.count("/pixiv-gallery.txt"), 0);
    let mut state = cache.refill_state().unwrap();
    state.attempted_at = now() - DAY;
    cache.save_refill(&state).unwrap();
    mock.service(data.path())
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 12);
    assert_eq!(disk(data.path()).refill_state().unwrap().pending.len(), 12);
    let mut state = disk(data.path()).refill_state().unwrap();
    state.attempted_at = now() - DAY;
    cache.save_refill(&state).unwrap();
    mock.service(data.path())
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 12);
}

#[tokio::test]
async fn full_pending_pool_pauses_without_deletion_then_uses_only_free_capacity() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    let mut cache = disk(data.path());
    pending(&mut cache, 12);
    mock.service(data.path())
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 0);
    assert_eq!(cache.refill_state().unwrap().pending.len(), 12);
    let service = mock.service(data.path());
    service
        .record_shown(vec!["1".into(), "2".into()])
        .await
        .unwrap();
    service
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 2);
    assert_eq!(disk(data.path()).refill_state().unwrap().pending.len(), 12);
}

#[tokio::test]
async fn pending_requires_display_ack_cache_hits_do_not_consume_and_corruption_invalidates() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    pending(&mut cache, 3);
    let service = mock.service(data.path());
    let list = service
        .list(&uuid::Uuid::new_v4().to_string(), false)
        .await
        .unwrap();
    assert_eq!(list.pending.len(), 3);
    let image = service
        .resolve_cached("1", false, &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    service.release(image.lease).await.unwrap();
    assert_eq!(disk(data.path()).refill_state().unwrap().pending.len(), 3);
    service.record_shown(vec!["1".into()]).await.unwrap();
    let key = cache.refill_state().unwrap().pending[1].key.clone();
    let mut bytes = fs::read(cache.root.join(format!("{key}.image"))).unwrap();
    bytes[0] ^= 1;
    let state = cache.refill_state().unwrap();
    fs::write(
        cache.root.join(format!("{}.image", state.pending[1].key)),
        bytes,
    )
    .unwrap();
    assert!(service
        .resolve_cached("3", false, &uuid::Uuid::new_v4().to_string())
        .await
        .is_err());
    assert_eq!(disk(data.path()).pending_ids().unwrap(), ["2"]);
    service.record_shown(vec!["2".into()]).await.unwrap();
    assert!(disk(data.path()).pending_ids().unwrap().is_empty());
    assert_eq!(mock.count("/small.png"), 0);
}

#[test]
fn startup_removes_expired_missing_replaced_and_evicted_pending_without_touching_other_data() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    pending(&mut cache, 4);
    let mut state = cache.refill_state().unwrap();
    state.pending[0].added_at = now() - 31 * DAY;
    fs::remove_file(cache.root.join(format!("{}.image", state.pending[1].key))).unwrap();
    state.pending[2].key = "f".repeat(64);
    cache
        .index
        .entries
        .get_mut(&state.pending[3].key)
        .unwrap()
        .last_access = now() - 31 * DAY;
    cache.save_refill(&state).unwrap();
    cache.save().unwrap();
    fs::write(data.path().join("keep.txt"), b"user data").unwrap();
    assert!(disk(data.path()).pending_ids().unwrap().is_empty());
    assert_eq!(
        fs::read(data.path().join("keep.txt")).unwrap(),
        b"user data"
    );
}

#[tokio::test]
async fn foreground_request_preempts_slow_refill_and_cancelled_round_is_not_retried() {
    let mock = Mock::new().await;
    mock.fault("/small.png", 200, &png(), "image/png", 1500);
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    let service = Arc::new(mock.service(data.path()));
    let background = service.clone();
    let task = tokio::spawn(async move {
        background
            .replenish(&uuid::Uuid::new_v4().to_string())
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while mock.count("/small.png") == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let start = Instant::now();
    // A cached foreground miss must complete immediately instead of waiting 1.5s for top-up.
    assert!(service
        .resolve_cached("999", false, &uuid::Uuid::new_v4().to_string())
        .await
        .is_err());
    assert!(start.elapsed() < Duration::from_millis(500));
    task.await.unwrap().unwrap();
    assert_eq!(
        disk(data.path()).refill_state().unwrap().status,
        "cancelled"
    );
    assert!(service.disk.lock().unwrap().leases.is_empty());
    service
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 1);
}

#[tokio::test]
async fn network_failure_and_shutdown_are_bounded_and_keep_existing_pending() {
    let mock = Mock::new().await;
    mock.fault("/small.png", 403, b"offline", "text/html", 0);
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    pending(&mut disk(data.path()), 1);
    let service = mock.service(data.path());
    service
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    let state = disk(data.path()).refill_state().unwrap();
    assert_eq!(state.failed.len(), 6);
    assert_eq!(state.pending.len(), 1);
    service
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count("/small.png"), 6);
    service.shutdown().await.unwrap();
    assert!(service
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .is_err());
}

#[tokio::test]
async fn shutdown_during_topup_cancels_network_preserves_pending_and_releases_all_leases() {
    let mock = Mock::new().await;
    mock.fault("/small.png", 200, &png(), "image/png", 1500);
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    pending(&mut disk(data.path()), 1);
    let service = Arc::new(mock.service(data.path()));
    let background = service.clone();
    let task = tokio::spawn(async move {
        background
            .replenish(&uuid::Uuid::new_v4().to_string())
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while mock.count("/small.png") == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let start = Instant::now();
    service.shutdown().await.unwrap();
    task.await.unwrap().unwrap();
    assert!(start.elapsed() < Duration::from_millis(500));
    assert_eq!(disk(data.path()).pending_ids().unwrap(), ["1"]);
    let cache = service.disk.lock().unwrap();
    assert!(cache.leases.is_empty());
    assert!(cache.handoff.is_empty());
    assert_eq!(cache.index.entries.len(), 1);
    assert_eq!(mock.count("/small.png"), 1);
}

#[tokio::test]
async fn preexisting_cached_works_are_not_redownloaded_or_added_to_pending_pool() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    seed(data.path());
    let mut cache = disk(data.path());
    for candidate in pool() {
        let image = cache
            .put(work(&candidate.id), false, png(), "image/png")
            .unwrap();
        cache.release(&image.lease).unwrap();
    }
    mock.service(data.path())
        .replenish(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    let state = disk(data.path()).refill_state().unwrap();
    assert!(state.pending.is_empty());
    assert!(state.selected.concat().is_empty());
    assert_eq!(mock.count("/small.png"), 0);
    assert_eq!(state.status, "completed");
}

#[test]
fn corrupt_control_file_recovers_valid_backup_and_clock_rollback_cannot_open_daily_gate() {
    let data = tempfile::tempdir().unwrap();
    let mut cache = disk(data.path());
    pending(&mut cache, 1);
    let mut state = cache.refill_state().unwrap();
    state.attempted_at = now() + DAY;
    cache.save_refill(&state).unwrap();
    cache.save_refill(&state).unwrap();
    fs::write(cache.root.join("refill.json"), b"{broken").unwrap();
    let recovered = cache.refill_state().unwrap();
    assert_eq!(recovered.attempted_at, state.attempted_at);
    assert!(now().saturating_sub(recovered.attempted_at) < DAY);
    assert_eq!(cache.pending_ids().unwrap(), ["1"]);
    cache.save_refill(&recovered).unwrap();
    assert!(fs::read_dir(&cache.root).unwrap().any(|row| row
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("refill.damaged-")));
}
