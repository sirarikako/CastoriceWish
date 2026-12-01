#![cfg(feature = "test-trust")]
mod common;
use castoricewish_updater::{
    replace::{execute, job_transaction_dir},
    session::{self, Session},
};
use std::{fs, os::windows::fs::OpenOptionsExt, path::PathBuf};

fn prepare(case: &mut common::Case) -> Session {
    let session = Session::create(&case.job.original_exe).unwrap();
    let staged = session.path().join("CastoriceWish-Portable.exe");
    fs::rename(&case.job.staged_exe, &staged).unwrap();
    case.job.staged_exe = staged;
    case.job.ephemeral = true;
    fs::write(
        session.path().join("job.json"),
        serde_json::to_vec(&case.job).unwrap(),
    )
    .unwrap();
    fs::copy(
        common::fixtures().join("old.exe"),
        session.path().join("CastoriceWish-Updater.exe"),
    )
    .unwrap();
    session
}

fn entries(case: &common::Case) -> Vec<String> {
    let mut paths: Vec<_> = fs::read_dir(case.dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    paths.sort();
    paths
}

#[test]
fn successful_update_removes_download_helper_job_backups_journal_lock_and_directory() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    let outcome = execute(case.job.clone(), || {}).unwrap();
    assert!(outcome.backup.exists());
    assert!(job_transaction_dir(&case.job).starts_with(session.path()));
    session.discard().unwrap();
    assert!(!session.path().exists());
    assert_eq!(
        entries(&case),
        ["CastoriceWish-Portable.exe", "CastoriceWish_Data"]
    );
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    case.assert_data();
}

#[test]
fn renamed_running_exe_is_replaced_restarted_and_cleaned_under_its_original_name() {
    use castoricewish_updater::{job::Process, platform};
    for name in ["CastoriceWish-Portable-0.3.12.exe", "我的抽卡工具.exe"] {
        let mut case = common::Case::new();
        let target = case.dir.path().join(name);
        fs::rename(&case.job.original_exe, &target).unwrap();
        case.job.original_exe = target;
        case.job.restart = true;
        let mut old = case.hold();
        let old_pid = old.id();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            common::release(old_pid);
        });
        let session = prepare(&mut case);
        let outcome = execute(case.job.clone(), || {}).unwrap();
        release.join().unwrap();
        old.wait().unwrap();
        let pid = outcome.restarted_pid.unwrap();
        let (_, creation_time, image) = platform::process_info(pid).unwrap();
        assert!(platform::same_path(&image, &case.job.original_exe));
        common::release(pid);
        platform::wait_process(&Process { pid, creation_time }, &image, 5000).unwrap();
        fs::remove_file(case.dir.path().join("fixture-started.txt")).unwrap();
        session.discard().unwrap();
        let mut expected = ["CastoriceWish_Data", name];
        expected.sort();
        assert_eq!(entries(&case), expected);
        assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
        case.assert_data();
    }
}

#[test]
fn helper_retires_renamed_transaction_before_delegating_self_deletion() {
    let mut case = common::Case::new();
    let target = case.dir.path().join("Casold.exe");
    fs::rename(&case.job.original_exe, &target).unwrap();
    case.job.original_exe = target;
    let session = prepare(&mut case);
    execute(case.job.clone(), || {}).unwrap();
    session::remove_transaction(session.path(), &case.job.original_exe).unwrap();
    assert!(!job_transaction_dir(&case.job).exists());
    for name in ["session.json", "job.json", "CastoriceWish-Updater.exe"] {
        assert!(session.path().join(name).exists());
    }
    // Idempotent if a second cleanup races with the already finished helper.
    session::remove_transaction(session.path(), &case.job.original_exe).unwrap();
    session.discard().unwrap();
    assert_eq!(entries(&case), ["Casold.exe", "CastoriceWish_Data"]);
    case.assert_data();
}

#[test]
fn helper_retires_transaction_only_after_rollback_has_restored_the_original() {
    let mut case = common::Case::new();
    fs::copy(common::fixtures().join("fail.exe"), &case.job.staged_exe).unwrap();
    case.job.restart = true;
    case.job.sha256 = common::sha(&case.job.staged_exe);
    case.job.authorization.payload.target_sha256 = case.job.sha256.clone();
    case.job.authorization.payload.target_size = fs::metadata(&case.job.staged_exe).unwrap().len();
    common::sign(&mut case.job);
    let session = prepare(&mut case);
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("已校验并恢复"));
    case.assert_old();
    assert!(job_transaction_dir(&case.job).join("old.exe").exists());
    session::remove_transaction(session.path(), &case.job.original_exe).unwrap();
    assert!(!job_transaction_dir(&case.job).exists());
    assert!(session.path().join("session.json").exists());
    session.discard().unwrap();
    case.assert_old();
}

