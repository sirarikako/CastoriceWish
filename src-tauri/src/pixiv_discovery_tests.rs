use super::*;
use crate::pixiv::tests::{disk, Mock};

fn candidate(id: usize, tier: usize) -> Candidate {
    Candidate {
        id: id.to_string(),
        sources: 1 << tier,
        first_seen: 100,
        last_seen: 100,
        ..Default::default()
    }
}
fn counts(pool: &[Candidate]) -> [usize; 3] {
    let mut counts = [0; 3];
    for c in pool {
        counts[c.tier()] += 1;
    }
    counts
}
fn response(ids: &[&str]) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({"error":false,"body":{"illustManga":{"data":ids.iter().map(|id| serde_json::json!({"id":id,"userId":"42","illustType":0,"xRestrict":0,"aiType":1})).collect::<Vec<_>>()}}})).unwrap()
}
fn mock_search(
    mock: &Mock,
    game: usize,
    tier: usize,
    status: u16,
    bytes: &[u8],
    delay: u64,
) -> String {
    let url = Url::parse(&search_url("http://127.0.0.1", TAGS[game][tier]).unwrap()).unwrap();
    let path = url[url::Position::BeforePath..].to_owned();
    mock.fault(&path, status, bytes, "application/json", delay);
    path
}

#[test]
fn all_six_exact_tags_keep_original_safe_latest_one_page_parameters() {
    for tags in TAGS {
        for tag in tags {
            let url = Url::parse(&search_url("https://www.pixiv.net", tag).unwrap()).unwrap();
            assert_eq!(url.path_segments().unwrap().count(), 4);
            let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
            for (key, value) in [
                ("word", tag),
                ("mode", "safe"),
                ("order", "date_d"),
                ("p", "1"),
                ("s_mode", "s_tag_full"),
                ("type", "all"),
            ] {
                assert_eq!(params.get(key).map(String::as_str), Some(value));
            }
        }
    }
}

#[test]
fn multi_tier_merge_deduplicates_ids_preserves_sources_and_existing_author() {
    let mut pool = Vec::new();
    for (game, tier) in [(0, 0), (0, 1), (1, 2), (0, 0)] {
        pool = merge_pool(
            pool,
            search_results(&response(&["123", "123", "124"]), game, tier, 200).unwrap(),
            &[],
        );
    }
    assert_eq!(pool.len(), 2);
    assert!(pool
        .iter()
        .all(|c| c.sources == 35 && c.tier() == 2 && c.author == "42"));
}

#[test]
fn filter_rejects_ads_animation_ai_restricted_invalid_and_duplicate_ids() {
    let data = serde_json::json!({"error":false,"body":{"illustManga":{"data":[
        {"id":"123","illustType":"0","userId":42}, {"id":"123"},
        {"id":"124","illustType":"2"}, {"id":"125","aiType":2},
        {"id":"126","xRestrict":"1"}, {"id":"127","isAdContainer":true},
        {"id":"128","illustType":"1"}, {"id":"invalid"}
    ]}}});
    let found = search_results(&serde_json::to_vec(&data).unwrap(), 0, 0, 100).unwrap();
    assert_eq!(
        found.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["123", "128"]
    );
    assert_eq!(found[0].author, "42");
    for bad in [
        b"<html>login</html>".as_slice(),
        br#"{"error":true}"#,
        br#"{"error":false,"body":{}}"#,
    ] {
        assert!(search_results(bad, 0, 0, 100).is_err());
    }
    assert!(search_results(&response(&[]), 0, 2, 100)
        .unwrap()
        .is_empty());
}

#[test]
fn quotas_at_capacity_and_short_high_tiers_fill_from_available_works() {
    let found = (1..=900).map(|id| candidate(id, (id - 1) / 300)).collect();
    let pool = merge_pool(Vec::new(), found, &[]);
    assert_eq!(pool.len(), 240);
    assert_eq!(counts(&pool), QUOTAS);
    let mut found: Vec<_> = (1..=300).map(|id| candidate(id, 0)).collect();
    found.extend((301..=305).map(|id| candidate(id, 2)));
    let pool = merge_pool(Vec::new(), found, &[]);
    assert_eq!(counts(&pool), [235, 0, 5]);
}

