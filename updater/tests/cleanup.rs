#![cfg(feature = "test-trust")]
mod common;
use castoricewish_updater::{
    cleanup, job, platform,
    replace::{execute, transaction_dir},
};
use std::{fs, path::PathBuf};

struct CleanupCase {
    case: common::Case,
    cache: PathBuf,
    temp: PathBuf,
    helper: PathBuf,
}

#[test]
fn legacy_downloads_are_discarded_including_partial_invalid_and_empty_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("app-updates");
    for name in [
        "1.0.1".to_string(),
        format!(".partial-{}", uuid::Uuid::new_v4()),
        format!(".invalid-{}", uuid::Uuid::new_v4()),
    ] {
        let folder = root.join(name);
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join("CastoriceWish-Portable.exe"),
            b"partial or corrupt generated download",
        )
        .unwrap();
        fs::write(folder.join("update.json"), b"{}").unwrap();
    }
    cleanup::discard_legacy_downloads(&root).unwrap();
    assert!(!root.exists());
    cleanup::discard_legacy_downloads(&root).unwrap();
    fs::create_dir_all(root.join("1.0.1")).unwrap();
    fs::write(root.join("1.0.1/user.txt"), b"keep").unwrap();
    assert!(cleanup::discard_legacy_downloads(&root).is_err());
    assert_eq!(fs::read(root.join("1.0.1/user.txt")).unwrap(), b"keep");
}
impl CleanupCase {
    fn new() -> Self {
        let mut case = common::Case::new();
        let cache = case.dir.path().join("app-updates");
        let cached = cache.join(&case.job.target_version);
        fs::create_dir_all(&cached).unwrap();
        let staged = cached.join("CastoriceWish-Portable.exe");
        fs::rename(&case.job.staged_exe, &staged).unwrap();
        case.job.staged_exe = staged;
        fs::write(cached.join("update.json"), b"{}").unwrap();
        let temp = case.dir.path().join("temp");
        let helper = temp.join(format!("cw-update-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&helper).unwrap();
        fs::write(
            helper.join("job.json"),
            serde_json::to_vec(&case.job).unwrap(),
        )
        .unwrap();
        fs::copy(
            common::fixtures().join("old.exe"),
            helper.join("CastoriceWish-Updater.exe"),
        )
        .unwrap();
        Self {
            case,
            cache,
            temp,
            helper,
        }
    }
    fn cleanup(&self) -> cleanup::Report {
        cleanup::after_ready(
            &self.case.job.original_exe,
            "1.0.1",
            &self.cache,
            &self.temp,
        )
        .unwrap()
    }
    fn transaction(&self) -> PathBuf {
        transaction_dir(&self.case.job.original_exe)
    }
}

#[test]
fn ready_cleans_completed_transaction_old_download_helper_and_legacy_lock_only() {
    let c = CleanupCase::new();
    let lock = c
        .case
        .job
        .original_exe
        .with_file_name(".CastoriceWish-Portable.exe.update.lock");
    fs::write(&lock, b"legacy persistent lock").unwrap();
    let outcome = execute(c.case.job.clone(), || {}).unwrap();
    assert!(!outcome.health_confirmed);
    assert!(outcome.backup.exists()); // No cleanup until the installed UI acknowledges ready.
    assert!(!lock.exists());
    let manual = c.case.dir.path().join("manual-download.exe");
    fs::write(&manual, b"user's download").unwrap();
    let unrelated = c.temp.join(format!("cw-update-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&unrelated).unwrap();
    fs::write(unrelated.join("job.json"), b"{}").unwrap();
    assert_eq!(c.cleanup().removed, 1);
    assert!(!c.transaction().exists());
    assert!(!c.cache.join("1.0.1").exists());
    assert!(!c.helper.exists());
    assert!(!lock.exists());
    assert!(manual.exists());
    assert!(unrelated.exists());
    assert_eq!(common::sha(&c.case.job.original_exe), c.case.job.sha256);
    c.case.assert_data();
    assert_eq!(c.cleanup().removed, 0); // Idempotent after a normal restart.
}

#[test]
fn ready_cleans_completed_history_but_retains_failed_and_interrupted_transactions() {
    for phase in ["prepared", "installed", "launching", "rolledBack"] {
        let c = CleanupCase::new();
        execute(c.case.job.clone(), || {}).unwrap();
        let history = c.transaction().with_file_name(format!(
            ".CastoriceWish-Portable.exe.update.history-{}",
            uuid::Uuid::new_v4()
        ));
        fs::rename(c.transaction(), &history).unwrap();
        fs::create_dir(c.transaction()).unwrap();
        let mut journal: serde_json::Value = job::read_json(&history.join("journal.json")).unwrap();
        journal["phase"] = phase.into();
        fs::write(
            c.transaction().join("journal.json"),
            serde_json::to_vec(&journal).unwrap(),
        )
        .unwrap();
        fs::copy(history.join("old.exe"), c.transaction().join("old.exe")).unwrap();
        let report = c.cleanup();
        assert_eq!(report.removed, 1);
        assert_eq!(report.retained, 1);
        assert!(!history.exists());
        assert!(c.transaction().join("old.exe").exists());
        c.case.assert_data();
    }
}

#[test]
fn running_helper_or_updater_keeps_recovery_and_retries_after_exit() {
    let c = CleanupCase::new();
    execute(c.case.job.clone(), || {}).unwrap();
    let locked = platform::open_read(&c.helper.join("CastoriceWish-Updater.exe"), false).unwrap();
    assert_eq!(c.cleanup().retained, 1);
    assert!(c.transaction().join("old.exe").exists());
    assert!(c.helper.join("job.json").exists());
    assert!(c.case.job.staged_exe.exists());
    drop(locked);
    let lock = platform::lock(
        &c.case
            .job
            .original_exe
            .with_file_name(".CastoriceWish-Portable.exe.update.lock"),
    )
    .unwrap();
    assert!(cleanup::after_ready(&c.case.job.original_exe, "1.0.1", &c.cache, &c.temp).is_err());
    drop(lock);
    assert_eq!(c.cleanup().removed, 1);
    c.case.assert_data();
}

#[test]
fn unknown_files_tampering_and_foreign_journals_are_retained() {
    for mode in ["unknown", "tamper", "foreign", "hardlink", "future"] {
        let c = CleanupCase::new();
        execute(c.case.job.clone(), || {}).unwrap();
        match mode {
            "unknown" => fs::write(c.transaction().join("user.txt"), b"keep").unwrap(),
            "tamper" => fs::write(c.transaction().join("old.exe"), b"damaged").unwrap(),
            "foreign" => {
                let other = CleanupCase::new();
                execute(other.case.job.clone(), || {}).unwrap();
                fs::copy(
                    other.transaction().join("journal.json"),
                    c.transaction().join("journal.json"),
                )
                .unwrap();
            }
            "hardlink" => fs::hard_link(
                c.transaction().join("old.exe"),
                c.case.dir.path().join("alias.exe"),
            )
            .unwrap(),
            "future" => fs::copy(common::fixtures().join("old.exe"), &c.case.job.original_exe)
                .map(|_| ())
                .unwrap(),
            _ => unreachable!(),
        }
        if mode == "future" {
            assert_eq!(
                cleanup::after_ready(&c.case.job.original_exe, "1.0.0", &c.cache, &c.temp)
                    .unwrap()
                    .retained,
                1
            );
        } else {
            assert_eq!(c.cleanup().retained, 1);
        }
        assert!(c.transaction().join("old.exe").exists());
        assert!(c.transaction().join("journal.json").exists());
        c.case.assert_data();
    }
}

#[test]
fn directory_junction_is_never_traversed_or_removed() {
    let c = CleanupCase::new();
    let outside = c.case.dir.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("old.exe"), b"outside sentinel").unwrap();
    assert!(std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(c.transaction())
        .arg(&outside)
        .output()
        .unwrap()
        .status
        .success());
    // Target has not been updated in this case.
    assert_eq!(
        cleanup::after_ready(&c.case.job.original_exe, "1.0.0", &c.cache, &c.temp)
            .unwrap()
            .retained,
        1
    );
    assert_eq!(
        fs::read(outside.join("old.exe")).unwrap(),
        b"outside sentinel"
    );
    fs::remove_dir(c.transaction()).unwrap();
    c.case.assert_data();
}

#[test]
fn later_manual_upgrade_can_clean_an_older_completed_transaction() {
    let c = CleanupCase::new();
    execute(c.case.job.clone(), || {}).unwrap();
    fs::copy(
        common::fixtures().join("later.exe"),
        &c.case.job.original_exe,
    )
    .unwrap();
    assert_eq!(
        cleanup::after_ready(&c.case.job.original_exe, "1.0.2", &c.cache, &c.temp)
            .unwrap()
            .removed,
        1
    );
    assert!(!c.transaction().exists());
    assert!(platform::verify_exe(
        &c.case.job.original_exe,
        &common::sha(&c.case.job.original_exe),
        "1.0.2",
        None
    )
    .is_ok());
    c.case.assert_data();
}