#[test]
fn helper_keeps_unresolved_backups_and_unknown_files_before_handoff() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    execute(case.job.clone(), || {}).unwrap();
    fs::write(&case.job.original_exe, b"external modification").unwrap();
    assert!(session::remove_transaction(session.path(), &case.job.original_exe).is_err());
    let backup = job_transaction_dir(&case.job).join("old.exe");
    assert_eq!(
        common::sha(&backup),
        case.job.authorization.payload.current_sha256
    );
    fs::copy(common::fixtures().join("new.exe"), &case.job.original_exe).unwrap();
    fs::write(session.path().join("user-file.txt"), b"keep").unwrap();
    assert!(session::remove_transaction(session.path(), &case.job.original_exe).is_err());
    assert!(backup.exists());
    fs::remove_file(session.path().join("user-file.txt")).unwrap();
    session::remove_transaction(session.path(), &case.job.original_exe).unwrap();
    session.discard().unwrap();
    case.assert_data();
}

#[test]
fn startup_failure_restores_old_exe_then_removes_every_update_file() {
    let mut case = common::Case::new();
    fs::copy(common::fixtures().join("fail.exe"), &case.job.staged_exe).unwrap();
    case.job.restart = true;
    case.job.sha256 = common::sha(&case.job.staged_exe);
    case.job.authorization.payload.target_sha256 = case.job.sha256.clone();
    case.job.authorization.payload.target_size = fs::metadata(&case.job.staged_exe).unwrap().len();
    common::sign(&mut case.job);
    let session = prepare(&mut case);
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("已校验并恢复"));
    case.assert_old();
    session.discard().unwrap();
    assert_eq!(
        entries(&case),
        ["CastoriceWish-Portable.exe", "CastoriceWish_Data"]
    );
    case.assert_old();
}

#[test]
fn rejected_update_and_dropped_download_leave_no_work_files() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    fs::write(&case.job.staged_exe, b"damaged download").unwrap();
    assert!(execute(case.job.clone(), || {}).is_err());
    drop(session);
    assert_eq!(
        entries(&case),
        ["CastoriceWish-Portable.exe", "CastoriceWish_Data"]
    );
    case.assert_old();
}

#[test]
fn transient_file_lock_is_retried_before_discard_returns() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&case.job.staged_exe)
        .unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(80));
        drop(lock);
    });
    session.discard().unwrap();
    release.join().unwrap();
    assert!(!session.path().exists());
    case.assert_old();
}

#[test]
fn orphaned_download_is_cleaned_after_restart_without_reusing_any_bytes() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    let marker = session.path().join("session.json");
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&marker).unwrap()).unwrap();
    json["owner"]["pid"] = serde_json::json!(u32::MAX - 1);
    fs::write(marker, serde_json::to_vec(&json).unwrap()).unwrap();
    session.transfer();
    session::sweep(&case.job.original_exe).unwrap();
    assert!(!session.path().exists());
    case.assert_old();
}

#[test]
fn foreign_paths_unknown_files_and_unrecovered_program_never_destroy_user_files() {
    let mut case = common::Case::new();
    let session = prepare(&mut case);
    assert!(session::remove(&PathBuf::from(case.dir.path()), &case.job.original_exe).is_err());
    fs::write(session.path().join("user-file.txt"), b"keep").unwrap();
    assert!(session::remove(session.path(), &case.job.original_exe).is_err());
    assert!(session.path().join("job.json").exists());
    fs::remove_file(session.path().join("user-file.txt")).unwrap();
    execute(case.job.clone(), || {}).unwrap();
    fs::write(&case.job.original_exe, b"external modification").unwrap();
    assert!(session::remove(session.path(), &case.job.original_exe).is_err());
    assert_eq!(
        common::sha(&job_transaction_dir(&case.job).join("old.exe")),
        case.job.authorization.payload.current_sha256
    );
    fs::copy(common::fixtures().join("old.exe"), &case.job.original_exe).unwrap();
    session.discard().unwrap();
    case.assert_old();
}