#[test]
fn full_pool_admits_new_works_limits_churn_and_never_grows_across_rounds() {
    let mut pool: Vec<_> = (1..=240).map(|id| candidate(id, 0)).collect();
    for round in 1..=20 {
        let old: HashSet<_> = pool.iter().map(|c| c.id.clone()).collect();
        pool = merge_pool(
            pool,
            (1..=100)
                .map(|id| candidate(1000 + round * 100 + id, round % 3))
                .collect(),
            &[],
        );
        assert_eq!(pool.len(), 240);
        assert_eq!(
            pool.iter().map(|c| &c.id).collect::<HashSet<_>>().len(),
            240
        );
        let admitted = pool.iter().filter(|c| !old.contains(&c.id)).count();
        assert!(
            admitted > 0 && admitted <= 24,
            "round={round}, admitted={admitted}"
        );
    }
}

#[test]
fn eviction_removes_known_invalid_then_recently_shown_and_old_with_no_image_deletion() {
    let mut old: Vec<_> = (1..=240).map(|id| candidate(id, 0)).collect();
    old[0].unavailable = true;
    let pool = merge_pool(old, vec![candidate(999, 0)], &[]);
    assert_eq!(pool.len(), 240);
    assert!(!pool.iter().any(|c| c.id == "1"));
    let pool = merge_pool(pool, vec![candidate(998, 0)], &["2".into()]);
    assert!(!pool.iter().any(|c| c.id == "2"));
    assert!(merge_pool(Vec::new(), Vec::new(), &[]).is_empty());
}

#[test]
fn legacy_cache_migrates_losslessly_and_corrupt_primary_recovers_backup() {
    let data = tempfile::tempdir().unwrap();
    let mut disk = disk(data.path());
    disk.init().unwrap();
    let old = br#"{"checked_at":123,"ids":["123","124","123","invalid"]}"#;
    fs::write(disk.root.join("discovery.json"), old).unwrap();
    fs::write(disk.root.join("keep.image"), b"downloaded image").unwrap();
    let state = disk.discovery_state().unwrap();
    assert_eq!(state.checked_at, 123);
    assert_eq!(state.candidates.len(), 2);
    assert!(state.candidates.iter().all(|c| c.sources == 0));
    disk.save_discovery(&state).unwrap();
    fs::write(disk.root.join("discovery.json"), b"damaged").unwrap();
    let recovered = disk.discovery_state().unwrap();
    assert_eq!(recovered.candidates.len(), 2);
    disk.save_discovery(&recovered).unwrap();
    assert_eq!(
        fs::read(disk.root.join("keep.image")).unwrap(),
        b"downloaded image"
    );
    assert!(fs::read_dir(&disk.root).unwrap().any(|p| p
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("discovery.damaged-")));
}

#[tokio::test]
async fn starrail_uses_canonical_tag_with_colon_and_survives_restart() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    mock_search(&mock, 0, 0, 200, &response(&["123"]), 0);
    // Keep this external tag contract independent of production TAGS: the old spelling
    // returns no JSON from the mock and must not silently pass as a valid empty result.
    let expected =
        Url::parse(&search_url("http://127.0.0.1", "崩壊:スターレイル5000users入り").unwrap())
            .unwrap();
    let path = &expected[url::Position::BeforePath..];
    mock.fault(path, 200, &response(&["456"]), "application/json", 0);
    let list = service
        .discover(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    let starrail = list
        .candidates
        .iter()
        .find(|c| c.id == "456")
        .expect("correct Star Rail tag must contribute candidates");
    assert_eq!(starrail.sources, 1 << 4);
    assert_eq!(mock.count(path), 1);
    let reopened = mock.service(data.path());
    let cached = reopened
        .discover(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert!(cached.ids.contains(&"456".into()));
    assert_eq!(
        mock.count(path),
        1,
        "restart must not repeat the corrected search within 24h"
    );
}

#[tokio::test]
async fn rotation_failure_isolation_daily_persistence_and_parallel_discovery() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    let first = mock_search(&mock, 0, 0, 403, b"unavailable", 5);
    let second = mock_search(&mock, 1, 1, 200, &response(&["123", "124"]), 5);
    let a = uuid::Uuid::new_v4().to_string();
    let b = uuid::Uuid::new_v4().to_string();
    let (a, b) = tokio::join!(service.discover(&a), service.discover(&b));
    assert_eq!(a.unwrap().ids.len(), 2);
    assert_eq!(b.unwrap().ids.len(), 2);
    assert_eq!(mock.count(&first), 1);
    assert_eq!(mock.count(&second), 1);
    let reopened = mock.service(data.path());
    reopened
        .discover(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(mock.count(&first), 1);
    assert_eq!(mock.count(&second), 1);
    for round in 1..=2 {
        service
            .disk(|disk| {
                let mut state = disk.discovery_state()?;
                state.checked_at = now() - DAY;
                disk.save_discovery(&state)
            })
            .await
            .unwrap();
        let paths: Vec<_> = (0..2)
            .map(|game| mock_search(&mock, game, (round + game) % 3, 200, &response(&["125"]), 5))
            .collect();
        service
            .discover(&uuid::Uuid::new_v4().to_string())
            .await
            .unwrap();
        for path in paths {
            assert_eq!(mock.count(&path), 1);
        }
    }
    assert_eq!(
        service
            .disk(|disk| Ok(disk.discovery_state()?.round))
            .await
            .unwrap(),
        3
    );
}

#[tokio::test]
async fn foreground_history_and_images_continue_during_discovery_and_failures_keep_cache() {
    let mock = Mock::new().await;
    let data = tempfile::tempdir().unwrap();
    let service = mock.service(data.path());
    mock_search(&mock, 0, 0, 200, &response(&["123"]), 150);
    mock_search(&mock, 1, 1, 200, &response(&[]), 5);
    let task = uuid::Uuid::new_v4().to_string();
    let image_task = uuid::Uuid::new_v4().to_string();
    let (discovered, image, saved) = tokio::join!(
        service.discover(&task),
        service.resolve("123", false, &image_task),
        service.record_shown(vec!["123".into()])
    );
    assert!(image.is_ok());
    assert!(saved.is_ok());
    assert_eq!(discovered.unwrap().ids, ["123"]);
    let reopened = mock.service(data.path());
    assert_eq!(
        reopened
            .list(&uuid::Uuid::new_v4().to_string(), false)
            .await
            .unwrap()
            .recent,
        ["123"]
    );
    service
        .disk(|disk| {
            let mut s = disk.discovery_state()?;
            s.checked_at = now() - DAY;
            disk.save_discovery(&s)
        })
        .await
        .unwrap();
    mock_search(&mock, 0, 1, 403, b"failed", 0);
    mock_search(&mock, 1, 2, 200, b"{bad", 0);
    assert_eq!(
        service
            .discover(&uuid::Uuid::new_v4().to_string())
            .await
            .unwrap()
            .ids,
        ["123"]
    );
    service
        .disk(|disk| disk.candidate_status("123", true))
        .await
        .unwrap();
    assert!(service
        .discover(&uuid::Uuid::new_v4().to_string())
        .await
        .unwrap()
        .ids
        .is_empty());
    // Invalid automatic works never suppress curated IDs or remove their cached images.
    assert!(service
        .resolve("123", false, &uuid::Uuid::new_v4().to_string())
        .await
        .is_ok());
    for id in 1..=70 {
        service.record_shown(vec![id.to_string()]).await.unwrap();
    }
    let history = service.disk(|disk| disk.recent()).await.unwrap();
    assert_eq!(history.len(), 60);
    assert_eq!(history[0], "70");
}
